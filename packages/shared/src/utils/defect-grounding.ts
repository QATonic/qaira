/**
 * Keep defect reports to facts Qaira actually has (defect 19).
 *
 * `defect.create` used to fill Steps / Expected / Actual from imagination
 * (and from QAIRA.md's example oracles): "log in with demo credentials",
 * "session cookie should be set", "redirect to /dashboard" when the page is
 * dashboard.html. These helpers give it grounded inputs — the failing test's
 * own code and steps, the assertion's expected/received values — and check
 * its report afterwards: every URL, path, selector and quoted string must
 * appear in the inputs, and Steps / Expected / Actual lines may not lean on
 * words found nowhere in them. Anything else is listed for review.
 *
 * Pure text processing; nothing here runs code or reads files.
 */

/** Strip ANSI colour codes Playwright leaves in error text. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── Test steps ───────────────────────────────────────────────────────

const TEST_CALL =
  /\b(?:test|it)(?:\.(?:only|fixme|skip|fail|slow))?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

/** Index just past the brace that closes the one at `open`, skipping strings and comments. */
function matchBrace(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      for (i++; i < source.length && source[i] !== ch; i++) if (source[i] === '\\') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Bracket depth change of a line, ignoring brackets inside string literals. */
function depthDelta(line: string): number {
  let delta = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      for (i++; i < line.length && line[i] !== ch; i++) if (line[i] === '\\') i++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') delta++;
    if (ch === ')' || ch === ']' || ch === '}') delta--;
  }
  return delta;
}

/** Split a function body into its top-level statements. */
function statements(body: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let depth = 0;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (current.length === 0 && (line === '' || line.startsWith('//'))) continue;
    current.push(line);
    depth += depthDelta(line);
    if (depth <= 0) {
      out.push(current.join(' ').replace(/\s+/g, ' '));
      current = [];
      depth = 0;
    }
  }
  if (current.length > 0) out.push(current.join(' ').replace(/\s+/g, ' '));
  return out.filter((s) => s.length > 0);
}

