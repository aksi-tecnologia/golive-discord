// Golive Discord - servidor: autenticacao (Discord OAuth + senha) e relay de midia por WebSocket.
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { WebSocketServer } from 'ws';

const env = process.env;
const PORT = Number(env.PORT || 3000);
const CLIENT_ID = env.DISCORD_CLIENT_ID || '';
const CLIENT_SECRET = env.DISCORD_CLIENT_SECRET || '';
const PASSWORD = env.ACCESS_PASSWORD || '';
const PUBLIC_URL = (env.PUBLIC_URL || (env.DOMAIN ? `https://${env.DOMAIN}` : `http://localhost:${PORT}`)).replace(/\/$/, '');
const ALLOW_BROWSER = env.ALLOW_BROWSER === 'true';
const ALLOWED_IDS = new Set((env.ALLOWED_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const BOT_TOKEN = env.DISCORD_BOT_TOKEN || ''; // opcional: confirma o canal de cada pessoa e lista os membros no painel admin
const ADMIN_IDS = new Set((env.ADMIN_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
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
const HOST_GRACE = 30e3; // o anfitriao pode reconectar nesse prazo sem perder o posto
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
const sessions = new Map(); // sid -> { user, room, guildId, authed, exp }
const tickets = new Map(); // ticket -> { user, room, guildId, exp }
let trusted = {}; // userId -> expiracao (ms)
let free = {}; // userId -> { name }: entram sem senha (definido no painel admin)
const trustedFile = path.join(DATA_DIR, 'trusted.json');
const freeFile = path.join(DATA_DIR, 'access.json');

async function loadJson(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    console.warn(`${file} ilegivel, ignorado:`, e.message);
    return {};
  }
}
let saving = Promise.resolve();
function saveJson(file, data) {
  const text = JSON.stringify(data);
  const job = saving.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(`${file}.tmp`, text);
    await rename(`${file}.tmp`, file); // troca atomica: uma queda no meio nao corrompe o arquivo
  });
  saving = job.catch((e) => console.warn(`Nao foi possivel salvar ${file}:`, e.message));
  return job;
}
const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const isTrusted = (id) => REMEMBER_DAYS > 0 && has(trusted, id) && trusted[id] > now();
const isAdmin = (user) => !user.guest && (ADMIN_IDS.has(user.id) || user.id === ownerId);
const isFree = (user) => !user.guest && (isAdmin(user) || has(free, user.id));
const isAllowed = (user) => ALLOWED_IDS.size === 0 || (!user.guest && (ALLOWED_IDS.has(user.id) || isFree(user)));

function newSession({ user, room, guildId = null }, authed = false) {
  const sid = rand();
  sessions.set(sid, { user, room, guildId, authed, exp: now() + SESSION_TTL });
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

// ---------- Discord com o token do bot ----------
const SNOWFLAKE = /^\d{15,22}$/;
let ownerId = null; // dono do app no portal: sempre admin

async function botApi(pathname) {
  const r = await fetch(`${DISCORD_API}/v10${pathname}`, { headers: { authorization: `Bot ${BOT_TOKEN}` } });
  if (r.ok) return r.json();
  const err = new Error(`Discord respondeu ${r.status} em ${pathname}`);
  err.status = r.status;
  throw err;
}

async function loadOwner() {
  if (!BOT_TOKEN || ownerId) return;
  try {
    const app = await botApi('/applications/@me');
    if (app.id && CLIENT_ID && String(app.id) !== CLIENT_ID) console.warn('AVISO: DISCORD_BOT_TOKEN e de outro app, diferente do DISCORD_CLIENT_ID.');
    ownerId = String(app.team?.owner_user_id || app.owner?.id || '') || null;
  } catch (e) {
    console.warn('AVISO: nao foi possivel usar o DISCORD_BOT_TOKEN:', e.message);
  }
}

// Sala = canal do Discord. Com o bot, quem diz o canal e o Discord; sem ele, vale o que o cliente informa.
async function resolveRoom(user, body) {
  const pick = (v) => (typeof v === 'string' && SNOWFLAKE.test(v) ? v : null);
  const instance = typeof body.instanceId === 'string' && /^[\w-]{1,100}$/.test(body.instanceId) ? body.instanceId : null;
  const claimed = pick(body.channelId) ? { room: `c:${body.channelId}`, guildId: pick(body.guildId) } : instance ? { room: `i:${instance}`, guildId: null } : null;
  if (!BOT_TOKEN) return claimed;
  if (!instance) return null;
  for (let i = 0; i < 5; i++) {
    if (i) await new Promise((r) => setTimeout(r, 700)); // a lista do Discord pode demorar a incluir quem acabou de abrir
    try {
      const inst = await botApi(`/applications/${CLIENT_ID}/activity-instances/${instance}`);
      if (inst.users?.map(String).includes(user.id)) {
        const loc = inst.location || {};
        return { room: `c:${loc.channel_id || loc.id}`, guildId: pick(loc.guild_id) };
      }
    } catch (e) {
      if (e.status === 404) continue;
      console.warn('Canal nao confirmado pelo Discord, usando o informado pelo cliente:', e.message);
      return claimed;
    }
  }
  console.warn(`Discord nao confirmou ${user.name} (${user.id}) na instancia ${instance}`);
  return null;
}

const memberCache = new Map(); // guildId -> { at, list }
async function guildMembers(guildId) {
  const c = memberCache.get(guildId);
  if (c && now() - c.at < 30e3) return c.list;
  const list = [];
  let after = '0';
  for (let page = 0; page < 10; page++) {
    const part = await botApi(`/guilds/${guildId}/members?limit=1000&after=${after}`);
    for (const m of part) {
      if (!m.user || m.user.bot) continue;
      const u = m.user;
      list.push({
        id: String(u.id),
        name: m.nick || u.global_name || u.username,
        username: u.username,
        avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64` : null,
      });
    }
    if (part.length < 1000) break;
    after = part[part.length - 1].user.id;
  }
  list.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  memberCache.set(guildId, { at: now(), list });
  return list;
}

function adminSession(body) {
  const s = getSession(body.session);
  return s && s.authed && isAdmin(s.user) ? s : null;
}
const NOT_ADMIN = [403, { error: 'Só administradores podem fazer isso.' }];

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
    await loadOwner();
    if (!isAllowed(user)) return [403, { error: 'Você não está na lista de usuários permitidos.' }];
    const where = await resolveRoom(user, body);
    if (!where) return [403, { error: 'O Discord não confirmou o canal em que você está. Feche a atividade e abra de novo.' }];
    const authed = isTrusted(user.id) || isFree(user);
    return [200, { access_token, session: newSession({ user, ...where }, authed), user, authed, admin: isAdmin(user) }];
  },

  'POST /api/guest': async (body) => {
    if (!ALLOW_BROWSER) return [403, { error: 'Acesso fora do Discord desativado.' }];
    const name = String(body.name || '').trim().slice(0, 32);
    if (!name) return [400, { error: 'Informe um nome.' }];
    const user = { id: `guest:${rand(8)}`, name, avatar: null, guest: true };
    if (!isAllowed(user)) return [403, { error: 'Somente usuários da lista podem entrar.' }];
    const room = `web:${String(body.room || 'principal').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'principal'}`;
    return [200, { session: newSession({ user, room }), user, authed: false }];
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
      saveJson(trustedFile, trusted).catch(() => {});
    }
    return [200, { ok: true }];
  },

  'POST /api/ticket': async (body) => {
    const s = getSession(body.session);
    if (!s || !s.authed) return [401, { error: 'Não autorizado.' }];
    const ticket = rand(24);
    tickets.set(ticket, { user: s.user, room: s.room, guildId: s.guildId, exp: now() + TICKET_TTL });
    return [200, { url: `${PUBLIC_URL}/transmitir?t=${ticket}` }];
  },

  'POST /api/redeem': async (body) => {
    const t = typeof body.ticket === 'string' ? tickets.get(body.ticket) : null;
    if (t) tickets.delete(body.ticket); // uso unico
    if (!t || t.exp < now()) return [401, { error: 'Link expirado. Clique em Transmitir de novo na atividade.' }];
    return [200, { session: newSession(t, true), user: t.user }];
  },

  'POST /api/admin/members': async (body) => {
    const s = adminSession(body);
    if (!s) return NOT_ADMIN;
    const invite = `https://discord.com/oauth2/authorize?client_id=${CLIENT_ID}&scope=bot&permissions=0`;
    let members = [];
    let problem = null;
    if (!BOT_TOKEN) problem = { code: 'sem-bot', text: 'Para listar os membros, falta configurar o DISCORD_BOT_TOKEN no .env do servidor.' };
    else if (!s.guildId) problem = { code: 'sem-servidor', text: 'Abra a atividade em um canal de um servidor para listar os membros dele.' };
    else {
      try {
        members = await guildMembers(s.guildId);
      } catch (e) {
        console.warn('Painel admin:', e.message);
        problem =
          e.status === 401
            ? { code: 'token', text: 'O Discord recusou o DISCORD_BOT_TOKEN. Gere outro na aba Bot do portal.' }
            : e.status === 403 || e.status === 404
              ? { code: 'acesso', text: 'O bot não consegue ler os membros. Ligue "Server Members Intent" na aba Bot do portal e adicione o bot a este servidor.', invite }
              : { code: 'falha', text: 'O Discord não respondeu. Tente de novo em instantes.' };
      }
    }
    const here = new Set(members.map((m) => m.id));
    const list = members.map((m) => ({ ...m, free: has(free, m.id), admin: isAdmin(m) }));
    for (const [id, f] of Object.entries(free)) if (!here.has(id)) list.push({ id, name: f.name || id, avatar: null, free: true, admin: false, outside: true });
    return [200, { members: list, problem }];
  },

  'POST /api/admin/free': async (body) => {
    if (!adminSession(body)) return NOT_ADMIN;
    const id = body.userId;
    if (typeof id !== 'string' || !SNOWFLAKE.test(id)) return [400, { error: 'Usuário inválido.' }];
    const before = free;
    free = { ...free };
    if (body.free === true) free[id] = { name: String(body.name || '').slice(0, 64) };
    else delete free[id];
    try {
      await saveJson(freeFile, free);
    } catch {
      free = before;
      return [500, { error: 'Não foi possível salvar no servidor.' }];
    }
    if (body.free !== true && has(trusted, id)) {
      delete trusted[id]; // volta a pedir a senha na proxima entrada, mesmo que estivesse lembrada
      saveJson(trustedFile, trusted).catch(() => {});
    }
    return [200, { ok: true }];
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
const streams = new Map(); // id -> { id, room, user, session, video, audio, ws, lastKeyReq }
const viewers = new Set(); // { ws, room, user, needKey:Set, focus:number|null, hidden:Set }
const rooms = new Map(); // room -> { host: user }: anfitriao = quem abriu a atividade primeiro naquele canal
let nextStreamId = 1;

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url, 'http://x').pathname.replace(/^\/\.proxy(?=\/)/, '');
  if (pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

const sendJson = (ws, obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
const viewersIn = (room) => [...viewers].filter((v) => v.room === room);
const streamsIn = (room) => [...streams.values()].filter((s) => s.room === room);
const broadcast = (room, obj) => viewersIn(room).forEach((v) => sendJson(v.ws, obj));
const publicStream = (s) => ({ id: s.id, user: { id: s.user.id, name: s.user.name, avatar: s.user.avatar }, video: s.video, audio: s.audio });
const notifyViewerCount = (room) => {
  const n = viewersIn(room).length;
  streamsIn(room).forEach((s) => sendJson(s.ws, { t: 'viewers', n }));
};

// Se o anfitriao nao voltar, o posto passa para quem esta na sala ha mais tempo.
function checkHost(room) {
  const r = rooms.get(room);
  const present = viewersIn(room);
  if (!r || present.some((v) => v.user.id === r.host.id)) return;
  if (!present.length) return rooms.delete(room);
  r.host = present[0].user;
  broadcast(room, { t: 'host', id: r.host.id });
}

// Tira a transmissao do ar na hora, sem depender de o navegador de quem transmite responder.
function endStream(stream, code, reason) {
  if (streams.get(stream.id) !== stream) return;
  streams.delete(stream.id);
  for (const v of viewers) {
    v.needKey.delete(stream.id);
    v.hidden.delete(stream.id);
    if (v.focus === stream.id) v.focus = null;
  }
  broadcast(stream.room, { t: 'stream-remove', id: stream.id });
  if (code) {
    stream.ws.close(code, reason);
    setTimeout(() => stream.ws.terminate(), 2000).unref();
  }
  console.log(`[stream ${stream.id}] encerrada${reason ? ` (${reason})` : ''}`);
}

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
  if (streams.get(stream.id) !== stream) return; // ja encerrada
  if (data.length < HEADER) return;
  const type = data[0];
  if (type !== T_VIDEO && type !== T_AUDIO) return;
  const key = (data[1] & F_KEY) !== 0;
  data.writeUInt16LE(stream.id, 2);
  for (const v of viewers) {
    if (v.room !== stream.room) continue;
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
  if (session.stoppedUntil > now()) return ws.close(4005, 'encerrada'); // acabou de ser parada: nao deixa reconectar sozinha
  if (streams.size >= MAX_STREAMS) {
    sendJson(ws, { t: 'error', error: 'Limite de transmissões simultâneas atingido.' });
    return ws.close();
  }
  // um usuario = uma transmissao: derruba a anterior
  for (const s of [...streams.values()]) if (s.user.id === session.user.id) endStream(s, 4000, 'substituida');
  const { room } = session;
  const id = nextStreamId++;
  if (nextStreamId > 65000) nextStreamId = 1;
  const stream = { id, room, user: session.user, session, ...cleanMeta(msg.video, msg.audio), ws, lastKeyReq: 0 };
  streams.set(id, stream);
  viewersIn(room).forEach((v) => v.needKey.add(id));
  sendJson(ws, { t: 'published', id, viewers: viewersIn(room).length });
  broadcast(room, { t: 'stream-add', stream: publicStream(stream) });
  console.log(`[stream ${id}] ${stream.user.name} iniciou ${stream.video.width}x${stream.video.height}@${stream.video.fps} ${stream.video.codec}`);

  ws.on('message', (data, isBinary) => {
    if (isBinary) return relay(stream, data);
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m?.t === 'clip-result') {
      const text = String(m.text || '').slice(0, 200);
      viewersIn(room).forEach((v) => v.user.id === stream.user.id && sendJson(v.ws, { t: 'clip-result', ok: !!m.ok, text }));
    } else if (m?.t === 'config' && streams.get(id) === stream) {
      Object.assign(stream, cleanMeta(m.video, m.audio));
      viewersIn(room).forEach((v) => v.needKey.add(id));
      broadcast(room, { t: 'stream-update', stream: publicStream(stream) });
    }
  });
  ws.on('close', () => endStream(stream));
}

function startViewer(ws, session) {
  if (viewers.size >= MAX_VIEWERS) {
    sendJson(ws, { t: 'error', error: 'Sala cheia.' });
    return ws.close();
  }
  const { user, room } = session;
  const current = streamsIn(room);
  const viewer = { ws, room, user, needKey: new Set(current.map((s) => s.id)), focus: null, hidden: new Set() };
  viewers.add(viewer);
  if (!rooms.has(room)) rooms.set(room, { host: user });
  const mine = (id) => (streams.get(id)?.room === room ? streams.get(id) : null); // so enxerga a propria sala
  sendJson(ws, { t: 'state', you: user.id, host: rooms.get(room).host.id, admin: isAdmin(user), streams: current.map(publicStream) });
  current.forEach(requestKey);
  notifyViewerCount(room);

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!m) return;
    if (m.t === 'key' && mine(m.id)) {
      viewer.needKey.add(m.id);
      requestKey(mine(m.id));
    } else if (m.t === 'stop' && mine(m.id)) {
      const target = mine(m.id);
      if (target.user.id !== user.id && rooms.get(room)?.host.id !== user.id && !isAdmin(user)) return;
      target.session.stoppedUntil = now() + 5000;
      endStream(target, 4005, 'encerrada');
      console.log(`[stream ${target.id}] parada por ${user.name}`);
    } else if (m.t === 'clip' && mine(m.id)?.user.id === user.id) {
      sendJson(mine(m.id).ws, { t: 'clip' }); // so a propria pessoa pode mandar o navegador dela salvar
    } else if (m.t === 'hide') {
      const next = new Set((Array.isArray(m.ids) ? m.ids : []).filter(mine));
      for (const id of viewer.hidden) {
        if (!next.has(id) && mine(id)) {
          viewer.needKey.add(id); // voltou a exibir: recomeca por um keyframe
          requestKey(mine(id));
        }
      }
      viewer.hidden = next;
    } else if (m.t === 'focus') {
      const f = mine(m.id) ? m.id : null;
      if (f === viewer.focus) return;
      viewer.focus = f;
      for (const s of streamsIn(room)) {
        if (f === null || s.id === f) {
          viewer.needKey.add(s.id);
          requestKey(s);
        }
      }
    }
  });
  ws.on('close', () => {
    viewers.delete(viewer);
    notifyViewerCount(room);
    setTimeout(() => checkHost(room), HOST_GRACE).unref();
  });
}

wss.on('connection', (ws) => {
  ws.missed = 0;
  const alive = () => (ws.missed = 0);
  ws.on('pong', alive);
  ws.on('message', alive);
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
    if (m.t === 'publish') {
      ws.publisher = true;
      startPublisher(ws, session, m);
    }
    else if (m.t === 'watch') startViewer(ws, session);
    else ws.close(4002, 'tipo desconhecido');
  });
});

// Conexao morta (navegador fechado a forca, PC suspenso, rede caida): derruba quem transmite em ate 30 s.
// Espectador tem mais folga, porque em rede lenta a resposta espera na fila atras do video.
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.missed >= (ws.publisher ? 2 : 6)) {
      ws.terminate();
      continue;
    }
    ws.missed++;
    ws.ping();
    if (!ws.publisher) sendJson(ws, { t: 'ping' }); // deixa o espectador perceber quando a conexao dele morreu
  }
}, 10e3).unref();

trusted = await loadJson(trustedFile);
free = await loadJson(freeFile);
await loadOwner();
server.listen(PORT, () => {
  console.log(`Golive ouvindo na porta ${PORT} (${PUBLIC_URL})`);
  if (!CLIENT_ID || !CLIENT_SECRET) console.warn('AVISO: DISCORD_CLIENT_ID/SECRET ausentes - login pelo Discord nao vai funcionar.');
  if (!BOT_TOKEN) console.warn('AVISO: sem DISCORD_BOT_TOKEN - o painel admin nao lista membros e o canal nao e confirmado pelo Discord.');
  else if (!ownerId && !ADMIN_IDS.size) console.warn('AVISO: nenhum administrador definido. Preencha ADMIN_USER_IDS.');
  if (ALLOW_BROWSER) console.warn('AVISO: ALLOW_BROWSER=true - convidados entram pelo navegador so com a senha.');
});
