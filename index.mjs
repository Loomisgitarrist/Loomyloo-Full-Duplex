/**
 * Loomyloo Full-Duplex  ·  the shared voice layer for any Loomyloo web app
 * ======================================================================
 * One service. Any of Loomis's pages can put a microphone on itself by sending its
 * SDP offer plus a list of actions here — the server turns those actions into the
 * delegation tools and the bracket vocabulary, and never needs to know what the app does.
 *
 * WHY gpt-live-1 AND NOT THE REALTIME API
 *   gpt-live-1 is FULL DUPLEX: it listens and speaks at the same time, and OpenAI removed
 *   the turn detector from the audio path. No server_vad, no silence threshold, no
 *   "has the user finished?" guess. That is what survives a household talking over itself.
 *   It also DELEGATES: the voice converses, a backend model reasons and picks tools on an
 *   async path, so speech never stalls waiting for a decision.
 *
 * HOW A SESSION STARTS
 *   No ephemeral token. The browser makes a WebRTC offer, POSTs the SDP here, we exchange
 *   it with https://api.openai.com/v1/live/sessions and hand back the answer SDP. The key
 *   never leaves this process and the browser never talks to OpenAI.
 *
 * ROUTES
 *   GET  /health                 keys wired, model names, uptime
 *   GET  /api/live/config        defaults + accepted voices
 *   POST /api/live/instructions  build the prompts WITHOUT calling OpenAI (read them)
 *   POST /api/live/session       the SDP exchange
 *   POST /api/live/bracket/parse debug: parse marks out of text against a vocabulary
 *
 * ENV
 *   OPENAI_API_KEY          required for /api/live/session
 *   PORT                    default 8080
 *   GPT_LIVE_MODEL          default gpt-live-1
 *   GPT_LIVE_BACKEND_MODEL  default gpt-6-luna
 *   LIVE_VOICE              default marin
 *   ALLOWED_ORIGINS         extra origins, comma separated (loomyloo.app is always allowed)
 *   SESSION_LIMIT_PER_HOUR  default 100 per IP
 */

import express from 'express';
import {
  buildTools, buildInstructions, buildBackendInstructions,
  sanitiseActions, defaults, VOICES, LIMITS
} from './src/session.mjs';
import { buildVocabulary, parseMarks, splitIncomplete } from './src/bracket.mjs';
import { readPrompt, listPrompts, isValidPromptName } from './src/prompts.mjs';
import { extractAnswerSdp, extractSessionId } from './src/protocol.mjs';

const OPENAI_LIVE_SESSIONS_URL = 'https://api.openai.com/v1/live/sessions';
const PORT = Number(process.env.PORT || 8080);
const SESSION_LIMIT = Number(process.env.SESSION_LIMIT_PER_HOUR || 100);

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));

// ---------------------------------------------------------------- CORS
// Wide open on purpose: these pages are opened from file://, from localhost, from
// whatever subdomain, and from other machines on the tailnet. Any origin, any header,
// any method. Nothing here is authenticated — the session route is guarded by the per-IP
// rate limit instead.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS');
  const askedHeaders = req.headers['access-control-request-headers'];
  res.setHeader('Access-Control-Allow-Headers', askedHeaders || '*');
  res.setHeader('Access-Control-Expose-Headers', '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---------------------------------------------------------------- rate limit
const buckets = new Map();

function rateLimit(req, res, next) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
    .toString().split(',')[0].trim();
  const now = Date.now();
  const b = buckets.get(ip) || { started: now, count: 0 };
  if (now - b.started > 60 * 60 * 1000) { b.started = now; b.count = 0; }
  b.count += 1;
  buckets.set(ip, b);
  if (b.count > SESSION_LIMIT && req.path.endsWith('/session')) {
    return res.status(429).json({
      success: false,
      error: 'Too many live sessions from this address in the last hour.',
      limit: SESSION_LIMIT
    });
  }
  next();
}
app.use('/api/', rateLimit);

// ---------------------------------------------------------------- health / config
const startedAt = Date.now();

app.get('/health', (req, res) => {
  const d = defaults();
  res.json({
    ok: true,
    service: 'loomyloo-full-duplex',
    version: '1.0.0',
    protocol: 'gpt-live',
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    openaiConfigured: !!process.env.OPENAI_API_KEY,
    liveModel: d.liveModel,
    backendModel: d.backendModel,
    voice: d.voice,
    voices: VOICES.length,
    limits: LIMITS
  });
});

