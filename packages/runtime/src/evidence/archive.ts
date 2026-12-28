import { gzipSync, gunzipSync } from 'node:zlib';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { EvidenceBundleManifest, QairaError } from '@qaira/shared';
import {
  verifyEvidenceBundle,
  type VerifyEvidenceBundleOptions,
  type VerifyEvidenceBundleResult,
} from './bundle.js';

const TAR_BLOCK_BYTES = 512;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 10_000;

export interface PackEvidenceBundleResult {
  archivePath: string;
  workflowId: string;
  fileCount: number;
  archiveSizeBytes: number;
  manifestSha256: string;
}

export interface ImportEvidenceBundleResult {
  outputDir: string;
  verified: VerifyEvidenceBundleResult;
}

function archiveError(code: string, message: string, cause?: unknown): QairaError {
  return new QairaError({
    code: `qaira.evidence.${code}`,
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

function assertSafeArchivePath(entryPath: string): void {
  if (
    entryPath.length === 0 ||
    entryPath.includes('\\') ||
    entryPath.includes('\0') ||
    path.posix.isAbsolute(entryPath) ||
    /^[a-zA-Z]:/.test(entryPath)
  ) {
    throw archiveError('unsafe_archive_path', `Archive contains an unsafe path: ${entryPath}`);
  }
  const segments = entryPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw archiveError('unsafe_archive_path', `Archive contains an unsafe path: ${entryPath}`);
  }
}

function splitTarPath(entryPath: string): { name: string; prefix: string } {
  assertSafeArchivePath(entryPath);
  if (Buffer.byteLength(entryPath) <= 100) return { name: entryPath, prefix: '' };
  for (let separator = entryPath.lastIndexOf('/'); separator > 0; ) {
    const prefix = entryPath.slice(0, separator);
    const name = entryPath.slice(separator + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) {
      return { name, prefix };
    }
    separator = entryPath.lastIndexOf('/', separator - 1);
  }
  throw archiveError(
    'archive_path_too_long',
    `Archive path is too long for POSIX tar: ${entryPath}`,
  );
}

function writeField(header: Buffer, value: string, offset: number, length: number): void {
  const bytes = Buffer.from(value);
  if (bytes.byteLength > length) {
    throw archiveError('invalid_archive', `Tar header field exceeds ${length} bytes.`);
  }
  bytes.copy(header, offset);
}

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  const encoded = `${value.toString(8).padStart(length - 1, '0')}\0`;
  writeField(header, encoded, offset, length);
}

function createTarHeader(entryPath: string, sizeBytes: number): Buffer {
  const { name, prefix } = splitTarPath(entryPath);
  const header = Buffer.alloc(TAR_BLOCK_BYTES);
  writeField(header, name, 0, 100);
  writeOctal(header, 0o644, 100, 8);
  writeOctal(header, 0, 108, 8);
  writeOctal(header, 0, 116, 8);
  writeOctal(header, sizeBytes, 124, 12);
  writeOctal(header, 0, 136, 12);
  header.fill(0x20, 148, 156);
  writeField(header, '0', 156, 1);
  writeField(header, 'ustar\0', 257, 6);
  writeField(header, '00', 263, 2);
  writeField(header, prefix, 345, 155);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeField(header, `${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

function createTar(entries: Array<{ path: string; bytes: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    chunks.push(createTarHeader(entry.path, entry.bytes.byteLength), entry.bytes);
    const remainder = entry.bytes.byteLength % TAR_BLOCK_BYTES;
    if (remainder !== 0) chunks.push(Buffer.alloc(TAR_BLOCK_BYTES - remainder));
  }
  chunks.push(Buffer.alloc(TAR_BLOCK_BYTES * 2));
  return Buffer.concat(chunks);
}

function readTarString(block: Buffer, offset: number, length: number): string {
  const end = block.indexOf(0, offset);
  return block
    .subarray(offset, end >= offset && end < offset + length ? end : offset + length)
    .toString();
}

function readTarOctal(block: Buffer, offset: number, length: number): number {
  const value = readTarString(block, offset, length).trim();
  if (!/^[0-7]+$/.test(value)) throw archiveError('invalid_archive', 'Tar header is malformed.');
  const parsed = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw archiveError('invalid_archive', 'Tar header contains an invalid size.');
  }
  return parsed;
}

function assertTarChecksum(block: Buffer): void {
  const expected = readTarOctal(block, 148, 8);
  const copy = Buffer.from(block);
  copy.fill(0x20, 148, 156);
  const actual = copy.reduce((sum, byte) => sum + byte, 0);
  if (actual !== expected)
    throw archiveError('archive_checksum_mismatch', 'Tar header checksum failed.');
}

function extractTar(tarBytes: Buffer, outputDir: string): void {
  const seen = new Set<string>();
  let offset = 0;
  let fileCount = 0;
  while (offset + TAR_BLOCK_BYTES <= tarBytes.byteLength) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (header.every((byte) => byte === 0)) return;
    assertTarChecksum(header);
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const rawEntryPath = prefix.length > 0 ? `${prefix}/${name}` : name;
    const type = String.fromCharCode(header[156] ?? 0);
    const entryPath = type === '5' ? rawEntryPath.replace(/\/$/, '') : rawEntryPath;
    assertSafeArchivePath(entryPath);
    if (seen.has(entryPath)) {
      throw archiveError('duplicate_archive_path', `Archive repeats path: ${entryPath}`);
    }
    seen.add(entryPath);

    const sizeBytes = readTarOctal(header, 124, 12);
    const dataStart = offset + TAR_BLOCK_BYTES;
    const dataEnd = dataStart + sizeBytes;
    if (dataEnd > tarBytes.byteLength) {
      throw archiveError('invalid_archive', `Archive entry is truncated: ${entryPath}`);
    }
    if (type !== '0' && type !== '\0' && type !== '5') {
      throw archiveError(
        'unsupported_archive_entry',
        `Archive entry type is not allowed: ${entryPath}`,
      );
    }
    if (type === '5' && sizeBytes !== 0) {
      throw archiveError(
        'invalid_archive',
        `Archive directory has unexpected content: ${entryPath}`,
      );
    }

    const destination = path.join(outputDir, ...entryPath.split('/'));
    if (type === '5') {
      mkdirSync(destination, { recursive: true });
    } else {
      fileCount += 1;
      if (fileCount > MAX_ARCHIVE_FILES) {
        throw archiveError('archive_limit_exceeded', 'Archive contains too many files.');
      }
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, tarBytes.subarray(dataStart, dataEnd), { flag: 'wx' });
    }
    offset = dataStart + Math.ceil(sizeBytes / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
  }
  throw archiveError('invalid_archive', 'Archive is missing its end marker.');
}

/** Packs a verified evidence directory into a deterministic `.tar.gz` archive. */
export function packEvidenceBundle(
  bundleDirInput: string,
  archivePathInput: string,
  verifyOptions: VerifyEvidenceBundleOptions = {},
): PackEvidenceBundleResult {
  const bundleDir = path.resolve(bundleDirInput);
  const archivePath = path.resolve(archivePathInput);
  if (existsSync(archivePath)) {
    throw archiveError('output_exists', `Evidence archive already exists: ${archivePath}`);
  }
  const verified = verifyEvidenceBundle(bundleDir, verifyOptions);
  const manifest = EvidenceBundleManifest.parse(
    JSON.parse(readFileSync(path.join(bundleDir, 'manifest.json'), 'utf-8')),
  );
  const paths = [
    'manifest.json',
    'manifest.sha256',
    ...(manifest.signature === undefined ? [] : [manifest.signature.path]),
    ...manifest.files.map((file) => file.path),
  ];
  const entries = paths.map((entryPath) => {
    assertSafeArchivePath(entryPath);
    return { path: entryPath, bytes: readFileSync(path.join(bundleDir, ...entryPath.split('/'))) };
  });
  const archiveBytes = gzipSync(createTar(entries), { level: 9 });
  const tempPath = `${archivePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(path.dirname(archivePath), { recursive: true });
    writeFileSync(tempPath, archiveBytes, { flag: 'wx' });
    renameSync(tempPath, archivePath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    if (error instanceof QairaError) throw error;
    throw archiveError(
      'archive_write_failed',
      `Could not write evidence archive: ${archivePath}`,
      error,
    );
  }
  return {
    archivePath,
    workflowId: verified.workflowId,
    fileCount: verified.fileCount,
    archiveSizeBytes: archiveBytes.byteLength,
    manifestSha256: verified.manifestSha256,
  };
}

/** Atomically extracts and verifies a `.tar.gz` evidence archive. */
export function importEvidenceBundle(
  archivePathInput: string,
  outputDirInput: string,
  verifyOptions: VerifyEvidenceBundleOptions = {},
): ImportEvidenceBundleResult {
  const archivePath = path.resolve(archivePathInput);
  const outputDir = path.resolve(outputDirInput);
  if (!existsSync(archivePath) || !statSync(archivePath).isFile()) {
    throw archiveError('archive_not_found', `Evidence archive was not found: ${archivePath}`);
  }
  if (statSync(archivePath).size > MAX_ARCHIVE_BYTES) {
    throw archiveError('archive_limit_exceeded', 'Compressed archive exceeds the 256 MiB limit.');
  }
  if (existsSync(outputDir)) {
    throw archiveError('output_exists', `Evidence output already exists: ${outputDir}`);
  }
  const tempDir = `${outputDir}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(tempDir, { recursive: true });
    const tarBytes = gunzipSync(readFileSync(archivePath), { maxOutputLength: MAX_ARCHIVE_BYTES });
    extractTar(tarBytes, tempDir);
    const verified = verifyEvidenceBundle(tempDir, verifyOptions);
    renameSync(tempDir, outputDir);
    return { outputDir, verified };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    if (error instanceof QairaError) throw error;
    throw archiveError('invalid_archive', `Evidence archive is invalid: ${archivePath}`, error);
  }
}
