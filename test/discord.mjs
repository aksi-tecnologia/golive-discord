// Teste do modo Discord com um Discord de mentira: API REST local e uma pagina-mae que responde ao SDK.
// Cobre salas por canal, confirmacao da instancia, parar transmissao, troca de anfitriao e painel admin.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = require(path.join(process.env.PLAYWRIGHT_PATH || '/usr/lib/node_modules', 'playwright')));
}
const PORT = 3913;
const BASE = `http://localhost:${PORT}`;
const PASS = 'senha-de-teste-123';
const APP = '100000000000000001';
const GUILD = '200000000000000001';
const CH_A = '300000000000000001';
const CH_B = '300000000000000002';
const U = { dono: '400000000000000001', ana: '400000000000000002', bia: '400000000000000003', caio: '400000000000000004' };
const nameOf = (id) => Object.keys(U).find((k) => U[k] === id);
const instances = { 'i-sala-a': { ch: CH_A, users: [U.dono, U.ana, U.bia] }, 'i-sala-b': { ch: CH_B, users: [U.caio] } };
let membersStatus = 200;
const step = (m) => console.log(`ok - ${m}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const discord = http.createServer((req, res) => {
  const out = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const auth = req.headers.authorization || '';
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/oauth2/token') return out(200, { access_token: new URLSearchParams(raw).get('code') });
    if (url.pathname === '/users/@me') {
      const id = auth.replace('Bearer ', '');
      return out(200, { id, username: nameOf(id), global_name: nameOf(id) });
    }
    if (auth !== 'Bot token-do-bot') return out(401, {});
    if (url.pathname === '/v10/applications/@me') return out(200, { id: APP, owner: { id: U.dono } });
    const inst = url.pathname.match(/^\/v10\/applications\/(\d+)\/activity-instances\/(.+)$/);
    if (inst) {
      const i = instances[inst[2]];
      return i ? out(200, { location: { kind: 'gc', channel_id: i.ch, guild_id: GUILD }, users: i.users }) : out(404, {});
    }
    if (url.pathname === `/v10/guilds/${GUILD}/members`) {
      if (membersStatus !== 200) return out(membersStatus, {});
      const users = Object.entries(U).map(([n, id]) => ({ user: { id, username: n, global_name: n }, nick: n === 'bia' ? 'Bía' : null }));
      return out(200, [...users, { user: { id: '500000000000000001', username: 'robo', bot: true } }]);
    }
    out(404, {});
  });
}).listen(3914);

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'golive-'));
const boot = async () => {
  const p = spawn('node', ['server/index.js'], {
    env: {
      ...process.env, PORT, DATA_DIR, ACCESS_PASSWORD: PASS, DISCORD_API: 'http://localhost:3914', PUBLIC_URL: BASE, DOMAIN: '',
      DISCORD_CLIENT_ID: APP, DISCORD_CLIENT_SECRET: 's', DISCORD_BOT_TOKEN: 'token-do-bot', ALLOWED_USER_IDS: '', ADMIN_USER_IDS: '', ALLOW_BROWSER: 'false',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await wait(900);
  return p;
};
const api = async (p, body) => {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
const token = (id, instanceId, channelId) => api('/api/token', { code: id, instanceId, channelId, guildId: GUILD });

// pagina-mae no papel do cliente do Discord
const parent = (id, inst, ch) => `<!doctype html><body style="margin:0"><script>
window.links = [];
addEventListener('message', (e) => {
  if (!Array.isArray(e.data)) return;
  const [op, p] = e.data;
  const reply = (d) => e.source.postMessage([1, d], '*');
  if (op === 0) return reply({ cmd: 'DISPATCH', evt: 'READY', nonce: null, data: { v: 1, config: { api_endpoint: 'x', environment: 'x' } } });
  const ok = (data) => reply({ cmd: p.cmd, nonce: p.nonce, evt: null, data });
  if (p.cmd === 'AUTHORIZE') ok({ code: '${id}' });
  else if (p.cmd === 'AUTHENTICATE') ok({ access_token: 'x', user: { id: '${id}', username: 'u', discriminator: '0', public_flags: 0 }, scopes: ['identify'], expires: '2030-01-01', application: { id: '${APP}', name: 'g', description: '' } });
  else if (p.cmd === 'OPEN_EXTERNAL_LINK') { window.links.push(p.args.url); ok({ opened: true }); }
  else ok({});
});
</script><iframe style="border:0;width:100vw;height:100vh" src="/?frame_id=f&instance_id=${inst}&platform=desktop&guild_id=${GUILD}&channel_id=${ch}"></iframe>`;

let server = await boot();
let browser;
try {
  // ---- API ----
  const fake = await token(U.caio, 'i-sala-a', CH_A);
  assert.equal(fake.status, 403, 'quem nao esta no canal nao entra nele');
  const caio = (await token(U.caio, 'i-sala-b', CH_A)).json; // mente o canal: vale o que o Discord diz
  assert.equal(caio.authed, false);
  assert.equal((await api('/api/admin/members', { session: caio.session })).status, 403);
  assert.equal((await api('/api/admin/free', { session: caio.session, userId: U.caio, free: true })).status, 403);
  await api('/api/login', { session: caio.session, password: PASS });
  assert.equal((await api('/api/admin/free', { session: caio.session, userId: U.caio, free: true })).status, 403, 'senha certa nao torna ninguem admin');
  step('canal confirmado pelo Discord e admin protegido');

  // ---- navegador ----
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const open = async (id, inst, ch) => {
    const page = await ctx.newPage();
    if (process.env.DEBUG) page.on('console', (m) => console.log('[c]', m.text()));
    page.on('pageerror', (e) => console.log(`[${nameOf(id)}]`, e.message));
    await page.route('**/__discord', (r) => r.fulfill({ contentType: 'text/html', body: parent(id, inst, ch) }));
    await page.goto(`${BASE}/__discord`);
    const handle = await page.waitForSelector('iframe');
    return { page, f: await handle.contentFrame() };
  };
  const enter = async (a) => {
    await a.f.waitForSelector('#login-form:not([hidden])', { timeout: 8000 }).catch(async () => assert.fail(`login nao abriu: ${await a.f.textContent('#login-msg')}`));
    await a.f.fill('#password', PASS);
    await a.f.click('#login-form button');
    await a.f.waitForSelector('#app:not([hidden])');
    await a.f.waitForFunction(() => window.__viewer?.room().myId);
  };
  const share = async (a) => {
    const before = await a.page.evaluate(() => window.links.length);
    await a.f.click('#btn-share');
    await a.page.waitForFunction((n) => window.links.length > n, before);
    const tx = await ctx.newPage();
    await tx.goto(`${await a.page.evaluate(() => window.links.at(-1))}&fake=1&codec=vp8`);
    await tx.click('#btn-start');
    return tx;
  };
  const count = (a, n) => a.f.waitForFunction((k) => window.__viewer.stats().length === k, n, { timeout: 15000 });

  const ana = await open(U.ana, 'i-sala-a', CH_A);
  await enter(ana); // primeira da sala: anfitria
  const bia = await open(U.bia, 'i-sala-a', CH_A);
  await enter(bia);
  const cai = await open(U.caio, 'i-sala-b', CH_B);
  await cai.f.waitForFunction(() => window.__viewer?.room().myId); // senha lembrada
  assert.equal(await ana.f.isVisible('#btn-admin'), false);
  step('login dentro do iframe, com senha e com senha lembrada');

  const txBia = await share(bia);
  await count(ana, 1);
  await ana.f.waitForFunction(() => window.__viewer.stats()[0].frames > 10);
  const txCaio = await share(cai);
  await count(cai, 1);
  await wait(800);
  await count(ana, 1);
  await count(bia, 1);
  step('cada canal so ve as proprias transmissoes');

  // clipe do ultimo minuto: pedido pela atividade, baixado pela pagina de transmissao
  const probe = async (page, file) => {
    const url = `data:video/mp4;base64,${readFileSync(file).toString('base64')}`;
    return page.evaluate(async (src) => {
      const v = document.createElement('video');
      v.muted = true;
      v.src = src;
      await new Promise((ok, no) => ((v.onloadeddata = ok), (v.onerror = () => no(new Error(v.error?.message)))));
      v.currentTime = v.duration - 0.3;
      await new Promise((ok) => (v.onseeked = ok));
      return { d: v.duration, w: v.videoWidth };
    }, url);
  };
  assert.equal(await ana.f.isVisible('#btn-clip'), false, 'quem nao transmite nao ve o botao');
  let [dl] = await Promise.all([txBia.waitForEvent('download'), bia.f.click('#btn-clip')]);
  assert.match(dl.suggestedFilename(), /^golive-\d{4}-\d\d-\d\d-\d\dh\d\dm\d\d\.webm$/); // vp8 no teste
  await bia.f.waitForFunction(() => document.querySelector('#status').textContent.includes('Clipe de'));
  let info = await probe(ana.page, await dl.path());
  assert.equal(info.w, 1282);
  step(`clipe pedido de dentro da atividade (${info.d.toFixed(1)} s)`);

  // quem nao e anfitriao nao para a dos outros
  const txAna = await share(ana);
  await count(bia, 2);
  await bia.f.click('#btn-streams');
  assert.equal(await bia.f.locator('.ctx.streams .stop').count(), 1, 'bia so pode parar a propria');
  await bia.page.keyboard.press('Escape');
  await ana.f.click('#btn-streams');
  assert.equal(await ana.f.locator('.ctx.streams .stop').count(), 2);
  await ana.f.click('.ctx.streams [aria-label*="bia"]');
  await count(ana, 1);
  await count(bia, 1);
  await txBia.waitForFunction(() => document.querySelector('#msg').textContent.includes('parada pela atividade'));
  await wait(2500);
  await count(ana, 1); // nao voltou sozinha
  await txBia.waitForTimeout(3000);
  await txBia.click('#btn-start');
  await count(ana, 2);
  step('anfitria para a transmissao; a pessoa pode recomecar');

  await ana.page.keyboard.press('Escape');
  await ana.f.click('.tile >> nth=1 >> canvas', { button: 'right' });
  await ana.f.click('.ctx >> text=Parar transmissão para todos');
  await count(bia, 1);
  await txAna.close(); // fechar a aba tira do ar
  await count(bia, 0);
  step('parar pelo botao direito; fechar a aba encerra');

  // ---- painel admin ----
  let dono = await open(U.dono, 'i-sala-a', CH_A);
  await dono.f.waitForSelector('#app:not([hidden])'); // dono do app entra sem senha
  await dono.f.click('#btn-admin');
  await dono.f.waitForSelector('.admin-row');
  assert.equal(await dono.f.locator('.admin-row').count(), 4, 'bots ficam de fora');
  await dono.f.fill('dialog input[type=text]', 'bia');
  assert.equal(await dono.f.locator('.admin-row').count(), 1, 'busca ignora acento');
  await dono.f.check('.admin-row input');
  await dono.f.waitForFunction(() => document.querySelector('dialog .msg').textContent.includes('sem senha'));
  if (process.env.SHOT) {
    await dono.f.fill('dialog input[type=text]', '');
    await dono.page.screenshot({ path: process.env.SHOT });
  }
  await api('/api/admin/free', { session: caio.session, userId: U.caio, free: true });
  step('painel admin lista, busca e libera');

  // persiste depois de reiniciar
  server.kill();
  await wait(300);
  server = await boot();
  assert.equal((await token(U.bia, 'i-sala-a', CH_A)).json.authed, true);
  const d2 = (await token(U.dono, 'i-sala-a', CH_A)).json;
  await api('/api/admin/free', { session: d2.session, userId: U.bia, free: false });
  assert.equal((await token(U.bia, 'i-sala-a', CH_A)).json.authed, false, 'revogar volta a pedir a senha');
  membersStatus = 403;
  const r = (await api('/api/admin/members', { session: d2.session })).json;
  assert.equal(r.problem.code, 'acesso');
  step('liberacao persiste, revogacao vale e falta de permissao e explicada');
  await txCaio.close();

  // ---- anfitriao sai e o posto passa adiante ----
  membersStatus = 200;
  const s1 = (await token(U.ana, 'i-sala-a', CH_A)).json.session;
  const s2 = (await token(U.dono, 'i-sala-a', CH_A)).json.session;
  for (const p of ctx.pages()) await p.close();
  await wait(500);
  const watch = (session) => new Promise((ok) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    const log = [];
    ws.onopen = () => ws.send(JSON.stringify({ t: 'watch', session }));
    ws.onmessage = (e) => (log.push(JSON.parse(e.data)), log.length === 1 && ok({ ws, log }));
  });
  const a1 = await watch(s1);
  const a2 = await watch(s2);
  assert.equal(a2.log[0].host, U.ana);
  a1.ws.close();
  await wait(31500);
  assert.equal(a2.log.findLast((m) => m.t === 'host')?.id, U.dono);
  step('sem o anfitriao, o posto passa para o proximo');
  console.log('\nTESTES DO MODO DISCORD PASSARAM');
} finally {
  await browser?.close();
  server.kill();
  discord.close();
}