// ---------------------------------------------------------------- landing
// Opening the bare domain should not answer 404 — Loomis checks the URL first.
app.get('/', (req, res) => {
  const d = defaults();
  const running = Math.round((Date.now() - startedAt) / 1000);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Loomyloo Full-Duplex</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#08080a;color:#e8e8ee;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:48px 24px;max-width:760px;margin:0 auto}
h1{font-size:1.5rem;margin:0 0 4px;letter-spacing:.02em}
p.sub{color:#8b8b96;margin:0 0 28px;font-size:.9rem}
.badge{display:inline-flex;align-items:center;gap:8px;background:${process.env.OPENAI_API_KEY ? 'rgba(34,120,76,.18)' : 'rgba(140,40,40,.18)'};border:1px solid ${process.env.OPENAI_API_KEY ? 'rgba(110,231,160,.4)' : 'rgba(255,120,120,.4)'};color:${process.env.OPENAI_API_KEY ? '#8de0ae' : '#ff9b9b'};border-radius:999px;padding:5px 12px;font-size:.78rem;margin-bottom:24px}
table{width:100%;border-collapse:collapse;font-size:.86rem}
td{padding:9px 0;border-bottom:1px solid #1b1b20;vertical-align:top}
td:first-child{color:#8de0ae;white-space:nowrap;padding-right:18px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8rem}
code{background:#131318;padding:1px 6px;border-radius:4px;font-size:.82em}
.foot{margin-top:26px;color:#63636e;font-size:.78rem}
</style></head><body>
<h1>Loomyloo Full-Duplex</h1>
<p class="sub">The shared voice layer. Any page sends its SDP offer and its action list; the agent talks and acts.</p>
<div class="badge">${process.env.OPENAI_API_KEY ? '● OpenAI key present' : '● No OPENAI_API_KEY — sessions disabled'} · ${running}s up</div>
<table>
<tr><td>GET /health</td><td>keys wired, models, uptime, limits</td></tr>
<tr><td>GET /api/live/config</td><td>defaults and the ${VOICES.length} accepted voices</td></tr>
<tr><td>POST /api/live/instructions</td><td>build the prompts and the tool list without calling OpenAI</td></tr>
<tr><td>POST /api/live/session</td><td>the SDP exchange — <code>{ sdp, page, actions, context }</code></td></tr>
<tr><td>POST /api/live/bracket/parse</td><td>parse marks against a vocabulary</td></tr>
</table>
<p class="foot">live model <code>${d.liveModel}</code> · backend <code>${d.backendModel}</code> · voice <code>${d.voice}</code> · ${SESSION_LIMIT} sessions per IP per hour</p>
</body></html>`);
});

app.get('/api/live/config', (req, res) => {
  res.json({ success: true, ...defaults() });
});

// ---------------------------------------------------------------- instructions preview
app.post('/api/live/instructions', (req, res) => {
  const body = req.body || {};
  const { actions, dropped } = sanitiseActions(body.actions);
  const prompt = loadPrompt(body, body.promptFile);
  if (prompt.error) {
    return res.status(400).json({ success: false, error: prompt.error, ...(prompt.available ? { available: prompt.available } : {}) });
  }
  const ctx = {
    page: body.page,
    language: body.language,
    actions,
    context: body.context,
    persona: body.persona,
    extraInstructions: body.extraInstructions,
    promptTemplate: prompt.template
  };
  res.json({
    success: true,
    promptFile: body.promptFile || null,
    actions: actions.map((a) => ({ name: a.name, target: a.target, value: a.value })),
    dropped,
    instructions: buildInstructions(ctx),
    backendInstructions: buildBackendInstructions(ctx),
    tools: buildTools(actions),
    vocabulary: [...buildVocabulary(actions).keys()]
  });
});

// ---------------------------------------------------------------- SDP exchange
/** Load the page's text-file prompt, or explain why it could not be used. */
function loadPrompt(ctx, name) {
  if (!name) return { template: null, error: null };
  if (!isValidPromptName(name)) {
    return { template: null, error: `"${name}" is not a valid prompt name (lowercase letters, digits, - and _).` };
  }
  const text = readPrompt(name);
  if (!text) {
    const available = listPrompts().map((p) => p.name);
    return { template: null, error: `No prompt file "${name}.txt" on this server.`, available };
  }
  return { template: text, error: null };
}

app.post('/api/live/session', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const body = req.body || {};

  // Do NOT trim the offer. SDP needs CRLF line endings and a trailing CRLF; trimming the
  // tail makes OpenAI report "failed to unmarshal SDP: EOF". Validate a copy, send the original.
  const offerSdp = typeof body.sdp === 'string' ? body.sdp : '';
  if (!offerSdp.trim()) {
    return res.status(400).json({ success: false, error: 'Missing sdp offer' });
  }

  // Config check last, so a malformed request is a 400 and not a misleading 503.
  if (!process.env.OPENAI_API_KEY) {
    return res.status(503).json({
      success: false,
      error: 'OpenAI not configured',
      detail: 'OPENAI_API_KEY is missing on this server.'
    });
  }

  const { actions, dropped } = sanitiseActions(body.actions);
  const d = defaults();

  const liveModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : d.liveModel;
  const backendModel = typeof body.backendModel === 'string' && body.backendModel.trim()
    ? body.backendModel.trim() : d.backendModel;

  // A custom voice id is an object { id }; a bare voice_ string makes OpenAI answer 403.
  let voice = d.voice;
  if (body.voice && typeof body.voice === 'object' && typeof body.voice.id === 'string' && body.voice.id.trim()) {
    voice = { id: body.voice.id.trim() };
  } else if (typeof body.voice === 'string' && /^voice_/.test(body.voice.trim())) {
    voice = { id: body.voice.trim() };
  } else if (typeof body.voice === 'string' && body.voice.trim()) {
    voice = body.voice.trim();
  }

  const prompt = loadPrompt(body, body.promptFile);
  if (prompt.error) {
    return res.status(400).json({
      success: false,
      error: prompt.error,
      ...(prompt.available ? { available: prompt.available } : {})
    });
  }

  const ctx = {
    page: body.page,
    language: body.language,
    actions,
    context: body.context,
    persona: body.persona,
    extraInstructions: body.extraInstructions,
    promptTemplate: prompt.template
  };

  const sessionConfig = {
    session: {
      model: liveModel,
      instructions: buildInstructions(ctx),
      // Voice only — NO audio.format on a WebRTC session (WebSocket only; sending it
      // produces the same misleading SDP/EOF error).
      audio: { output: { voice } },
      // Talking and thinking are separate paths.
      delegation: {
        type: 'responses',
        responses: {
          model: backendModel,
          instructions: buildBackendInstructions(ctx),
          tools: buildTools(actions),
          tool_choice: 'auto',
          parallel_tool_calls: true
        }
      }
      // No turn detection: gpt-live-1 is full duplex and decides for itself.
    },
    transport: {
      type: 'webrtc',
      sdp: offerSdp
    }
  };

  try {
    const r = await fetch(OPENAI_LIVE_SESSIONS_URL, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
        'OpenAI-Safety-Identifier': 'loomyloo-full-duplex'
      },
      body: JSON.stringify(sessionConfig)
    });

    const raw = await r.text();
    if (!r.ok) {
      let detail = raw;
      try { detail = JSON.parse(raw); } catch (e) { /* keep raw text */ }
      console.error('[session] OpenAI refused:', r.status, raw.slice(0, 400));
      return res.status(r.status).json({
        success: false,
        error: 'Failed to start GPT-Live session',
        details: detail
      });
    }

    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    const answerSdp = extractAnswerSdp(data);
    if (!answerSdp) {
      return res.status(502).json({
        success: false,
        error: 'GPT-Live response did not include an SDP answer',
        response: raw.slice(0, 600)
      });
    }

    res.json({
      success: true,
      protocol: 'gpt-live',
      fullDuplex: true,
      sdp: answerSdp,
      answerSdp,
      sessionId: extractSessionId(data),
      promptFile: body.promptFile || null,
      model: liveModel,
      backendModel,
      voice: typeof voice === 'string' ? voice : voice.id,
      tools: actions.map((a) => a.name),
      dropped,
      vocabulary: actions.map((a) => a.target),
      ...(body.debug ? { instructions: sessionConfig.session.instructions } : {})
    });
  } catch (error) {
    console.error('[session] failed:', error);
    res.status(502).json({
      success: false,
      error: 'Failed to start GPT-Live session',
      message: String(error && error.message ? error.message : error)
    });
  }
});

// ---------------------------------------------------------------- prompt files
app.get('/api/live/prompts', (req, res) => {
  res.json({ success: true, dir: 'prompts/', prompts: listPrompts() });
});

app.get('/api/live/prompts/:name', (req, res) => {
  const text = readPrompt(req.params.name);
  if (text === null) {
    return res.status(404).json({ success: false, error: 'No such prompt file.', available: listPrompts().map((p) => p.name) });
  }
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(text);
});

// ---------------------------------------------------------------- bracket debug
app.post('/api/live/bracket/parse', (req, res) => {
  const body = req.body || {};
  const { actions } = sanitiseActions(body.actions);
  const vocabulary = buildVocabulary(actions);

  // A live transcript arrives in fragments: "[prompt" must be HELD for the next chunk,
  // not parsed and lost. The client keeps `held` and prepends it next time.
  const { complete, held } = splitIncomplete(String(body.text || ''));
  res.json({ success: true, ...parseMarks(complete, vocabulary), held });
});

// ---------------------------------------------------------------- boot
app.listen(PORT, '0.0.0.0', () => {
  const d = defaults();
  console.log(`[full-duplex] listening on :${PORT}`);
  console.log(`[full-duplex] live=${d.liveModel} backend=${d.backendModel} voice=${d.voice}`);
  console.log(`[full-duplex] OPENAI_API_KEY ${process.env.OPENAI_API_KEY ? 'present' : 'MISSING'}`);
});

export default app;
