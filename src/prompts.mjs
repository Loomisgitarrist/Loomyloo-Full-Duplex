/**
 * System prompts as TEXT FILES.
 *
 * Loomis's rule: the prompt for a page is a .txt file he can edit, not a string buried in JS.
 * One server, one folder, one file per app.
 *
 * Placeholders a template may use:
 *   {{page}}          "Real-Time Video Cutter"
 *   {{language_line}} "Speak English. Keep turns short."
 *   {{actions}}       bullet list of the tools, with their arguments
 *   {{targets}}       the bracket vocabulary, one target per line
 *   {{context}}       JSON of what is on screen right now
 *   {{persona}}       the persona block, or empty
 *
 * Anything else in the file is passed through untouched, so a template can be written as
 * ordinary prose and only needs the placeholders where live data belongs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROMPTS_DIR = process.env.PROMPTS_DIR || path.join(HERE, '..', 'prompts');

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Prompt names are file names without the extension. Anything else is refused, not cleaned. */
export function isValidPromptName(name) {
  return NAME_RE.test(String(name || ''));
}

export function listPrompts() {
  try {
    return fs.readdirSync(PROMPTS_DIR)
      .filter((f) => f.endsWith('.txt'))
      .sort()
      .map((f) => {
        const full = path.join(PROMPTS_DIR, f);
        const stat = fs.statSync(full);
        return {
          name: f.replace(/\.txt$/, ''),
          bytes: stat.size,
          modified: stat.mtime.toISOString()
        };
      });
  } catch (error) {
    return [];
  }
}

/** Read one prompt file. Returns null when it does not exist; never invents content. */
export function readPrompt(name) {
  if (!isValidPromptName(name)) return null;
  const full = path.join(PROMPTS_DIR, String(name) + '.txt');
  // keep the lookup inside the folder even if the name somehow slipped through
  if (!full.startsWith(path.resolve(PROMPTS_DIR))) return null;
  try {
    return fs.readFileSync(full, 'utf8');
  } catch (error) {
    return null;
  }
}

/** Fill a template. Unknown placeholders are left alone so a typo is visible, not silent. */
export function renderTemplate(template, vars) {
  return String(template).replace(/\{\{([a-z_]+)\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) return String(vars[key] ?? '');
    return match;
  });
}
