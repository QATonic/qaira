/**
 * Parsed view of a QAIRA.md project memory file.
 */
export interface ProjectMemory {
  /** Map keyed by section heading text (without the `## ` prefix). */
  readonly sections: Map<string, string>;
  /** The original full file content. */
  readonly raw: string;
}

/**
 * Parse a QAIRA.md document into named sections.
 *
 * A "section" begins at a `## ` (level-2 ATX) heading and runs until the
 * next `## ` heading or end-of-file. Higher-level headings (`# Title`,
 * `### Subheading`) are NOT treated as section boundaries — `# Title` is
 * the document title, `### ...` lives inside the parent `##` section.
 *
 * Lines before the first `##` (typically the `# Title` block-quote intro
 * and any front-matter) are dropped from the section map but preserved in
 * `raw` so callers that want full text can still get it.
 *
 * Whitespace at section start/end is trimmed; internal whitespace is kept
 * verbatim so users' lists, tables, and code blocks render unchanged.
 */
export function parseProjectMemory(text: string): ProjectMemory {
  const sections = new Map<string, string>();
  const lines = text.split(/\r?\n/);

  let currentName: string | null = null;
  let currentBody: string[] = [];

  const flush = (): void => {
    if (currentName !== null) {
      sections.set(currentName, currentBody.join('\n').trim());
    }
  };

  // Track fenced code blocks so a `## ...` line INSIDE a ``` fence is not
  // mistaken for a section heading (e.g. a shell example in a memory body).
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      if (currentName !== null) currentBody.push(line);
      continue;
    }
    const headingMatch = inFence ? null : /^##\s+(.+?)\s*$/.exec(line);
    if (headingMatch && !line.startsWith('### ')) {
      flush();
      currentName = headingMatch[1]!.trim();
      currentBody = [];
    } else if (currentName !== null) {
      currentBody.push(line);
    }
  }
  flush();

  return { sections, raw: text };
}

/**
 * Section selector for `sliceProjectMemory`.
 *   - `'all'` returns the entire raw file (full project memory)
 *   - `string[]` picks the listed sections in the supplied order, omitting
 *     any that don't exist (no error — sections are best-effort)
 */
export type SectionSelector = readonly string[] | 'all';

/**
 * Render a slice of the project memory back to markdown for prompt
 * injection. Order follows `sections` exactly so callers can present the
 * most-relevant context first.
 */
export function sliceProjectMemory(memory: ProjectMemory, sections: SectionSelector): string {
  if (sections === 'all') return memory.raw;

  const parts: string[] = [];
  for (const name of sections) {
    const body = memory.sections.get(name);
    if (body !== undefined && body.length > 0) {
      parts.push(`## ${name}\n${body}`);
    }
  }
  return parts.join('\n\n');
}
