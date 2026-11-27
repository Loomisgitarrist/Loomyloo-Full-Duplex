import { extractAnswerSdp, extractSessionId } from './src/protocol.mjs';

// the payload captured from a REAL call against /v1/live/sessions
const real = {
  session: { id: 'live_u1_EorLBp3oMsMZlslBirqpeY8LwuIAPDvK' },
  transport: { type: 'webrtc', sdp: 'v=0\r\no=- 1686554146474324334 1795790149 IN IP4 0.0.0.0\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111 0 8\r\n' }
};

const sdp = extractAnswerSdp(real);
console.log('sdp found:', !!sdp, '| starts:', JSON.stringify(sdp.slice(0, 12)));
console.log('session id:', extractSessionId(real));
console.log('empty rejected:', extractAnswerSdp({}) === null);
console.log('old shapes still work:', !!extractAnswerSdp({ sdp: 'v=0' }), !!extractAnswerSdp({ answer: { sdp: 'v=0' } }));
console.log('CRLF preserved:', sdp.includes('\r\n'));
