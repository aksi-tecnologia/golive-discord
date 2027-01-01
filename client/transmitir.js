// Pagina de transmissao (fora do Discord): captura a tela, codifica com WebCodecs e envia ao servidor.
import { $, post, pack, T_VIDEO, T_AUDIO, wsUrl } from './common.js';
import { ClipBuffer } from './clip.js';

const params = new URLSearchParams(location.search);
const FAKE = params.has('fake'); // padrao de teste no lugar da captura de tela
const FORCED_CODEC = params.get('codec');
const CODECS = ['avc1.640033', 'avc1.64002a', 'avc1.4d002a', 'avc1.42e02a', 'avc1.42e01f', 'vp09.00.41.08', 'vp8'];
const KEY_INTERVAL = 3000; // ms entre keyframes periodicos
const MAX_WS_BUFFER = 1.5 * 1024 * 1024;

const el = {
  login: $('#login'), form: $('#login-form'), name: $('#name'), password: $('#password'), loginMsg: $('#login-msg'),
  panel: $('#panel'), who: $('#who'), res: $('#q-res'), fps: $('#q-fps'), bitrate: $('#q-bitrate'), hint: $('#q-hint'),
  audio: $('#q-audio'), start: $('#btn-start'), stop: $('#btn-stop'), clip: $('#btn-clip'), clipMsg: $('#clip-msg'), preview: $('#preview'), stats: $('#stats'), msg: $('#msg'),
};

let session = null;
let st = null; // estado da transmissao ativa
let clip = null; // ultimo minuto; continua disponivel depois de parar
let savingClip = false;

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const autoBitrate = (w, h, fps) => Math.round(Math.min(20e6, Math.max(1.5e6, w * h * fps * 0.07)));
const setMsg = (t) => {
  el.msg.textContent = t;
  el.msg.hidden = !t;
};
const quality = () => ({
  height: Number(el.res.value), // 0 = original
  fps: Number(el.fps.value),
  bitrate: Number(el.bitrate.value) * 1e6, // 0 = automatico
  hint: el.hint.value,
});

// ---------- sessao ----------
function store(s) {
  session = s;
  try {
    sessionStorage.setItem('golive-session', s);
  } catch {}
}

async function init() {
  if (!('VideoEncoder' in window) || !('MediaStreamTrackProcessor' in window)) {
    el.login.hidden = false;
    el.form.hidden = true;
    el.loginMsg.textContent = 'Este navegador não suporta a transmissão. Use Chrome ou Edge no computador.';
    return;
  }
  const ticket = params.get('t');
  if (ticket) {
    history.replaceState(null, '', location.pathname + (FAKE ? '?fake=1' : ''));
    try {
      const r = await post('/api/redeem', { ticket });
      store(r.session);
      return ready(r.user.name);
    } catch (e) {
      el.loginMsg.textContent = e.message;
    }
  } else {
    try {
      const saved = sessionStorage.getItem('golive-session');
      if (saved) {
        session = saved;
        return ready('');
      }
    } catch {}
  }
  const cfg = await (await fetch('/api/config')).json();
  el.login.hidden = false;
  if (!cfg.allowBrowser) {
    el.form.hidden = true;
    if (!el.loginMsg.textContent) el.loginMsg.textContent = 'Abra esta página pelo botão Transmitir dentro da atividade no Discord.';
  }
}

el.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const g = await post('/api/guest', { name: el.name.value, room: params.get('sala') });
    await post('/api/login', { session: g.session, password: el.password.value });
    el.password.value = '';
    store(g.session);
    ready(g.user.name);
  } catch (err) {
    el.loginMsg.textContent = err.message;
  }
});

function ready(name) {
  el.login.hidden = true;
  el.panel.hidden = false;
  el.who.textContent = name ? `Transmitindo como ${name}` : '';
}

