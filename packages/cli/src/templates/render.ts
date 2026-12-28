import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Where the .template files live. After tsup builds, the postbuild copies
 * `src/templates/*.template` -> `dist/templates/`, so this resolves correctly
 * in both dev (vitest reads from src) and production (cli reads from dist).
 */
export const DEFAULT_TEMPLATES_DIR = path.resolve(__dirname);

/**
 * Variables required by the QAIRA.md template. Every key here MUST appear as
 * a `{{key}}` placeholder in the .template file, and the renderer will fail
 * loudly if the template is missing one (catches typos at write time).
 */
export interface QairaMdVars {
  projectName: string;
  stack: string;
  testFramework: string;
  testDir: string;
}

/**
 * Substitute `{{name}}` placeholders in `template` with values from `vars`.
 *
 * Strict: throws if any `{{...}}` placeholder is left after substitution
 * (catches typos in either the template or the variables map).
 *
 * Per QAIRA_BuildPlan.md W1-T6: "No `{{...}}` placeholders remain in output."
 */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  let out = template;
  for (const [key, value] of Object.entries(vars)) {
    const pattern = new RegExp(`\\{\\{\\s*${escapeRegex(key)}\\s*\\}\\}`, 'g');
    out = out.replace(pattern, value);
  }
  const leftover = out.match(/\{\{[^}]+\}\}/);
  if (leftover) {
    throw new Error(
      `Template rendering failed: unfilled placeholder "${leftover[0]}" remains. Provide a value for it in the vars map.`,
    );
  }
  return out;
}

/**
 * Read + render the QAIRA.md template. Returns the populated markdown string
 * (caller writes it to disk).
 */
export function renderQairaMd(
  vars: QairaMdVars,
  templatesDir: string = DEFAULT_TEMPLATES_DIR,
): string {
  const templatePath = path.join(templatesDir, 'QAIRA.md.template');
  const template = readFileSync(templatePath, 'utf-8');
  return renderTemplate(template, vars as unknown as Record<string, string>);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
