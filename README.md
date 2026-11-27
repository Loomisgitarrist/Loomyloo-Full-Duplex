# Loomyloo Full-Duplex

The shared voice layer for Loomis's web apps. Put a microphone on any page and let the
agent actually operate it — call the tools the page registers, or write bracket-targeted
text into a field.

One service. Nothing app-specific lives here: a page sends its own context and its own
action list, and this server turns them into the delegation tools plus the bracket
vocabulary.

```
browser (OAI/full-duplex.js)          this server                     OpenAI
  mic ──► RTCPeerConnection ──offer──► POST /api/live/session ──SDP──► /v1/live/sessions
  tool call ◄── data channel ◄──────────────────────────────────────┘  (gpt-live-1)
  executes page action
```

## Protocol facts (learned in production, not guessed)

- **Live is a separate protocol, not the Realtime API.** `POST https://api.openai.com/v1/live/sessions`
  with `{ session, transport: { type: 'webrtc', sdp } }` returns the answer SDP. There is no
  ephemeral token; the key never leaves this process.
- **Never trim the SDP.** It needs CRLF line endings and a trailing CRLF.
- **No `audio.format`** on a WebRTC session — WebSocket only; sending it makes OpenAI report a
  misleading `failed to unmarshal SDP: EOF`.
- **No turn detection.** gpt-live-1 is full duplex and decides for itself.
- **Delegation** separates talking from thinking: the voice model converses while a backend
  model (`gpt-6-luna` by default) reasons and chooses tools off the audio path.
- A custom voice id must be sent as `{ id }`.

## Routes

| Method | Path | What it does |
|---|---|---|
| GET | `/health` | keys wired, model names, uptime, limits |
| GET | `/api/live/config` | defaults and accepted voices |
| POST | `/api/live/instructions` | build the prompts without calling OpenAI — read them |
| POST | `/api/live/session` | the SDP exchange |
| POST | `/api/live/bracket/parse` | debug: parse marks out of text |

### `POST /api/live/session`

```json
{
  "sdp": "v=0\r\n...",
  "page": "Real-Time Video Cutter",
  "language": "en",
  "voice": "marin",
  "persona": "optional — replaces the generic identity",
  "context": { "sceneCount": 2, "prompt": "a rainy rooftop" },
  "actions": [
    {
      "name": "insert_prompt",
      "description": "Write text into the prompt box",
      "target": "prompt",
      "value": "a text value",
      "parameters": {
        "type": "object",
        "properties": { "text": { "type": "string" } },
        "required": ["text"],
        "additionalProperties": false
      }
    }
  ]
}
```

Returns `{ success, sdp, sessionId, model, backendModel, voice, tools, vocabulary, dropped }`.

## CORS

Deliberately open: any origin, any header, any method, and preflights answer 204. The
service holds no credentials of the caller, so the only guard that matters is the per-IP
session rate limit.

## Two channels for actions

1. **Delegation tools** (default). The model calls a function; nothing is spoken, so nothing
   can leak into the audio.
2. **Bracket targeting** (fallback). `[prompt] a rainy rooftop`. Only targets from the page's
   registered vocabulary fire, unknown targets are reported and never executed, and a mark in
   the model's own text would be spoken — the client strips it before it reaches a human.

## Env

| Name | Default | Notes |
|---|---|---|
| `OPENAI_API_KEY` | — | required for `/api/live/session` |
| `PORT` | `8080` | |
| `GPT_LIVE_MODEL` | `gpt-live-1` | the voice |
| `GPT_LIVE_BACKEND_MODEL` | `gpt-6-luna` | the reasoner + tool chooser |
| `LIVE_VOICE` | `marin` | |
| `SESSION_LIMIT_PER_HOUR` | `100` | per IP, sessions only |

## Run

```bash
npm install
OPENAI_API_KEY=... npm start
```

## Docker (what Coolify serves)

```bash
docker build -t loomyloo-full-duplex .
docker run -p 8080:8080 -e OPENAI_API_KEY=... loomyloo-full-duplex
```

The image is `node:22-alpine`, listens on `$PORT` (Coolify injects it), and has a
healthcheck against `/health`.
