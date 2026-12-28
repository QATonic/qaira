/**
 * Whether a generated file path is a safe, portable, project-relative path:
 * `/`-separated, with no empty, `.` or `..` segment, no leading `/` or drive
 * letter, no backslash, control or Windows-reserved characters, no segment
 * ending in `.` or space, and no Windows device name. Shared by the
 * GeneratedFile schema (so an unsafe path fails skill validation and is
 * retried) and the runtime publisher (which re-checks before writing).
 *
 * @param value Candidate path, relative to the project root.
 */
export function isPortableRelativePath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 512 &&
    !/[\\\p{Cc}<>:"|?*]/u.test(value) &&
    value
      .split('/')
      .every(
        (part) =>
          part !== '' &&
          part !== '.' &&
          part !== '..' &&
          !/[. ]$/u.test(part) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
      )
  );
}