const STRING_ARG = /^(['"`])((?:\\.|(?!\1)[^\\])*)\1$/;

/** `'x'` → `"x"`; anything that isn't a plain string literal is kept as written. */
function showArg(arg: string): string {
  const m = STRING_ARG.exec(arg.trim());
  return m ? `"${m[2]}"` : arg.trim();
}

const MATCHER_PHRASE: Record<string, string> = {
  toHaveText: 'has text',
  toContainText: 'contains text',
  toHaveValue: 'has value',
  toHaveURL: 'has URL',
  toHaveTitle: 'has title',
  toHaveCount: 'has count',
  toHaveAttribute: 'has attribute',
  toBeVisible: 'is visible',
  toBeHidden: 'is hidden',
  toBeEnabled: 'is enabled',
  toBeDisabled: 'is disabled',
  toBeChecked: 'is checked',
};

/** Turn one test statement into a readable step; unknown shapes stay as code. */
function describeStatement(statement: string): string {
  const s = statement.replace(/;$/, '');
  const target = (expr: string): string => expr.replace(/^page\./, '');
  let m = /^await page\.goto\((['"`])(.*?)\1/.exec(s);
  if (m) return `Open ${m[2]}`;
  m = /^await page\.(fill|type)\((['"`].*?['"`])\s*,\s*(.+)\)$/.exec(s);
  if (m) return `Fill ${m[2]} with ${showArg(m[3]!)}`;
  m = /^await (.+)\.(?:fill|type|pressSequentially)\((.+?)(?:,\s*\{[^}]*\})?\)$/.exec(s);
  if (m) return `Fill ${target(m[1]!)} with ${showArg(m[2]!)}`;
  m = /^await page\.click\((['"`].*?['"`])/.exec(s);
  if (m) return `Click ${m[1]}`;
  m = /^await (.+)\.(click|dblclick|check|uncheck|hover)\((?:\{[^}]*\})?\)$/.exec(s);
  if (m) {
    const verb = {
      click: 'Click',
      dblclick: 'Double-click',
      check: 'Check',
      uncheck: 'Uncheck',
      hover: 'Hover over',
    }[m[2] as 'click'];
    return `${verb} ${target(m[1]!)}`;
  }
  m = /^await (.+)\.press\((.+)\)$/.exec(s);
  if (m) return `Press ${showArg(m[2]!)} in ${target(m[1]!)}`;
  m = /^await (.+)\.selectOption\((.+)\)$/.exec(s);
  if (m) return `Select ${showArg(m[2]!)} in ${target(m[1]!)}`;
  m = /^await expect\((.+?)\)\.(not\.)?(\w+)\((.*)\)$/.exec(s);
  if (m && MATCHER_PHRASE[m[3]!] !== undefined) {
    const subject = m[1] === 'page' ? 'the page' : target(m[1]!);
    const phrase = MATCHER_PHRASE[m[3]!]!;
    const arg = m[4]!.trim() === '' ? '' : ` ${showArg(m[4]!.replace(/,\s*\{[^}]*\}\s*$/, ''))}`;
    return m[2]
      ? `Check that ${subject} is not: ${phrase}${arg}`
      : `Check that ${subject} ${phrase}${arg}`;
  }
  return `Run \`${statement}\``;
}

/**
 * Find a test in its spec file and describe its steps.
 *
 * @param source The spec file's text.
 * @param testName The stored test name (`file > describe > title`) or the bare title.
 * @returns The test's code and one step per statement, or null when the test isn't there.
 */
export function testStepsFromSource(
  source: string,
  testName: string,
): { code: string; steps: string[] } | null {
  const titles = new Set([testName.trim(), testName.split(' > ').at(-1)!.trim()]);
  for (const m of source.matchAll(TEST_CALL)) {
    const title = m[2]!.replace(/\\(.)/g, '$1');
    if (!titles.has(title)) continue;
    const start = m.index ?? 0;
    const arrow = source.indexOf('=>', start);
    const open = arrow < 0 ? -1 : source.indexOf('{', arrow);
    if (open < 0) return null;
    const close = matchBrace(source, open);
    if (close < 0) return null;
    const tail = /^\s*\)\s*;?/.exec(source.slice(close));
    const code = source.slice(start, close + (tail?.[0].length ?? 0));
    return {
      code,
      steps: [
        ...setupSteps(source, start),
        ...statements(source.slice(open + 1, close - 1)).map(describeStatement),
      ],
    };
  }
  return null;
}

const HOOK_CALL = /\btest\.beforeEach\(/g;
const DESCRIBE_CALL =
  /\btest\.describe(?:\.(?:serial|parallel|only|skip|fixme))?\(\s*(['"`])(?:\\.|(?!\1)[^\\])*\1/g;

/** `[open, close)` of the callback body after `start` (`=> {` … `}`), or null. */
function callbackBody(source: string, start: number): [number, number] | null {
  const arrow = source.indexOf('=>', start);
  const open = arrow < 0 ? -1 : source.indexOf('{', arrow);
  if (open < 0) return null;
  const close = matchBrace(source, open);
  return close < 0 ? null : [open, close];
}

/**
 * Steps from the `test.beforeEach` hooks that run before the test at
 * `testStart` — top-level hooks and hooks in an enclosing `test.describe` —
 * outermost first. Reports used to start mid-flow, without the login or
 * navigation the hooks do (live test).
 */
function setupSteps(source: string, testStart: number): string[] {
  const describes = [...source.matchAll(DESCRIBE_CALL)]
    .map((m) => callbackBody(source, m.index ?? 0))
    .filter((r): r is [number, number] => r !== null);
  const enclosing = (pos: number): Array<[number, number]> =>
    describes.filter(([open, close]) => open < pos && pos < close);
  const testScopes = enclosing(testStart);
  const steps: string[] = [];
  for (const m of source.matchAll(HOOK_CALL)) {
    const body = callbackBody(source, m.index ?? 0);
    if (body === null || body[0] > testStart) continue;
    if (!enclosing(m.index ?? 0).every((d) => testScopes.includes(d))) continue;
    steps.push(...statements(source.slice(body[0] + 1, body[1] - 1)).map(describeStatement));
  }
  return steps;
}

// ── Assertion values ─────────────────────────────────────────────────

export type AssertionFacts = {
  matcher?: string;
  locator?: string;
  expected?: string;
  received?: string;
};

/**
 * Read what a failed Playwright assertion expected and received.
 *
 * @param message The test's error message.
 * @returns The matcher, locator, expected and received values, or null for a non-assertion error.
 */
export function parseAssertionError(message: string): AssertionFacts | null {
  const text = plain(message);
  const matcher = /expect\((?:locator|page|received)\)\.(?:not\.)?(\w+)\(/.exec(text)?.[1];
  const expected = /^\s*Expected(?: [a-z]+)?:\s*(.+)$/m.exec(text)?.[1]?.trim();
  if (matcher === undefined && expected === undefined) return null;
  const locator = /^\s*Locator:\s*(.+)$/m.exec(text)?.[1]?.trim();
  let received = /^\s*Received(?: [a-z]+)?:\s*(.+)$/m.exec(text)?.[1]?.trim();
  if (received === undefined || received === '<element(s) not found>') {
    received = /element\(s\) not found/.test(text) ? 'element(s) not found' : received;
  }
  return {
    ...(matcher !== undefined ? { matcher } : {}),
    ...(locator !== undefined ? { locator } : {}),
    ...(expected !== undefined ? { expected } : {}),
    ...(received !== undefined ? { received } : {}),
  };
}

// ── Report check ─────────────────────────────────────────────────────

export type UngroundedFact = {
  kind: 'url' | 'path' | 'selector' | 'quoted' | 'statement';
  value: string;
  /** Report section it appeared in (`Title` for the title). */
  section: string;
};

const URL_RE = /https?:\/\/[^\s"'`<>)\]]+/g;
const PATH_RE = /(?<![\w/:.@-])\/[A-Za-z][\w\-./]*/g;
const SELECTOR_RE =
  /\b(?:getBy[A-Za-z]+|locator|frameLocator)\((?:[^()]|\([^()]*\))*\)|(?<![\w&#/])#[A-Za-z][\w-]*/g;
/**
 * Code spans and double-quoted text, checked before anything else on a line.
 * One-character values match too (and are then skipped as too short to check),
 * so a value like "2" keeps its own pair of quotes instead of pairing its
 * closing quote with the next opening one (OpenAI live run).
 */
const SPAN_QUOTED_RE = [/`([^`\n]{1,200})`/g, /"([^"\n]{1,200})"/g, /“([^”\n]{1,200})”/g];
/** Single-quoted text, checked after selectors (whose arguments use it). */
const SINGLE_QUOTED_RE = /(?<![\w])'([^'\n]{1,200})'(?![\w])/g;
const TRAILING_PUNCT = /[.,;:!?]+$/;

/** Sections whose every line must be grounded, not only their tokens. */
const STRICT_SECTIONS = new Set(['Steps to Reproduce', 'Expected Behavior', 'Actual Behavior']);

/**
 * Ordinary report and QA words that never count as an invented fact on their
 * own. Anything else in a strict section has to appear in the inputs.
 */
const COMMON_WORDS = new Set(
  (
    'that this with from have should would could will when then than after before into onto ' +
    'over under does done being been were what which while there their they them also only just ' +
    'instead rather shows show shown showing displays displayed display page test tests step ' +
    'steps open opens opened navigate navigates navigated visit visits click clicks clicked fill ' +
    'fills filled enter enters entered type types typed press pressed check checks checked expect ' +
    'expected expects expectation actual actually received receives value values text visible ' +
    'element elements found locator assertion assert asserts fails failed failure error errors ' +
    'timeout button field input link appears appear appeared contains contain containing equal ' +
    'equals match matches matched result results behavior behaviour correct incorrect wrong still ' +
    'never always some each every here where current currently same different differs instead ' +
    'renders rendered render reads read says said reported report given using uses used within ' +
    'against because since once again more less like true false none null exist exists existing'
  ).split(' '),
);

function normalizeCode(text: string): string {
  return text.replace(/\s+/g, '').replace(/"/g, "'").replace(/`/g, "'");
}

function words(text: string): string[] {
  return [...text.matchAll(/[A-Za-z][A-Za-z'-]{3,}/g)].map((m) =>
    m[0].replace(/'s$/i, '').replace(/['-]+$/, ''),
  );
}

/** Lower-case words and their camelCase parts, so `toHaveText` grounds "text". */
function wordSet(text: string): Set<string> {
  const set = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9]*/g)) {
    set.add(m[0].toLowerCase());
    for (const part of m[0].split(/(?<=[a-z0-9])(?=[A-Z])/)) set.add(part.toLowerCase());
  }
  return set;
}

function sectionOf(lines: string[], index: number): string {
  for (let i = index; i >= 0; i--) {
    const h = /^#{1,6}\s+(.+?)\s*$/.exec(lines[i]!);
    if (h) return h[1]!;
  }
  return 'Summary';
}

/**
 * Check a defect report against the facts it was given.
 *
 * Every URL, root-relative path, selector and quoted string in the title or
 * body must occur in `sources`. In Steps to Reproduce, Expected Behavior and
 * Actual Behavior, a line that relies on two or more words found nowhere in
 * `sources` is reported as an ungrounded statement.
 *
 * @param report The generated title and markdown body.
 * @param sources Everything the report may draw on: test code, error, inputs, captured page.
 * @returns The ungrounded facts, empty when the report is grounded.
 */
export function checkDefectGrounding(
  report: { title: string; body: string },
  sources: readonly string[],
): UngroundedFact[] {
  const source = plain(sources.join('\n'));
  const codeSource = normalizeCode(source);
  const sourceWords = wordSet(source);
  const found = new Map<string, UngroundedFact>();
  const flag = (fact: UngroundedFact): void => {
    const key = `${fact.kind}:${fact.value}`;
    if (!found.has(key)) found.set(key, fact);
  };

  const lines = [`# Title`, report.title, ...report.body.split('\n')];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (/^#{1,6}\s/.test(line)) continue;
    const section = sectionOf(lines, i);

    // Quoted spans are checked before anything inside them is stripped:
    // stripping URLs, paths or selectors first mangled quoted values and broke
    // backtick pairs (live test). A grounded span is removed whole. An
    // ungrounded one is flagged when it is a plain literal; one holding a URL,
    // path or selector keeps its text so those tokens are checked on their own.
    const quoted = (res: readonly RegExp[]): void => {
      for (const re of res) {
        line = line.replace(re, (_whole, inner: string) => {
          const value = inner.trim();
          const grounded =
            source.replace(/\s+/g, ' ').includes(value.replace(/\s+/g, ' ')) ||
            codeSource.includes(normalizeCode(value));
          if (value.length < 2 || grounded) return ' ';
          const hasToken = [URL_RE, PATH_RE, SELECTOR_RE].some((t) => value.search(t) !== -1);
          if (!hasToken) flag({ kind: 'quoted', value, section });
          return ` ${inner} `;
        });
      }
    };

    // Order: code spans and double quotes, URLs, selectors (whose arguments
    // are single-quoted), single-quoted strings, then root-relative paths.
    quoted(SPAN_QUOTED_RE);
    for (const m of line.matchAll(URL_RE)) {
      const url = m[0].replace(TRAILING_PUNCT, '');
      if (!source.includes(url)) flag({ kind: 'url', value: url, section });
    }
    line = line.replace(URL_RE, ' ');
    for (const m of line.matchAll(SELECTOR_RE)) {
      if (!codeSource.includes(normalizeCode(m[0]))) {
        flag({ kind: 'selector', value: m[0], section });
      }
    }
    line = line.replace(SELECTOR_RE, ' ');
    quoted([SINGLE_QUOTED_RE]);
    for (const m of line.matchAll(PATH_RE)) {
      const p = m[0].replace(TRAILING_PUNCT, '');
      if (!new RegExp(`${escapeRegExp(p)}(?![\\w-]|[./]\\w)`).test(source)) {
        flag({ kind: 'path', value: p, section });
      }
    }
    line = line.replace(PATH_RE, ' ');

    if (STRICT_SECTIONS.has(section)) {
      const novel = words(line).filter((w) => {
        const lower = w.toLowerCase();
        if (COMMON_WORDS.has(lower) || sourceWords.has(lower)) return false;
        const parts = w.split(/(?<=[a-z0-9])(?=[A-Z])/).map((p) => p.toLowerCase());
        return !parts.every((p) => sourceWords.has(p) || COMMON_WORDS.has(p));
      });
      if (novel.length >= 2) {
        const value = lines[i]!.trim().replace(/^(?:\d+[.)]|[-*+])\s+/, '');
        flag({ kind: 'statement', value, section });
      }
    }
  }
  return [...found.values()];
}

/**
 * Mark a report whose facts could not all be traced: add a "Needs review"
 * section listing them and a `needs-review` label. Returns the report
 * unchanged when nothing was flagged.
 */
export function markDefectForReview<T extends { body: string; labels: string[] }>(
  defect: T,
  findings: readonly UngroundedFact[],
): T {
  if (findings.length === 0) return defect;
  const items = findings.map((f) => {
    const value = f.value.includes('`') ? `"${f.value}"` : `\`${f.value}\``;
    return `- ${value} (${f.section})`;
  });
  return {
    ...defect,
    body: `${defect.body.trimEnd()}\n\n## Needs review\nQaira could not find these in the test code, the error or the captured page. Check them before acting on this report:\n${items.join('\n')}\n`,
    labels: defect.labels.includes('needs-review')
      ? defect.labels
      : [...defect.labels, 'needs-review'],
  };
}
