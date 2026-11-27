/**
 * Bracket targeting — shared parser.
 *
 * Loomis's definition: "the target in brackets, the value behind it."
 *   [prompt] a rainy rooftop in Tokyo
 *   [generate]
 *
 * The mark is CONTROL DATA. It must never be spoken and never be shown.
 * This module is used by the browser client (imported copy) and by the server
 * (for anything that relays text), so both sides agree on what a mark is.
 *
 * Rules that are not negotiable:
 *  - Only KNOWN targets fire. Models invent targets and echo [brackets] a user typed.
 *  - Unknown target -> report, never execute.
 *  - A value target with no value -> warn, do not write.
 *  - An unterminated '[' is held for the next flush, never dropped.
 */

const NORM_MAP = { 'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'ß': 'ss', '–': '-', '—': '-' };

export function normaliseTarget(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[äöüß–—]/g, (ch) => NORM_MAP[ch] || ch)
    .replace(/[^a-z0-9]+/g, '');
}

/** Build a lookup from the page's registered actions. */
export function buildVocabulary(actions) {
  const vocabulary = new Map();
  for (const action of actions || []) {
    const key = normaliseTarget(action.target || action.name);
    if (!key) continue;
    vocabulary.set(key, action);
    // the action name is always a second spelling of the same target
    const alt = normaliseTarget(action.name);
    if (alt && !vocabulary.has(alt)) vocabulary.set(alt, action);
  }
  return vocabulary;
}

/**
 * Parse marks out of one flushed chunk of text.
 * Returns everything accounted for — nothing vanishes silently.
 *
 * { values, actions, unknown, warnings, visible }
 *   values    { target: value }  for value targets that matched
 *   actions   [target]           for no-value targets that matched
 *   unknown   [target]           marks that are not in the vocabulary
 *   warnings  [string]           value target with no value, etc.
 *   visible   text with the marks removed
 */
export function parseMarks(text, vocabulary) {
  const values = {};
  const actions = [];
  const unknown = [];
  const warnings = [];
  let visible = String(text || '');

  // Match [target] optionally followed by a value up to the end of the line.
  // A value runs to the NEXT mark or the end of the line — never past another '['.
  const re = /\[([^\[\]\n]{1,48})\]([^\[\n]*)/g;
  const replacements = [];
  let match;

  while ((match = re.exec(visible)) !== null) {
    const rawTarget = match[1].trim();
    const rawValue = match[2].trim().replace(/^[:=\-–—]\s*/, '');
    const key = normaliseTarget(rawTarget);
    const action = vocabulary.get(key);

    if (!action) {
      unknown.push(rawTarget);
      replacements.push({ start: match.index, end: match.index + match[0].length, text: '' });
      continue;
    }

    const wantsValue = !(action.value === 'no value' || !action.value);
    if (wantsValue) {
      if (!rawValue) {
        warnings.push(`[${rawTarget}] has no value — nothing was written`);
      } else {
        values[action.target || action.name] = rawValue;
        if (!actions.includes(action.target || action.name)) actions.push(action.target || action.name);
      }
    } else if (rawValue) {
      // A no-value action with trailing words: those words are prose, keep them.
      actions.push(action.target || action.name);
      replacements.push({
        start: match.index,
        end: match.index + match[0].length,
        text: rawValue
      });
      continue;
    } else {
      actions.push(action.target || action.name);
    }

    replacements.push({ start: match.index, end: match.index + match[0].length, text: '' });
  }

  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const r = replacements[i];
    visible = visible.slice(0, r.start) + r.text + visible.slice(r.end);
  }

  return {
    values,
    actions,
    unknown,
    warnings,
    visible: visible.replace(/[ \t]{2,}/g, ' ').replace(/ *\n */g, '\n').trim()
  };
}

/**
 * Fragment handling for a live transcript.
 * Tags arrive split across deltas ("[no" + "te] ..."), so a chunk is only parsed
 * when it is complete. An unterminated '[' is held for the next call.
 */
export function splitIncomplete(text) {
  const open = text.lastIndexOf('[');
  if (open >= 0 && text.indexOf(']', open) < 0) {
    return { complete: text.slice(0, open), held: text.slice(open) };
  }
  return { complete: text, held: '' };
}

/** Remove every mark, known or not — used before any text reaches a human or a TTS engine. */
export function stripMarks(text) {
  return String(text || '')
    .replace(/\[[^\[\]\n]{1,48}\][^\[\n]*/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
