import { describe, expect, it } from 'vitest';
import { parseProjectMemory, sliceProjectMemory } from '../../../src/memory/parse.js';

describe('parseProjectMemory', () => {
  it('returns empty sections + raw text for an empty input', () => {
    const m = parseProjectMemory('');
    expect(m.sections.size).toBe(0);
    expect(m.raw).toBe('');
  });

  it('skips content above the first ## heading', () => {
    const text = `# Title\n\n> intro\n\nsome lead-in text\n\n## First\nbody-1\n`;
    const m = parseProjectMemory(text);
    expect(m.sections.size).toBe(1);
    expect(m.sections.get('First')).toBe('body-1');
  });

  it('does NOT treat a `## ` line inside a fenced code block as a heading', () => {
    // A shell example whose comment starts with `## ` must stay part of
    // the section body, not split it into a bogus new section.
    const text =
      '## Conventions\n' +
      'Run the helper:\n' +
      '```bash\n' +
      '## Step 1: build\n' +
      'pnpm build\n' +
      '```\n' +
      'done\n' +
      '## Next\nnext body\n';
    const m = parseProjectMemory(text);
    expect([...m.sections.keys()]).toEqual(['Conventions', 'Next']);
    expect(m.sections.get('Conventions')).toContain('## Step 1: build');
    expect(m.sections.get('Next')).toBe('next body');
  });

  it('parses multiple ## sections in order', () => {
    const text = `## A\nalpha body\n## B\nbravo body\n## C\ncharlie body\n`;
    const m = parseProjectMemory(text);
    expect([...m.sections.keys()]).toEqual(['A', 'B', 'C']);
    expect(m.sections.get('A')).toBe('alpha body');
    expect(m.sections.get('B')).toBe('bravo body');
    expect(m.sections.get('C')).toBe('charlie body');
  });

  it('does NOT split on ### subheadings — they belong to the parent ##', () => {
    const text = `## Outer\nintro\n### Inner\nnested body\n`;
    const m = parseProjectMemory(text);
    expect(m.sections.size).toBe(1);
    expect(m.sections.get('Outer')).toContain('### Inner');
    expect(m.sections.get('Outer')).toContain('nested body');
  });

  it('preserves internal whitespace, lists, and code blocks verbatim', () => {
    const text = `## Conventions
- bullet 1
- bullet 2

\`\`\`ts
const x = 1;
\`\`\`

trailing
`;
    const m = parseProjectMemory(text);
    const body = m.sections.get('Conventions')!;
    expect(body).toContain('- bullet 1');
    expect(body).toContain('```ts');
    expect(body).toContain('const x = 1;');
    expect(body).toContain('trailing');
  });

  it('trims leading/trailing whitespace from each section body', () => {
    const text = `## A\n\n\nbody\n\n\n## B\nb-body\n`;
    const m = parseProjectMemory(text);
    expect(m.sections.get('A')).toBe('body');
    expect(m.sections.get('B')).toBe('b-body');
  });

  it('handles CRLF line endings', () => {
    const text = `## A\r\nalpha\r\n## B\r\nbravo\r\n`;
    const m = parseProjectMemory(text);
    expect(m.sections.get('A')).toBe('alpha');
    expect(m.sections.get('B')).toBe('bravo');
  });

  it('preserves the original raw text exactly', () => {
    const text = `# Top\n\n## A\nalpha\n`;
    const m = parseProjectMemory(text);
    expect(m.raw).toBe(text);
  });
});

describe('sliceProjectMemory', () => {
  const m = parseProjectMemory(`# Top

## A
alpha
## B
bravo
## C
charlie
`);

  it("'all' returns the raw text", () => {
    expect(sliceProjectMemory(m, 'all')).toBe(m.raw);
  });

  it('returns picked sections in the supplied order with `## ` headings restored', () => {
    const out = sliceProjectMemory(m, ['B', 'A']);
    expect(out).toBe('## B\nbravo\n\n## A\nalpha');
  });

  it('silently skips section names that do not exist', () => {
    const out = sliceProjectMemory(m, ['A', 'Missing', 'B']);
    expect(out).toBe('## A\nalpha\n\n## B\nbravo');
  });

  it('returns an empty string when no requested sections exist', () => {
    const out = sliceProjectMemory(m, ['DoesNotExist']);
    expect(out).toBe('');
  });

  it('returns an empty string for an empty selector', () => {
    expect(sliceProjectMemory(m, [])).toBe('');
  });

  it('skips sections whose body is empty after trimming', () => {
    const empty = parseProjectMemory(`## Empty\n\n## Filled\nx\n`);
    expect(sliceProjectMemory(empty, ['Empty', 'Filled'])).toBe('## Filled\nx');
  });
});