// ---------- captura ----------
function fakeStream(q) {
  const c = document.createElement('canvas');
  c.width = 1281; // impar de proposito: exercita o ajuste para dimensoes pares
  c.height = 721;
  const ctx = c.getContext('2d');
  let n = 0;
  const draw = () => {
    ctx.fillStyle = `hsl(${n % 360} 60% 30%)`;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#fff';
    ctx.font = '120px sans-serif';
    ctx.fillText(`teste ${n++}`, 80 + (n % 300), 380);
  };
  draw();
  const timer = setInterval(draw, 1000 / q.fps);
  const stream = c.captureStream(q.fps);
  const ac = new AudioContext();
  const osc = ac.createOscillator();
  const dest = ac.createMediaStreamDestination();
  osc.connect(dest);
  osc.start();
  stream.addTrack(dest.stream.getAudioTracks()[0]);
  stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer));
  return stream;
}

function videoConstraints(q) {
  const c = { frameRate: { ideal: q.fps, max: q.fps } };
  if (q.height) c.height = { max: q.height };
  return c;
}

async function pickCodec(base) {
  const list = FORCED_CODEC ? [FORCED_CODEC] : CODECS;
  for (const codec of list) {
    try {
      const cfg = { ...base, codec, ...(codec.startsWith('avc1') ? { avc: { format: 'annexb' } } : {}) };
      if ((await VideoEncoder.isConfigSupported(cfg)).supported) return codec;
    } catch {}
  }
  throw new Error('Nenhum codec de vídeo suportado neste navegador.');
}

async function configureEncoder(s) {
  const width = even(s.srcW);
  const height = even(s.srcH);
  const bitrate = s.q.bitrate || autoBitrate(width, height, s.q.fps);
  const base = { width, height, bitrate, framerate: s.q.fps, latencyMode: 'realtime' };
  if (!s.codec) s.codec = await pickCodec(base);
  s.clip.reconfigured();
  s.encoder.configure({ ...base, codec: s.codec, ...(s.codec.startsWith('avc1') ? { avc: { format: 'annexb' } } : {}) });
  s.forceKey = true;
  s.dirty = false;
  s.video = { codec: s.codec, width, height, fps: s.q.fps, bitrate };
  announce(s);
}

// publica (primeira vez em cada conexao) ou atualiza os metadados
function announce(s) {
  if (!s.video || !s.ws || s.ws.readyState !== 1) return;
  s.ws.send(JSON.stringify({ t: s.published ? 'config' : 'publish', session, video: s.video, audio: s.audio }));
  s.published = true;
  s.forceKey = true;
}

function sendMedia(s, buf) {
  if (s.ws && s.ws.readyState === 1 && s.published) {
    s.ws.send(buf);
    s.bytes += buf.byteLength;
  }
}

function encodeFrame(s, frame) {
  try {
    if (s.encoder.state !== 'configured') return;
    const congested = !s.ws || s.ws.readyState !== 1 || s.ws.bufferedAmount > MAX_WS_BUFFER || s.encoder.encodeQueueSize > 2;
    if (congested) {
      s.dropped++;
      return;
    }
    const t = performance.now();
    const key = s.forceKey || t - s.lastKey > KEY_INTERVAL;
    if (key) {
      s.forceKey = false;
      s.lastKey = t;
    }
    s.lastTs = frame.timestamp;
    s.encoder.encode(frame, { keyFrame: key });
  } finally {
    frame.close();
  }
}

async function videoLoop(s) {
  const reader = new MediaStreamTrackProcessor({ track: s.vtrack }).readable.getReader();
  s.readers.push(reader);
  while (s === st) {
    const { value: frame, done } = await reader.read();
    if (done) break;
    if (s !== st) {
      frame.close();
      break;
    }
    try {
      if (frame.displayWidth !== s.srcW || frame.displayHeight !== s.srcH || s.dirty) {
        s.srcW = frame.displayWidth;
        s.srcH = frame.displayHeight;
        await configureEncoder(s);
      }
      s.lastFrame?.close();
      s.lastFrame = frame.clone();
    } catch (e) {
      frame.close();
      return fail(e);
    }
    encodeFrame(s, frame);
  }
}

