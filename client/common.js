// Protocolo binario: [tipo u8][flags u8][streamId u16 LE][timestamp f64 LE (microssegundos)] + payload
export const HEADER = 12;
export const T_VIDEO = 1;
export const T_AUDIO = 2;
export const F_KEY = 1;

export function pack(type, key, timestamp, chunk) {
  const buf = new ArrayBuffer(HEADER + chunk.byteLength);
  const dv = new DataView(buf);
  dv.setUint8(0, type);
  dv.setUint8(1, key ? F_KEY : 0);
  dv.setFloat64(4, timestamp, true);
  chunk.copyTo(new Uint8Array(buf, HEADER));
  return buf;
}

export function unpack(buf) {
  const dv = new DataView(buf);
  return {
    type: dv.getUint8(0),
    key: (dv.getUint8(1) & F_KEY) !== 0,
    id: dv.getUint16(2, true),
    timestamp: dv.getFloat64(4, true),
    data: new Uint8Array(buf, HEADER),
  };
}

export async function post(path, body) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(json.error || `Erro ${r.status}`);
  return json;
}

export const wsUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

export const $ = (sel) => document.querySelector(sel);
