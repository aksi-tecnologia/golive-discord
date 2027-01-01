// Entrada da atividade: identifica o usuario pelo Discord, pede a senha e abre o visualizador.
import { DiscordSDK } from '@discord/embedded-app-sdk';
import { $, post } from './common.js';
import { startViewer } from './viewer.js';
import { setupAdmin } from './admin.js';

const inDiscord = new URLSearchParams(location.search).has('frame_id');
const loginBox = $('#login');
const form = $('#login-form');
const nameInput = $('#name');
const passInput = $('#password');
const msg = $('#login-msg');
const hello = $('#hello');
const app = $('#app');
const status = $('#status');

let sdk = null;
let session = null;

const openLink = (url) => (sdk ? sdk.commands.openExternalLink({ url }) : window.open(url, '_blank', 'noopener'));

const setMsg = (text, isError = true) => {
  msg.textContent = text;
  msg.classList.toggle('error', isError);
};

async function init() {
  const cfg = await (await fetch('/api/config')).json();

  if (inDiscord) {
    setMsg('Conectando ao Discord...', false);
    sdk = new DiscordSDK(cfg.clientId);
    await sdk.ready();
    const { code } = await sdk.commands.authorize({
      client_id: cfg.clientId,
      response_type: 'code',
      state: '',
      prompt: 'none',
      scope: ['identify'],
    });
    const r = await post('/api/token', { code, instanceId: sdk.instanceId, channelId: sdk.channelId, guildId: sdk.guildId });
    await sdk.commands.authenticate({ access_token: r.access_token });
    session = r.session;
    hello.textContent = `Olá, ${r.user.name}`;
    if (r.admin) setupAdmin({ button: $('#btn-admin'), session, openLink });
    if (r.authed) return enter();
    nameInput.hidden = true;
    setMsg('');
  } else if (cfg.allowBrowser) {
    nameInput.required = true;
    setMsg('');
  } else {
    form.hidden = true;
    return setMsg('Abra esta atividade pelo Discord.');
  }
  form.hidden = false;
  (nameInput.hidden ? passInput : nameInput).focus();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = form.querySelector('button');
  btn.disabled = true;
  try {
    if (!session) session = (await post('/api/guest', { name: nameInput.value, room: new URLSearchParams(location.search).get('sala') })).session;
    await post('/api/login', { session, password: passInput.value });
    passInput.value = '';
    enter();
  } catch (err) {
    setMsg(err.message);
  } finally {
    btn.disabled = false;
  }
});

function enter() {
  loginBox.hidden = true;
  app.hidden = false;
  window.__viewer = startViewer({
    session,
    grid: $('#grid'),
    empty: $('#empty'),
    streamsBtn: $('#btn-streams'),
    clipBtn: $('#btn-clip'),
    onStatus: (t) => {
      status.textContent = t;
      status.hidden = !t;
    },
  });
}

$('#btn-share').addEventListener('click', async () => {
  try {
    const { url } = await post('/api/ticket', { session });
    await openLink(url);
  } catch (err) {
    status.textContent = err.message;
    status.hidden = false;
  }
});

init().catch((err) => {
  console.error(err);
  form.hidden = true;
  setMsg(`Falha ao iniciar: ${err.message}`);
});
