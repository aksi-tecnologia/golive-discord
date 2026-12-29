// Teste ponta a ponta: servidor real + Chrome headless (visualizador e transmissor com padrao de teste).
// Uso: node test/e2e.mjs   (requer playwright e Google Chrome instalados)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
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

const PORT = 3911;
const BASE = `http://localhost:${PORT}`;
const PASS = 'senha-de-teste-123';
const api = async (p, body) => {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
const step = (m) => console.log(`ok - ${m}`);

const server = spawn('node', ['server/index.js'], {
  env: { ...process.env, PORT, ACCESS_PASSWORD: PASS, ALLOW_BROWSER: 'true', DATA_DIR: mkdtempSync(path.join(tmpdir(), 'golive-')) },
  stdio: ['ignore', 'inherit', 'inherit'],
});
await new Promise((r) => setTimeout(r, 800));
let browser;
try {
  // ---- API ----
  const g = (await api('/api/guest', { name: 'api' })).json;
  assert.equal((await api('/api/ticket', { session: g.session })).status, 401, 'ticket sem senha deve falhar');
  assert.equal((await api('/api/login', { session: g.session, password: 'errada' })).status, 401);
  assert.equal((await api('/api/login', { session: g.session, password: PASS })).status, 200);
  const { url } = (await api('/api/ticket', { session: g.session })).json;
  const ticket = new URL(url).searchParams.get('t');
  assert.equal((await api('/api/redeem', { ticket })).status, 200);
  assert.equal((await api('/api/redeem', { ticket })).status, 401, 'ticket e de uso unico');
  step('API: senha, ticket de uso unico');

  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  const closed = new Promise((r) => (ws.onclose = (e) => r(e.code)));
  ws.onopen = () => ws.send(JSON.stringify({ t: 'watch', session: 'invalida' }));
  assert.equal(await closed, 4003);
  step('WebSocket recusa sessao invalida');

  // ---- navegador ----
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const login = async (page) => {
    await page.fill('#name', 'Fulano');
    await page.fill('#password', PASS);
    await page.click('#login-form button');
  };
  const frames = (page) => page.evaluate(() => window.__viewer.stats());
  const waitFrames = (page, n, idx = 0) =>
    page.waitForFunction(([n, idx]) => (window.__viewer?.stats()[idx]?.frames || 0) >= n, [n, idx], { timeout: 20000 });

  const viewer = await ctx.newPage();
  viewer.on('console', (m) => m.type() === 'error' && console.log('[viewer]', m.text()));
  await viewer.goto(BASE);
  await viewer.fill('#name', 'Fulano');
  await viewer.fill('#password', 'errada-errada');
  await viewer.click('#login-form button');
  await viewer.waitForFunction(() => document.querySelector('#login-msg').textContent.includes('incorreta'));
  await viewer.fill('#password', PASS);
  await viewer.click('#login-form button');
  await viewer.waitForSelector('#app:not([hidden])');
  assert.equal(await viewer.isVisible('#empty'), true);
  step('visualizador: senha errada recusada, senha certa entra');

  for (const codec of ['', 'vp8']) {
    const tx = await ctx.newPage();
    tx.on('console', (m) => ['error', 'warning'].includes(m.type()) && console.log('[tx]', m.text()));
    await tx.goto(`${BASE}/transmitir?fake=1${codec ? `&codec=${codec}` : ''}`);
    await login(tx);
    await tx.waitForSelector('#panel:not([hidden])');
    await tx.click('#btn-start');
    await viewer.waitForSelector('.tile');
    await waitFrames(viewer, 30);
    const s = (await frames(viewer))[0];
    assert.deepEqual([s.w, s.h], [1282, 722], 'dimensoes pares');
    const px = await viewer.evaluate(() => {
      const c = document.querySelector('.tile canvas');
      return [...c.getContext('2d').getImageData(10, 10, 1, 1).data];
    });
    assert.ok(px[0] + px[1] + px[2] > 30, `quadro nao deveria ser preto: ${px}`);
    await tx.waitForFunction(() => window.__tx?.video);
    const txs = await tx.evaluate(() => window.__tx);
    await viewer.waitForTimeout(1000);
    const dbg = await viewer.evaluate(() => window.__viewer.debug());
    assert.ok((await frames(viewer))[0].audio, `audio deveria estar tocando: ${JSON.stringify(dbg)}`);
    step(`video ${txs.video.codec} decodificado (${s.w}x${s.h}, audio=${txs.audio?.codec})`);

    if (!codec) {
      await viewer.evaluate(() => { const v = document.querySelector('.tile .vol'); v.value = '30'; v.dispatchEvent(new Event('input')); });
      await viewer.click('.tile .mute');
      assert.equal(await viewer.evaluate(() => document.querySelector('#grid').classList.contains('focused')), false, 'clicar no mudo nao deve abrir tela cheia');
      await viewer.click('.tile .mute');
      await viewer.waitForTimeout(800);
      assert.ok((await frames(viewer))[0].audio, 'audio volta apos reativar');
      // menu do botao direito
      await viewer.click('.tile canvas', { button: 'right' });
      await viewer.waitForSelector('.ctx:not([hidden])');
      await viewer.click('.ctx >> text=Aumentar volume');
      await viewer.click('.ctx >> text=Aumentar volume');
      assert.equal((await frames(viewer))[0].volume, 0.5);
      await viewer.click('.ctx >> text=Silenciar');
      assert.equal((await frames(viewer))[0].muted, true);
      assert.equal(await viewer.textContent('.ctx button'), 'Ativar som');
      await viewer.click('.ctx >> text=Ativar som');
      await viewer.keyboard.press('Escape');
      assert.equal(await viewer.isVisible('.ctx'), false);
      assert.equal(await viewer.evaluate(() => document.querySelector('#grid').classList.contains('focused')), false);
      step('volume, mudo e menu do botao direito');

      // a propria transmissao comeca muda (mesmo usuario via ticket do botao Transmitir)
      await viewer.evaluate(() => { window.open = (u) => { window.__url = u; }; });
      await viewer.click('#btn-share');
      await viewer.waitForFunction(() => window.__url);
      const own = await ctx.newPage();
      await own.goto((await viewer.evaluate(() => window.__url)) + '&fake=1&codec=vp8');
      await own.waitForSelector('#panel:not([hidden])');
      await own.click('#btn-start');
      await viewer.waitForFunction(() => window.__viewer.stats().length === 2);
      await waitFrames(viewer, 10, 1);
      await viewer.waitForTimeout(1200);
      const mine = (await frames(viewer))[1];
      assert.equal(mine.mine, true);
      assert.equal(mine.muted, true, 'propria transmissao deve comecar muda');
      assert.equal(mine.audio, false, 'audio proprio nao deve tocar');
      assert.ok((await viewer.textContent('.tile >> nth=1 >> .name')).includes('(você)'));
      assert.equal((await frames(viewer))[0].muted, false, 'a dos outros segue com som');
      await own.close();
      await viewer.waitForFunction(() => window.__viewer.stats().length === 1);
      step('propria transmissao sem som por padrao');
    }

    // espectador que entra depois recebe keyframe
    const late = await ctx.newPage();
    await late.goto(BASE);
    await login(late);
    await waitFrames(late, 10);
    step('espectador tardio recebe video');

    // tela cheia: clique foca, o outro video para de chegar
    if (!codec) {
      const tx2 = await ctx.newPage();
      await tx2.goto(`${BASE}/transmitir?fake=1&codec=vp8`);
      await tx2.fill('#name', 'Beltrano');
      await tx2.fill('#password', PASS);
      await tx2.click('#login-form button');
      await tx2.click('#btn-start');
      await viewer.waitForFunction(() => document.querySelectorAll('.tile').length === 2);
      await waitFrames(viewer, 10, 1);
      const sizes = await viewer.evaluate(() => [...document.querySelectorAll('.tile')].map((t) => t.getBoundingClientRect().width));
      assert.ok(sizes[0] > 500 && sizes[0] === sizes[1], `grade 2 lado a lado: ${sizes}`);
      await viewer.click('.tile >> nth=0');
      await viewer.waitForTimeout(1500);
      const a = await frames(viewer);
      await viewer.waitForTimeout(1500);
      const b = await frames(viewer);
      assert.ok(b[0].frames > a[0].frames + 10, 'focado continua');
      assert.ok(b[1].frames - a[1].frames <= 2, `nao focado deveria parar: ${a[1].frames} -> ${b[1].frames}`);
      const w = await viewer.evaluate(() => document.querySelector('.tile:not([hidden])').getBoundingClientRect().width);
      assert.ok(w > 1200, `tile focado ocupa a tela: ${w}`);
      await viewer.keyboard.press('Escape');
      await viewer.waitForTimeout(2000);
      const c = await frames(viewer);
      assert.ok(c[1].frames > b[1].frames + 10, 'ao sair da tela cheia o outro video volta');
      step('grade, tela cheia e retorno');

      // ocultar transmissoes: painel "Transmissoes" e botao direito
      await viewer.click('#btn-streams');
      await viewer.waitForSelector('.ctx.streams:not([hidden])');
      await viewer.uncheck('.ctx.streams input >> nth=0');
      assert.equal(await viewer.textContent('#btn-streams'), 'Transmissões (1/2)');
      assert.equal(await viewer.locator('.tile:visible').count(), 1);
      await viewer.waitForTimeout(700);
      const h1 = await frames(viewer);
      await viewer.waitForTimeout(1500);
      const h2 = await frames(viewer);
      assert.equal(h2[0].hidden, true);
      assert.ok(h2[0].frames - h1[0].frames <= 1, `oculta nao deve receber video: ${h1[0].frames} -> ${h2[0].frames}`);
      assert.ok(h2[1].frames > h1[1].frames + 10, 'a visivel continua');
      const wide = await viewer.evaluate(() => document.querySelector('.tile:not([hidden])').getBoundingClientRect().width);
      assert.ok(wide > 1000, `a restante ocupa a grade: ${wide}`);
      await viewer.check('.ctx.streams input >> nth=0');
      await viewer.keyboard.press('Escape');
      await viewer.waitForTimeout(1500);
      assert.ok((await frames(viewer))[0].frames > h2[0].frames + 10, 'ao reexibir o video volta');
      await viewer.click('.tile >> nth=1 >> canvas', { button: 'right' });
      await viewer.click('.ctx >> text=Ocultar transmissão');
      assert.equal(await viewer.locator('.tile:visible').count(), 1);
      await viewer.reload();
      await login(viewer);
      await viewer.waitForFunction(() => window.__viewer?.stats().length === 2);
      assert.equal((await frames(viewer))[1].hidden, true, 'a escolha persiste ao reabrir');
      await viewer.click('#btn-streams');
      await viewer.click('.ctx.streams >> text=Mostrar todas');
      await viewer.keyboard.press('Escape');
      assert.equal(await viewer.locator('.tile:visible').count(), 2);
      step('ocultar/mostrar transmissoes (painel, botao direito, persistencia)');
      await tx2.close();
      await viewer.waitForFunction(() => document.querySelectorAll('.tile').length === 1);
    }

    // troca de qualidade ao vivo
    await tx.selectOption('#q-fps', '60');
    await tx.selectOption('#q-bitrate', '2');
    await viewer.waitForFunction(() => document.querySelector('.tile .info').textContent.endsWith('60'), null, { timeout: 10000 });
    const before = (await frames(viewer))[0].frames;
    await viewer.waitForTimeout(2000);
    const after = (await frames(viewer))[0].frames;
    assert.ok(after - before > 10, `video segue apos a troca: ${after - before} quadros em 2s`);
    step(`troca de qualidade ao vivo (${Math.round((after - before) / 2)} fps recebidos)`);

    await tx.click('#btn-stop');
    await viewer.waitForFunction(() => document.querySelectorAll('.tile').length === 0);
    step('parar remove o tile');
    await tx.close();
    await late.close();
  }
  console.log('\nTODOS OS TESTES PASSARAM');
} finally {
  await browser?.close();
  server.kill();
}