async function audioLoop(s) {
  const reader = new MediaStreamTrackProcessor({ track: s.atrack }).readable.getReader();
  s.readers.push(reader);
  let rate = 0;
  let channels = 0;
  while (s === st) {
    const { value: data, done } = await reader.read();
    if (done) break;
    try {
      if (s !== st) break;
      if (data.sampleRate !== rate || data.numberOfChannels !== channels) {
        rate = data.sampleRate;
        channels = data.numberOfChannels;
        s.aenc.configure({ codec: 'opus', sampleRate: rate, numberOfChannels: Math.min(2, channels), bitrate: 128000 });
        s.audio = { codec: 'opus', sampleRate: rate, channels: Math.min(2, channels) };
        announce(s);
      }
      if (s.aenc.encodeQueueSize < 10) s.aenc.encode(data);
    } catch (e) {
      console.warn('audio:', e.message);
    } finally {
      data.close();
    }
  }
}

function connect(s) {
  if (s !== st) return;
  const ws = new WebSocket(wsUrl());
  ws.binaryType = 'arraybuffer';
  s.ws = ws;
  s.published = false;
  ws.onopen = () => announce(s);
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    const m = JSON.parse(ev.data);
    if (m.t === 'keyframe') {
      s.forceKey = true;
      // tela parada nao gera quadros: reenvia o ultimo como keyframe
      setTimeout(() => {
        if (s === st && s.forceKey && s.lastFrame) {
          encodeFrame(s, new VideoFrame(s.lastFrame, { timestamp: s.lastTs + 1000 }));
        }
      }, 300);
    } else if (m.t === 'clip') saveClip().then((r) => s.ws?.readyState === 1 && s.ws.send(JSON.stringify({ t: 'clip-result', ...r })));
    else if (m.t === 'viewers' || m.t === 'published') s.viewers = m.viewers ?? m.n ?? s.viewers;
    else if (m.t === 'error') setMsg(m.error);
  };
  ws.onclose = (ev) => {
    if (s !== st) return;
    if (ev.code === 4003) {
      try {
        sessionStorage.removeItem('golive-session');
      } catch {}
      return fail(new Error('Sessão expirada. Clique em Transmitir de novo na atividade.'));
    }
    if (ev.code === 4005) return fail(new Error('ela foi parada pela atividade. Para voltar, clique em Iniciar transmissão.'));
    if (ev.code === 4000) return fail(new Error('Outra transmissão sua substituiu esta.'));
    setMsg('Conexão perdida. Reconectando...');
    setTimeout(() => connect(s), 1500);
  };
}

async function start() {
  if (st) return;
  setMsg('');
  const q = quality();
  let stream;
  try {
    stream = FAKE
      ? fakeStream(q)
      : await navigator.mediaDevices.getDisplayMedia({
          video: videoConstraints(q),
          audio: el.audio.checked ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 } : false,
          systemAudio: 'include',
          surfaceSwitching: 'include',
        });
  } catch (e) {
    return setMsg(e.name === 'NotAllowedError' ? 'Compartilhamento cancelado.' : `Falha na captura: ${e.message}`);
  }
  const vtrack = stream.getVideoTracks()[0];
  const atrack = el.audio.checked ? stream.getAudioTracks()[0] || null : null;
  vtrack.contentHint = q.hint;

  const s = {
    q, stream, vtrack, atrack, readers: [], ws: null, published: false, codec: null, video: null, audio: null,
    srcW: 0, srcH: 0, dirty: false, forceKey: true, lastKey: 0, lastTs: 0, lastFrame: null,
    clip: new ClipBuffer(), bytes: 0, frames: 0, dropped: 0, viewers: 0, encoder: null, aenc: null,
  };
  s.encoder = new VideoEncoder({
    output: (chunk, meta) => {
      s.frames++;
      s.clip.addVideo(chunk, meta);
      sendMedia(s, pack(T_VIDEO, chunk.type === 'key', chunk.timestamp, chunk));
    },
    error: (e) => fail(e),
  });
  if (atrack) {
    s.aenc = new AudioEncoder({
      output: (chunk, meta) => {
        s.clip.addAudio(chunk, meta);
        sendMedia(s, pack(T_AUDIO, true, chunk.timestamp, chunk));
      },
      error: (e) => console.warn('encoder de audio:', e.message),
    });
  }
  st = s;
  clip = s.clip;
  el.clip.hidden = false;
  el.clipMsg.textContent = '';
  vtrack.addEventListener('ended', () => s === st && stop());
  el.preview.srcObject = stream;
  el.start.hidden = true;
  el.stop.hidden = false;
  el.audio.disabled = true;
  if (!atrack && el.audio.checked) setMsg('Sem áudio: a fonte escolhida não compartilha som (marque "compartilhar áudio" na janela do navegador).');

  connect(s);
  videoLoop(s).catch(fail);
  if (atrack) audioLoop(s).catch((e) => console.warn(e));

  let lastBytes = 0;
  let lastFrames = 0;
  s.timer = setInterval(() => {
    const v = s.video;
    const mbps = (((s.bytes - lastBytes) * 8) / 1e6).toFixed(1);
    const fps = s.frames - lastFrames;
    lastBytes = s.bytes;
    lastFrames = s.frames;
    el.stats.textContent = v
      ? `${v.width}x${v.height} | ${fps} fps | ${mbps} Mbps | ${s.dropped} quadros descartados | ${s.viewers} assistindo | ${v.codec}${s.audio ? ' + opus' : ''}`
      : 'Aguardando o primeiro quadro...';
    window.__tx = { fps, mbps: Number(mbps), dropped: s.dropped, frames: s.frames, video: v, audio: s.audio };
  }, 1000);
}

