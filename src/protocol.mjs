/**
 * Reading the Live protocol's answer.
 *
 * The session endpoint answers:
 *   { "session": { "id": "live_u1_…" }, "transport": { "type": "webrtc", "sdp": "v=0\r\n…" } }
 *
 * The first version of this looked for a top-level `sdp` and rejected a perfectly good answer
 * with "GPT-Live response did not include an SDP answer" — so the shape lives here, tested
 * against a real captured payload, instead of being guessed at the call site.
 */

export function extractAnswerSdp(data) {
  if (!data) return null;
  if (data.transport && typeof data.transport.sdp === 'string' && data.transport.sdp.trim()) return data.transport.sdp;
  if (typeof data.sdp === 'string' && data.sdp.trim()) return data.sdp;
  if (data.answer && typeof data.answer.sdp === 'string') return data.answer.sdp;
  if (data.data && typeof data.data.sdp === 'string') return data.data.sdp;
  if (typeof data.answerSdp === 'string') return data.answerSdp;
  return null;
}

export function extractSessionId(data) {
  if (!data) return null;
  if (data.session && data.session.id) return data.session.id;
  if (data.id) return data.id;
  return null;
}
