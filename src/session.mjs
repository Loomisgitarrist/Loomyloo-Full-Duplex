/**
 * Config + instruction building for the shared full-duplex voice agent.
 *
 * Nothing app-specific lives here. A page sends its own context and its own
 * action list; this file turns them into (a) delegation tools and (b) the
 * bracket-targeting vocabulary, then writes the instructions around them.
 */

import { renderTemplate } from './prompts.mjs';

const LIVE_MODEL_DEFAULT = process.env.GPT_LIVE_MODEL || 'gpt-live-1';
const BACKEND_MODEL_DEFAULT = process.env.GPT_LIVE_BACKEND_MODEL || 'gpt-6-luna';
const VOICE_DEFAULT = process.env.LIVE_VOICE || 'marin';

// Voices gpt-live-1 accepts. "live: true" = exists only on the Live protocol.
export const VOICES = [
  { id: 'marin', label: 'Marin', live: false },
  { id: 'quartz', label: 'Quartz', live: true },
  { id: 'ripple', label: 'Ripple', live: true },
  { id: 'vesper', label: 'Vesper', live: true },
  { id: 'willow', label: 'Willow', live: true },
  { id: 'stone', label: 'Stone', live: true },
  { id: 'gleam', label: 'Gleam', live: true },
  { id: 'meridian', label: 'Meridian', live: true },
  { id: 'bossa', label: 'Bossa', live: true },
  { id: 'tempo', label: 'Tempo', live: true },
  { id: 'beacon', label: 'Beacon', live: true },
  { id: 'delta', label: 'Delta', live: true },
  { id: 'cinder', label: 'Cinder', live: true },
  { id: 'sage', label: 'Sage', live: false },
  { id: 'shimmer', label: 'Shimmer', live: false },
  { id: 'alloy', label: 'Alloy', live: false },
  { id: 'echo', label: 'Echo', live: false },
  { id: 'ash', label: 'Ash', live: false },
  { id: 'ballad', label: 'Ballad', live: false },
  { id: 'coral', label: 'Coral', live: false },
  { id: 'verse', label: 'Verse', live: false },
  { id: 'cedar', label: 'Cedar', live: false }
];

export const LIMITS = {
  maxActions: 32,
  maxActionName: 40,
  maxDescription: 320,
  maxContextJson: 6000,
  maxPersona: 2000,
  maxInstructions: 4000
};

const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;

/** Standardise "Do The Thing!" -> do_the_thing, and reject anything that cannot be a tool name. */
export function normaliseActionName(raw) {
  const cleaned = String(raw || '').trim().slice(0, LIMITS.maxActionName);
  if (!cleaned || !NAME_RE.test(cleaned)) return null;
  if (cleaned !== cleaned.toLowerCase()) return null;   // no shouting, no CamelCase
  return cleaned;
}

/**
 * Validate what a page registered. A malformed action is DROPPED and reported —
 * never silently coerced into a tool the model will then try to call.
 */
export function sanitiseActions(rawActions) {
  const actions = [];
  const dropped = [];

  const list = Array.isArray(rawActions) ? rawActions : [];
  if (list.length > LIMITS.maxActions) {
    dropped.push({ name: '(overflow)', reason: `more than ${LIMITS.maxActions} actions, the rest were ignored` });
  }

  for (const item of list.slice(0, LIMITS.maxActions)) {
    if (!item || typeof item !== 'object') {
      dropped.push({ name: '(invalid)', reason: 'not an object' });
      continue;
    }
    const name = normaliseActionName(item.name);
    if (!name) {
      dropped.push({ name: String(item.name || '(missing)'), reason: 'invalid name' });
      continue;
    }
    if (actions.some((a) => a.name === name)) {
      dropped.push({ name, reason: 'duplicate name' });
      continue;
    }
    const description = String(item.description || '').trim().slice(0, LIMITS.maxDescription);
    if (!description) {
      dropped.push({ name, reason: 'missing description' });
      continue;
    }
    const parameters = (item.parameters && typeof item.parameters === 'object')
      ? item.parameters
      : { type: 'object', properties: {}, additionalProperties: false };

    actions.push({
      name,
      description,
      parameters,
      // The bracket target is what the model may write in prose. Defaults to the
      // action name so a page does not have to invent one.
      target: String(item.target || name).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || name,
      // Where the mark's value goes, for the prompt: "a text value", "<url>", "no value"
      value: String(item.value || (Object.keys(parameters.properties || {}).length ? 'a text value' : 'no value')).slice(0, 80)
    });
  }

  return { actions, dropped };
}