function stop() {
  const s = st;
  if (!s) return;
  st = null;
  s.clip.end();
  clearInterval(s.timer);
  s.readers.forEach((r) => r.cancel().catch(() => {}));
  s.stream.getTracks().forEach((t) => t.stop());
  try {
    s.encoder.close();
  } catch {}
  try {
    s.aenc?.close();
  } catch {}
  s.lastFrame?.close();
  s.ws?.close();
  el.preview.srcObject = null;
  el.start.hidden = false;
  el.stop.hidden = true;
  el.audio.disabled = false;
  el.stats.textContent = '';
}

function fail(e) {
  console.error(e);
  stop();
  setMsg(`Transmissão interrompida: ${e.message}`);
}

// ---------- clipe ----------
async function saveClip() {
  if (!clip) return { ok: false, text: 'Não há transmissão para salvar.' };
  if (savingClip) return { ok: false, text: 'Já estou salvando um clipe.' };
  savingClip = true;
  el.clip.disabled = true;
  el.clipMsg.textContent = 'Montando o clipe...';
  let result;
  try {
    const { blob, ext, seconds } = await clip.build();
    const d = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const name = `golive-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}h${two(d.getMinutes())}m${two(d.getSeconds())}.${ext}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
    result = { ok: true, text: `Clipe de ${Math.round(seconds)} s enviado para os downloads do navegador (${(blob.size / 1e6).toFixed(1).replace('.', ',')} MB).` };
  } catch (e) {
    console.error(e);
    result = { ok: false, text: `Não deu para salvar o clipe: ${e.message}.` };
  }
  el.clipMsg.textContent = result.text;
  savingClip = false;
  el.clip.disabled = false;
  return result;
}
el.clip.addEventListener('click', saveClip);

// troca de qualidade ao vivo
async function applyQuality() {
  const s = st;
  if (!s) return;
  s.q = quality();
  s.vtrack.contentHint = s.q.hint;
  if (!FAKE) {
    try {
      await s.vtrack.applyConstraints(videoConstraints(s.q));
    } catch (e) {
      console.warn('applyConstraints:', e.message);
    }
  }
  s.dirty = true; // reconfigura o encoder no proximo quadro
}
[el.res, el.fps, el.bitrate, el.hint].forEach((x) => x.addEventListener('change', applyQuality));

el.start.addEventListener('click', start);
el.stop.addEventListener('click', stop);
window.addEventListener('pagehide', stop);
init().catch((e) => setMsg(e.message));
