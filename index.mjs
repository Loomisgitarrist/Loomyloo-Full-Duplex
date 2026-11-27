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
 *   SESSION_LIMIT_PER_HOUR  default 40 per IP
 */

import express from 'express';
import {
  buildTools, buildInstructions, buildBackendInstructions,
  sanitiseActions, defaults, VOICES, LIMITS
} from './src/session.mjs';
import { buildVocabulary, parseMarks, splitIncomplete } from './src/bracket.mjs';

const OPENAI_LIVE_SESSIONS_URL = 'https://api.openai.com/v1/live/sessions';
const PORT = Number(process.env.PORT || 8080);
const SESSION_LIMIT = Number(process.env.SESSION_LIMIT_PER_HOUR || 40);

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));

// ---------------------------------------------------------------- CORS
const ORIGIN_RE = /^https?:\/\/([a-z0-9-]+\.)*loomyloo\.app(:\d+)?$/i;
const EXTRA_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

function originAllowed(origin) {
  if (!origin) return true;                       // curl, file://, server-to-server
  if (origin === 'null') return true;             // a local file opened in the browser
  if (ORIGIN_RE.test(origin)) return true;
  if (EXTRA_ORIGINS.includes(origin)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  return false;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && originAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Full-Duplex');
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

app.get('/api/live/config', (req, res) => {
  res.json({ success: true, ...defaults() });
});

// ---------------------------------------------------------------- instructions preview
app.post('/api/live/instructions', (req, res) => {
  const body = req.body || {};
  const { actions, dropped } = sanitiseActions(body.actions);
  const ctx = {
    page: body.page,
    language: body.language,
    actions,
    context: body.context,
    persona: body.persona,
    extraInstructions: body.extraInstructions
  };
  res.json({
    success: true,
    actions: actions.map((a) => ({ name: a.name, target: a.target, value: a.value })),
    dropped,
    instructions: buildInstructions(ctx),
    backendInstructions: buildBackendInstructions(ctx),
    tools: buildTools(actions),
    vocabulary: [...buildVocabulary(actions).keys()]
  });
});

// ---------------------------------------------------------------- SDP exchange
function extractAnswerSdp(data) {
  if (!data) return null;
  if (typeof data.sdp === 'string' && data.sdp.trim()) return data.sdp;
  if (data.answer && typeof data.answer.sdp === 'string') return data.answer.sdp;
  if (data.data && typeof data.data.sdp === 'string') return data.data.sdp;
  if (typeof data.answerSdp === 'string') return data.answerSdp;
  return null;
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

  const ctx = {
    page: body.page,
    language: body.language,
    actions,
    context: body.context,
    persona: body.persona,
    extraInstructions: body.extraInstructions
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
      sessionId: (data && data.session && data.session.id) || (data && data.id) || null,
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
