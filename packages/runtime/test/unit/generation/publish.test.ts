import * as fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishGeneratedFiles } from '../../../src/generation/publish.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, linkSync: vi.fn(actual.linkSync) };
});

let cwd: string;
const files = [
  { path: 'tests/a.spec.ts', contents: '// complete first file' },
  { path: 'tests/b.spec.ts', contents: '// complete second file' },
];
beforeEach(async () => {
  cwd = fs.mkdtempSync(path.join(tmpdir(), 'qaira-publish-'));
  const actual = await vi.importActual<typeof fs>('node:fs');
  vi.mocked(fs.linkSync).mockReset().mockImplementation(actual.linkSync);
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

function stages(): string[] {
  return fs
    .readdirSync(path.join(cwd, '.qaira'))
    .filter((name) => name.startsWith('.generation-stage-'));
}

describe('exclusive generated-file publication', () => {
  it('publishes complete bytes, then reuses identical files without another link', () => {
    expect(publishGeneratedFiles(cwd, files).created).toEqual(files.map((file) => file.path));
    for (const file of files)
      expect(fs.readFileSync(path.join(cwd, file.path), 'utf8')).toBe(file.contents);
    expect(publishGeneratedFiles(cwd, files).created).toEqual([]);
    expect(fs.linkSync).toHaveBeenCalledTimes(2);
    expect(stages()).toEqual([]);
  });

  it('preflights the complete batch before writing any file', () => {
    fs.mkdirSync(path.join(cwd, 'tests'));
    fs.writeFileSync(path.join(cwd, files[1]!.path), '// manual');
    expect(() => publishGeneratedFiles(cwd, files)).toThrow('qaira.generation.file_conflict');
    expect(fs.existsSync(path.join(cwd, files[0]!.path))).toBe(false);
    expect(fs.existsSync(path.join(cwd, '.qaira'))).toBe(false);
    expect(fs.linkSync).not.toHaveBeenCalled();
  });

  it.each(['../outside.ts', '/absolute.ts', 'tests/NUL.ts', 'tests\\windows.ts'])(
    'rejects unsafe path %s',
    (filePath) => {
      expect(() => publishGeneratedFiles(cwd, [{ path: filePath, contents: 'x' }])).toThrow(
        'qaira.generation.unsafe_path',
      );
      expect(fs.linkSync).not.toHaveBeenCalled();
    },
  );

  it('rejects a symlinked destination', () => {
    fs.mkdirSync(path.join(cwd, 'external'));
    fs.symlinkSync(path.join(cwd, 'external'), path.join(cwd, 'tests'), 'junction');
    expect(() => publishGeneratedFiles(cwd, files)).toThrow('qaira.generation.unsafe_path');
    expect(fs.readdirSync(path.join(cwd, 'external'))).toEqual([]);
  });

  it('rolls back only newly created files after a later publication failure', async () => {
    const actual = await vi.importActual<typeof fs>('node:fs');
    vi.mocked(fs.linkSync)
      .mockImplementationOnce(actual.linkSync)
      .mockImplementationOnce(() => {
        throw new Error('disk failure');
      });
    expect(() => publishGeneratedFiles(cwd, files)).toThrow('disk failure');
    for (const file of files) expect(fs.existsSync(path.join(cwd, file.path))).toBe(false);
    expect(stages()).toEqual([]);
  });

  it('never removes an existing identical file during rollback', () => {
    fs.mkdirSync(path.join(cwd, 'tests'));
    fs.writeFileSync(path.join(cwd, files[0]!.path), files[0]!.contents);
    vi.mocked(fs.linkSync).mockImplementationOnce(() => {
      throw new Error('disk failure');
    });
    expect(() => publishGeneratedFiles(cwd, files)).toThrow('disk failure');
    expect(fs.readFileSync(path.join(cwd, files[0]!.path), 'utf8')).toBe(files[0]!.contents);
  });

  it('preserves an intervening manual edit and reports incomplete rollback', async () => {
    const actual = await vi.importActual<typeof fs>('node:fs');
    vi.mocked(fs.linkSync)
      .mockImplementationOnce(actual.linkSync)
      .mockImplementationOnce(() => {
        fs.writeFileSync(path.join(cwd, files[0]!.path), '// manual edit during publication');
        throw new Error('disk failure');
      });
    expect(() => publishGeneratedFiles(cwd, files)).toThrow(
      'qaira.generation.publication_incomplete',
    );
    expect(fs.readFileSync(path.join(cwd, files[0]!.path), 'utf8')).toBe(
      '// manual edit during publication',
    );
    expect(stages()).toEqual([]);
  });

  it('does not overwrite a file created after preflight', () => {
    vi.mocked(fs.linkSync).mockImplementationOnce((_source, destination) => {
      fs.writeFileSync(destination, '// concurrent file');
      throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    });
    expect(() => publishGeneratedFiles(cwd, files)).toThrow('exists');
    expect(fs.readFileSync(path.join(cwd, files[0]!.path), 'utf8')).toBe('// concurrent file');
    expect(stages()).toEqual([]);
  });
});

// ── Defect 3: exact acceptance paths, symlinks, and existing files ──

describe('defect 3 — unsafe paths and existing files', () => {
  it.each(['../../x.ts', '/etc/x.ts', 'tests/../../x.ts'])('rejects %s', (filePath) => {
    expect(() => publishGeneratedFiles(cwd, [{ path: filePath, contents: 'x' }])).toThrow(
      'qaira.generation.unsafe_path',
    );
    expect(fs.linkSync).not.toHaveBeenCalled();
  });

  it('refuses a symlinked directory that points outside the project', () => {
    const outside = fs.mkdtempSync(path.join(tmpdir(), 'qaira-outside-'));
    try {
      fs.mkdirSync(path.join(cwd, 'tests'));
      fs.symlinkSync(outside, path.join(cwd, 'tests', 'generated'), 'junction');
      expect(() =>
        publishGeneratedFiles(cwd, [{ path: 'tests/generated/x.spec.ts', contents: 'x' }]),
      ).toThrow('qaira.generation.unsafe_path');
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('never overwrites an existing hand-written spec, and says how to proceed', () => {
    fs.mkdirSync(path.join(cwd, 'tests'));
    fs.writeFileSync(path.join(cwd, files[0]!.path), '// hand-written');
    expect(() => publishGeneratedFiles(cwd, files)).toThrow(/not written by Qaira.*--force/s);
    expect(fs.readFileSync(path.join(cwd, files[0]!.path), 'utf8')).toBe('// hand-written');
  });

  it('names a changed Qaira-generated file as such', () => {
    fs.mkdirSync(path.join(cwd, 'tests'));
    fs.writeFileSync(
      path.join(cwd, files[0]!.path),
      '// Generated by Qaira v0.5.3 (workflow: 01J0000000000000000000000Z)\n// edited\n',
    );
    expect(() => publishGeneratedFiles(cwd, files)).toThrow(
      /generated by an earlier Qaira workflow/,
    );
  });

  it('with overwrite, replaces an existing file and reports what it replaced', () => {
    fs.mkdirSync(path.join(cwd, 'tests'));
    fs.writeFileSync(path.join(cwd, files[0]!.path), '// hand-written');
    const result = publishGeneratedFiles(cwd, files, { overwrite: true });
    expect(fs.readFileSync(path.join(cwd, files[0]!.path), 'utf8')).toBe(files[0]!.contents);
    expect(result.created).toEqual([files[1]!.path]);
    expect(result.overwritten).toEqual([
      {
        path: files[0]!.path,
        previousSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        previousGeneratedByQaira: false,
      },
    ]);
  });

  it('with overwrite, still refuses a symlinked destination', () => {
    fs.mkdirSync(path.join(cwd, 'external'));
    fs.symlinkSync(path.join(cwd, 'external'), path.join(cwd, 'tests'), 'junction');
    expect(() => publishGeneratedFiles(cwd, files, { overwrite: true })).toThrow(
      'qaira.generation.unsafe_path',
    );
  });

  it('with overwrite, restores the replaced file when a later file fails', async () => {
    const actual = await vi.importActual<typeof fs>('node:fs');
    fs.mkdirSync(path.join(cwd, 'tests'));
    fs.writeFileSync(path.join(cwd, files[0]!.path), '// hand-written');
    vi.mocked(fs.linkSync).mockImplementationOnce(() => {
      throw new Error('disk failure');
    });
    void actual;
    expect(() => publishGeneratedFiles(cwd, files, { overwrite: true })).toThrow('disk failure');
    expect(fs.readFileSync(path.join(cwd, files[0]!.path), 'utf8')).toBe('// hand-written');
    expect(fs.existsSync(path.join(cwd, files[1]!.path))).toBe(false);
  });
});

// Live test: an untouched file from an earlier workflow was refused with
// "has changed since", which was false (its hash matched the published one).
describe('publishGeneratedFiles — conflict wording', () => {
  it('names the earlier workflow without claiming the file was edited', () => {
    const cwd = fs.mkdtempSync(path.join(tmpdir(), 'qaira-conflict-words-'));
    try {
      fs.mkdirSync(path.join(cwd, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, 'tests', 'a.spec.ts'),
        '// Generated by Qaira v0.5.3 (workflow: 01M50J66GNN1R8QA70CQ9PG30K)\nold\n',
      );
      expect(() =>
        publishGeneratedFiles(cwd, [{ path: 'tests/a.spec.ts', contents: 'new\n' }]),
      ).toThrow(/generated by an earlier Qaira workflow \(01M50J66GNN1R8QA70CQ9PG30K\)/);
      expect(() =>
        publishGeneratedFiles(cwd, [{ path: 'tests/a.spec.ts', contents: 'new\n' }]),
      ).not.toThrow(/changed since/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