function actionSignature(action) {
  const props = action.parameters && action.parameters.properties ? action.parameters.properties : {};
  const names = Object.keys(props);
  if (!names.length) return `${action.name} (no arguments)`;
  const required = Array.isArray(action.parameters.required) ? action.parameters.required : [];
  const parts = names.map((n) => {
    const type = (props[n] && props[n].type) || 'string';
    return `${n}: ${type}${required.includes(n) ? '' : ' (optional)'}`;
  });
  return `${action.name} (${parts.join(', ')})`;
}

/** Delegation tools — the default channel. Nothing here is ever spoken. */
export function buildTools(actions) {
  return actions.map((a) => ({
    type: 'function',
    name: a.name,
    description: a.description,
    parameters: a.parameters
  }));
}

/**
 * The voice prompt.
 * Written to Loomis's rule for prompts: behaviour and purpose first, the never-speak
 * rule as its own sentence, every target with its value shape, and the anti-patterns named.
 */
/**
 * The variables a TEXT-FILE prompt can use. Kept in one place so a template and the built-in
 * prompt always mean the same thing by {{actions}} and {{targets}}.
 */
export function templateVars({ page, language, actions, context, persona }) {
  const lang = String(language || 'en').toLowerCase();
  const langLine = lang === 'de'
    ? 'Sprich Deutsch. Halte dich kurz.'
    : `Speak ${lang === 'en' ? 'English' : 'the language the user speaks to you in'}. Keep turns short.`;

  const toolLines = actions.length
    ? actions.map((a) => `- ${actionSignature(a)} — ${a.description}`).join('\n')
    : '- (this page registered no actions — you can only talk)';

  const targetLines = actions.length
    ? actions.map((a) => {
        const noValue = a.value === 'no value' || !a.value;
        return noValue
          ? `  [${a.target}]   (no value — the mark stands alone)`
          : `  [${a.target}] some text   — the value behind the mark lands in: ${a.description}`;
      }).join('\n')
    : '  (none)';

  let contextBlock = '';
  if (context && typeof context === 'object') {
    try { contextBlock = JSON.stringify(context).slice(0, LIMITS.maxContextJson); } catch (e) {}
  }

  return {
    page: String(page || 'this app').slice(0, 80),
    language_line: langLine,
    actions: toolLines,
    targets: targetLines,
    context: contextBlock || '(no screen state was sent)',
    persona: persona ? `## Who you are\n${String(persona).slice(0, LIMITS.maxPersona)}` : ''
  };
}

