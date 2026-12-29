// Golive Discord - servidor: autenticacao (Discord OAuth + senha) e relay de midia por WebSocket.
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { WebSocketServer } from 'ws';

const env = process.env;
const PORT = Number(env.PORT || 3000);
const CLIENT_ID = env.DISCORD_CLIENT_ID || '';
const CLIENT_SECRET = env.DISCORD_CLIENT_SECRET || '';
const PASSWORD = env.ACCESS_PASSWORD || '';
const PUBLIC_URL = (env.PUBLIC_URL || (env.DOMAIN ? `https://${env.DOMAIN}` : `http://localhost:${PORT}`)).replace(/\/$/, '');
const ALLOW_BROWSER = env.ALLOW_BROWSER === 'true';
const ALLOWED_IDS = new Set((env.ALLOWED_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const REMEMBER_DAYS = Number(env.REMEMBER_DAYS ?? 30);
const DATA_DIR = env.DATA_DIR || './data';
const DISCORD_API = env.DISCORD_API || 'https://discord.com/api';

if (PASSWORD.length < 12) {
  console.error('ACCESS_PASSWORD precisa ter pelo menos 12 caracteres.');
  process.exit(1);
}

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const SESSION_TTL = 12 * 3600e3;
const TICKET_TTL = 5 * 60e3;
const MAX_STREAMS = 12;
const MAX_VIEWERS = 60;
const HIGH_WATER = 4 * 1024 * 1024; // acima disso o espectador esta atrasado: descarta ate o proximo keyframe
const LOW_WATER = 1 * 1024 * 1024;
const HEADER = 12; // [tipo u8][flags u8][streamId u16][timestamp f64]
const T_VIDEO = 1;
const T_AUDIO = 2;
const F_KEY = 1;

// muda a cada deploy: vai na URL de JS/CSS para o proxy do Discord e o navegador nao servirem versao antiga
const BUILD = Date.now().toString(36);
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const now = () => Date.now();

// ---------- estado ----------
const sessions = new Map(); // sid -> { user, authed, exp }
const tickets = new Map(); // ticket -> { user, exp }
let trusted = {}; // userId -> expiracao (ms)
const trustedFile = path.join(DATA_DIR, 'trusted.json');

async function loadTrusted() {
  try {
    trusted = JSON.parse(await readFile(trustedFile, 'utf8'));
  } catch {
    trusted = {};
  }
}
async function saveTrusted() {
  try {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(trustedFile, JSON.stringify(trusted));
  } catch (e) {
    console.warn('Nao foi possivel salvar trusted.json:', e.message);
  }
}
const isTrusted = (id) => REMEMBER_DAYS > 0 && trusted[id] > now();
const isAllowed = (user) => ALLOWED_IDS.size === 0 || (!user.guest && ALLOWED_IDS.has(user.id));

function newSession(user, authed = false) {
  const sid = rand();
  sessions.set(sid, { user, authed, exp: now() + SESSION_TTL });
  return sid;
}
function getSession(sid) {
  const s = typeof sid === 'string' ? sessions.get(sid) : null;
  if (!s || s.exp < now()) return null;
  return s;
}

setInterval(() => {
  const t = now();
  for (const [k, v] of sessions) if (v.exp < t) sessions.delete(k);
  for (const [k, v] of tickets) if (v.exp < t) tickets.delete(k);
  for (const [k, v] of fails) if (v.reset < t) fails.delete(k);
}, 60e3).unref();

// ---------- limite de tentativas de senha ----------
const fails = new Map(); // chave -> { n, reset }
const FAIL_WINDOW = 10 * 60e3;
const limits = { user: 5, ip: 30, global: 200 };
function blocked(keys) {
  const t = now();
  return keys.some(([kind, k]) => {
    const f = fails.get(`${kind}:${k}`);
    return f && f.reset > t && f.n >= limits[kind];
  });
}
function registerFail(keys) {
  const t = now();
  for (const [kind, k] of keys) {
    const key = `${kind}:${k}`;
    const f = fails.get(key);
    if (!f || f.reset < t) fails.set(key, { n: 1, reset: t + FAIL_WINDOW });
    else f.n++;
  }
}
function passwordOk(input) {
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 10_000) {
        reject(new Error('payload grande demais'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

async function discordUser(code) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
  });
  const tr = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!tr.ok) {
    const detail = (await tr.text().catch(() => '')).slice(0, 300);
    const err = new Error(`troca de codigo falhou (${tr.status}): ${detail}`);
    err.discord = { status: tr.status, detail };
    throw err;
  }
  const { access_token } = await tr.json();
  const ur = await fetch(`${DISCORD_API}/users/@me`, { headers: { authorization: `Bearer ${access_token}` } });
  if (!ur.ok) throw new Error(`users/@me falhou (${ur.status})`);
  const u = await ur.json();
  return {
    access_token,
    user: {
      id: String(u.id),
      name: u.global_name || u.username || 'usuario',
      avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64` : null,
    },
  };
}

const api = {
  'GET /api/config': async () => [200, { clientId: CLIENT_ID, allowBrowser: ALLOW_BROWSER, build: BUILD }],

  'POST /api/token': async (body) => {
    if (!CLIENT_ID || !CLIENT_SECRET) return [500, { error: 'Discord nao configurado no servidor' }];
    if (typeof body.code !== 'string' || body.code.length > 200) return [400, { error: 'codigo invalido' }];
    let access_token, user;
    try {
      ({ access_token, user } = await discordUser(body.code));
    } catch (e) {
      console.error('POST /api/token:', e.message);
      const d = e.discord;
      if (!d) return [502, { error: 'O servidor não conseguiu falar com o Discord.' }];
      const hint = /invalid_client/.test(d.detail)
        ? 'Client ID ou Client Secret incorretos no .env do servidor.'
        : /redirect_uri/.test(d.detail)
          ? 'Falta cadastrar um Redirect em OAuth2 no portal do Discord.'
          : 'Confira a configuração OAuth2 do app.';
      return [502, { error: `Discord recusou o login (${d.status}). ${hint}` }];
    }
    if (!isAllowed(user)) return [403, { error: 'Você não está na lista de usuários permitidos.' }];
    const authed = isTrusted(user.id);
    return [200, { access_token, session: newSession(user, authed), user, authed }];
  },

  'POST /api/guest': async (body) => {
    if (!ALLOW_BROWSER) return [403, { error: 'Acesso fora do Discord desativado.' }];
    const name = String(body.name || '').trim().slice(0, 32);
    if (!name) return [400, { error: 'Informe um nome.' }];
    const user = { id: `guest:${rand(8)}`, name, avatar: null, guest: true };
    if (!isAllowed(user)) return [403, { error: 'Somente usuários da lista podem entrar.' }];
    return [200, { session: newSession(user), user, authed: false }];
  },

  'POST /api/login': async (body, req) => {
    const s = getSession(body.session);
    if (!s) return [401, { error: 'Sessão expirada. Reabra a atividade.' }];
    if (!isAllowed(s.user)) return [403, { error: 'Você não está na lista de usuários permitidos.' }];
    const keys = [['user', s.user.guest ? `ip-${clientIp(req)}` : s.user.id], ['ip', clientIp(req)], ['global', '*']];
    if (blocked(keys)) return [429, { error: 'Muitas tentativas. Aguarde alguns minutos.' }];
    if (!passwordOk(body.password ?? '')) {
      registerFail(keys);
      return [401, { error: 'Senha incorreta.' }];
    }
    s.authed = true;
    if (!s.user.guest && REMEMBER_DAYS > 0) {
      trusted[s.user.id] = now() + REMEMBER_DAYS * 86400e3;
      saveTrusted();
    }
    return [200, { ok: true }];
  },

  'POST /api/ticket': async (body) => {
    const s = getSession(body.session);
    if (!s || !s.authed) return [401, { error: 'Não autorizado.' }];
    const ticket = rand(24);
    tickets.set(ticket, { user: s.user, exp: now() + TICKET_TTL });
    return [200, { url: `${PUBLIC_URL}/transmitir?t=${ticket}` }];
  },

  'POST /api/redeem': async (body) => {
    const t = typeof body.ticket === 'string' ? tickets.get(body.ticket) : null;
    if (t) tickets.delete(body.ticket); // uso unico
    if (!t || t.exp < now()) return [401, { error: 'Link expirado. Clique em Transmitir de novo na atividade.' }];
    return [200, { session: newSession(t.user, true), user: t.user }];
  },
};

async function serveStatic(req, res, pathname) {
  if (pathname === '/favicon.ico') return res.writeHead(204).end();
  let rel = pathname;
  if (rel === '/') rel = '/index.html';
  else if (rel === '/transmitir') rel = '/transmitir.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'proibido' });
  try {
    let data = await readFile(file);
    const isHtml = path.extname(file) === '.html';
    if (isHtml) {
      data = Buffer.from(data.toString('utf8').replace(/(src|href)="((?:dist\/)?[\w.-]+\.(?:js|css))"/g, `$1="$2?v=${BUILD}"`));
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': isHtml ? 'no-store' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    send(res, 404, { error: 'nao encontrado' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // o proxy do Discord pode manter o prefixo /.proxy em instalacoes antigas
  const pathname = url.pathname.replace(/^\/\.proxy(?=\/)/, '');
  const handler = api[`${req.method} ${pathname}`];
  try {
    if (handler) {
      const body = req.method === 'POST' ? await readJson(req) : {};
      const [status, out] = await handler(body, req);
      return send(res, status, out);
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
    send(res, 405, { error: 'metodo nao permitido' });
  } catch (e) {
    console.error(`${req.method} ${pathname}:`, e.message);
    if (!res.headersSent) send(res, 500, { error: 'Erro interno.' });
  }
});

// ---------- relay WebSocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });
const streams = new Map(); // id -> { id, user, video, audio, ws, lastKeyReq }
const viewers = new Set(); // { ws, needKey:Set, focus:number|null, hidden:Set }
let nextStreamId = 1;

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url, 'http://x').pathname.replace(/^\/\.proxy(?=\/)/, '');
  if (pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

const sendJson = (ws, obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
const broadcast = (obj) => viewers.forEach((v) => sendJson(v.ws, obj));
const publicStream = (s) => ({ id: s.id, user: { id: s.user.id, name: s.user.name, avatar: s.user.avatar }, video: s.video, audio: s.audio });
const notifyViewerCount = () => streams.forEach((s) => sendJson(s.ws, { t: 'viewers', n: viewers.size }));

function requestKey(stream) {
  const t = now();
  if (t - stream.lastKeyReq < 700) return;
  stream.lastKeyReq = t;
  sendJson(stream.ws, { t: 'keyframe' });
}

function cleanMeta(v, a) {
  const num = (x, lo, hi) => (Number.isFinite(+x) ? Math.min(hi, Math.max(lo, Math.round(+x))) : lo);
  const video = {
    codec: String(v?.codec || '').slice(0, 40),
    width: num(v?.width, 0, 8192),
    height: num(v?.height, 0, 8192),
    fps: num(v?.fps, 1, 240),
    bitrate: num(v?.bitrate, 0, 100e6),
  };
  const audio = a ? { codec: String(a.codec || '').slice(0, 40), sampleRate: num(a.sampleRate, 8000, 192000), channels: num(a.channels, 1, 8) } : null;
  return { video, audio };
}

function relay(stream, data) {
  if (data.length < HEADER) return;
  const type = data[0];
  if (type !== T_VIDEO && type !== T_AUDIO) return;
  const key = (data[1] & F_KEY) !== 0;
  data.writeUInt16LE(stream.id, 2);
  for (const v of viewers) {
    const ws = v.ws;
    if (ws.readyState !== 1) continue;
    if (v.hidden.has(stream.id)) continue; // transmissao ocultada por este espectador: nem video nem audio
    const buffered = ws.bufferedAmount;
    if (type === T_AUDIO) {
      if (buffered < HIGH_WATER) ws.send(data, { binary: true });
      continue;
    }
    if (v.focus !== null && v.focus !== stream.id) continue; // em tela cheia so recebe o video focado
    if (buffered > HIGH_WATER) {
      v.needKey.add(stream.id);
      continue;
    }
    if (v.needKey.has(stream.id)) {
      if (!key || buffered > LOW_WATER) continue;
      v.needKey.delete(stream.id);
    }
    ws.send(data, { binary: true });
  }
}

function startPublisher(ws, session, msg) {
  if (streams.size >= MAX_STREAMS) {
    sendJson(ws, { t: 'error', error: 'Limite de transmissões simultâneas atingido.' });
    return ws.close();
  }
  // um usuario = uma transmissao: derruba a anterior
  for (const s of streams.values()) if (s.user.id === session.user.id) s.ws.close(4000, 'substituida');
  const id = nextStreamId++;
  if (nextStreamId > 65000) nextStreamId = 1;
  const stream = { id, user: session.user, ...cleanMeta(msg.video, msg.audio), ws, lastKeyReq: 0 };
  streams.set(id, stream);
  viewers.forEach((v) => v.needKey.add(id));
  sendJson(ws, { t: 'published', id, viewers: viewers.size });
  broadcast({ t: 'stream-add', stream: publicStream(stream) });
  console.log(`[stream ${id}] ${stream.user.name} iniciou ${stream.video.width}x${stream.video.height}@${stream.video.fps} ${stream.video.codec}`);

  ws.on('message', (data, isBinary) => {
    if (isBinary) return relay(stream, data);
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.t === 'config') {
      Object.assign(stream, cleanMeta(m.video, m.audio));
      viewers.forEach((v) => v.needKey.add(id));
      broadcast({ t: 'stream-update', stream: publicStream(stream) });
    }
  });
  ws.on('close', () => {
    if (streams.get(id) !== stream) return;
    streams.delete(id);
    viewers.forEach((v) => {
      v.needKey.delete(id);
      v.hidden.delete(id);
      if (v.focus === id) v.focus = null;
    });
    broadcast({ t: 'stream-remove', id });
    console.log(`[stream ${id}] encerrada`);
  });
}

function startViewer(ws, session) {
  if (viewers.size >= MAX_VIEWERS) {
    sendJson(ws, { t: 'error', error: 'Sala cheia.' });
    return ws.close();
  }
  const viewer = { ws, needKey: new Set(streams.keys()), focus: null, hidden: new Set() };
  viewers.add(viewer);
  sendJson(ws, { t: 'state', you: session.user.id, streams: [...streams.values()].map(publicStream) });
  streams.forEach(requestKey);
  notifyViewerCount();

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.t === 'key' && streams.has(m.id)) {
      viewer.needKey.add(m.id);
      requestKey(streams.get(m.id));
    } else if (m.t === 'hide') {
      const next = new Set((Array.isArray(m.ids) ? m.ids : []).filter((id) => streams.has(id)));
      for (const id of viewer.hidden) {
        if (!next.has(id) && streams.has(id)) {
          viewer.needKey.add(id); // voltou a exibir: recomeca por um keyframe
          requestKey(streams.get(id));
        }
      }
      viewer.hidden = next;
    } else if (m.t === 'focus') {
      const f = streams.has(m.id) ? m.id : null;
      if (f === viewer.focus) return;
      viewer.focus = f;
      for (const s of streams.values()) {
        if (f === null || s.id === f) {
          viewer.needKey.add(s.id);
          requestKey(s);
        }
      }
    }
  });
  ws.on('close', () => {
    viewers.delete(viewer);
    notifyViewerCount();
  });
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', () => {});
  const timer = setTimeout(() => ws.close(4001, 'sem identificacao'), 10e3);
  ws.once('message', (data, isBinary) => {
    clearTimeout(timer);
    let m = null;
    if (!isBinary) {
      try {
        m = JSON.parse(data.toString());
      } catch {}
    }
    const session = m && getSession(m.session);
    if (!session || !session.authed) {
      sendJson(ws, { t: 'error', error: 'Não autorizado.' });
      return ws.close(4003, 'nao autorizado');
    }
    if (m.t === 'publish') startPublisher(ws, session, m);
    else if (m.t === 'watch') startViewer(ws, session);
    else ws.close(4002, 'tipo desconhecido');
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25e3).unref();

await loadTrusted();
server.listen(PORT, () => {
  console.log(`Golive ouvindo na porta ${PORT} (${PUBLIC_URL})`);
  if (!CLIENT_ID || !CLIENT_SECRET) console.warn('AVISO: DISCORD_CLIENT_ID/SECRET ausentes - login pelo Discord nao vai funcionar.');
  if (ALLOW_BROWSER) console.warn('AVISO: ALLOW_BROWSER=true - convidados entram pelo navegador so com a senha.');
});