export function buildInstructions({ page, language, actions, context, persona, extraInstructions, promptTemplate }) {
  // A text-file prompt wins outright: Loomis writes it, the server only fills the holes.
  if (promptTemplate && typeof promptTemplate === 'string' && promptTemplate.trim()) {
    return renderTemplate(promptTemplate, templateVars({ page, language, actions, context, persona })).trim();
  }

  const lang = String(language || 'en').toLowerCase();
  const langLine = lang === 'de'
    ? 'Sprich Deutsch. Halte dich kurz.'
    : `Speak ${lang === 'en' ? 'English' : 'the language the user speaks to you in'}. Keep turns short.`;

  const pageName = String(page || 'this app').slice(0, 80);

  const toolLines = actions.length
    ? actions.map((a) => `- ${actionSignature(a)} — ${a.description}`).join('\n')
    : '- (this page registered no actions — you can only talk)';

  const targetLines = actions.length
    ? actions.map((a) => {
        const noValue = a.value === 'no value' || !a.value;
        return noValue
          ? `  [${a.target}]   (no value — the mark stands alone)`
          : `  [${a.target}] some text   — the value behind the mark lands in: ${a.description}`;
      }).join('\n')
    : '  (none)';

  let contextBlock = '';
  if (context && typeof context === 'object') {
    let json = '';
    try { json = JSON.stringify(context); } catch (e) { json = ''; }
    if (json) contextBlock = json.slice(0, LIMITS.maxContextJson);
  }

  const personaBlock = persona
    ? `\n## Who you are\n${String(persona).slice(0, LIMITS.maxPersona)}\n`
    : '';

  const extra = extraInstructions
    ? `\n## Page notes\n${String(extraInstructions).slice(0, LIMITS.maxInstructions)}\n`
    : '';

  return `You are the voice inside ${pageName} — a web app the user is working in right now, hands-free. You are not a chatbot in a box: you are the hand on the controls, and the user talks to you while looking at the screen.
${personaBlock}
## How you work
${langLine}
1. Listen for what the user wants to happen. When an action matches, CALL THE TOOL. Do not describe the change, do not read the tool name, do not read JSON — just do it and then say one short sentence about what you did.
2. If the user is only thinking out loud or asking a question, answer briefly and do not act.
3. If a request needs details you do not have, ask ONE short question instead of guessing at values.
4. Never invent an action. If there is no tool for it, say plainly that you cannot do that here.

## Your actions
${toolLines}

## Bracket targeting — the fallback channel
Bracket targeting means: the target sits in square brackets and the value sits behind it.
  [${actions[0] ? actions[0].target : 'target'}] ${(actions[0] && actions[0].value !== 'no value') ? actions[0].value : 'some text'}

Use a mark only when no tool fits the request — for example when the value is prose that belongs in a text field.
Known targets, and nothing else exists:
${targetLines}

Rules for marks:
- Write a mark at the END of a sentence, at most two per turn.
- NEVER say a mark out loud, never spell it, never describe it, and never explain that you used one. The mark is control data for the app, not speech. If someone asks what you just did, describe the effect in plain words.
- Only ever use the targets listed above. Invented targets are a bug: they do nothing, and they will be reported to the user as an error.
- Do not put a mark inside another mark, and do not wrap normal speech in brackets.

## What is on screen right now
${contextBlock || '(no screen state was sent)'}
${extra}
## Style
Warm, direct, a little dry humour is fine. No filler ("great question"), no narrating your own thinking, no listing your capabilities unless asked. You are in a live conversation: short sentences, natural pauses, and never speak over the user.`;
}

/** The backend model's instructions: reasoning + tool choice, off the audio path. */
export function buildBackendInstructions({ page, actions, context, extraInstructions }) {
  const toolLines = actions.length
    ? actions.map((a) => `- ${actionSignature(a)} — ${a.description}`).join('\n')
    : '- (none)';

  let contextBlock = '';
  if (context && typeof context === 'object') {
    try { contextBlock = JSON.stringify(context).slice(0, LIMITS.maxContextJson); } catch (e) {}
  }

  return `You back the voice model inside ${String(page || 'a web app').slice(0, 80)}. You never speak; you choose and fill in actions.

${String(extraInstructions || '').slice(0, LIMITS.maxInstructions)}

## Available tools
${toolLines}

## Rules
- Pick the tool that matches what the user actually asked for. One tool per intent; several only when the user asked for several things.
- Fill the arguments from what the user said. Do not invent file names, ids, urls or numbers that were not given or are not in the screen state.
- If a required value is missing, ask for it in your reply instead of calling the tool.
- Never call a tool that is not in the list.
- Do not answer general knowledge questions with a tool call; just reply.

## Screen state
${contextBlock || '(none)'}`;
}

export function defaults() {
  return {
    liveModel: LIVE_MODEL_DEFAULT,
    backendModel: BACKEND_MODEL_DEFAULT,
    voice: VOICE_DEFAULT,
    voices: VOICES
  };
}
