// Painel admin: lista os membros do servidor do Discord e define quem entra sem senha.
import { post } from './common.js';

const mk = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const plain = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function setupAdmin({ button, session, openLink }) {
  const dialog = mk('dialog', 'admin');
  const head = mk('div', 'admin-head');
  const close = mk('button', 'ghost', 'Fechar');
  close.type = 'button';
  head.append(mk('h2', '', 'Quem entra sem senha'), close);
  const search = mk('input');
  search.type = 'text';
  search.placeholder = 'Buscar pessoa';
  search.setAttribute('aria-label', 'Buscar pessoa');
  const info = mk('p', 'msg');
  info.setAttribute('role', 'status');
  const list = mk('div', 'admin-list');
  dialog.append(head, mk('p', 'muted', 'Marque quem pode abrir a atividade sem digitar a senha. Vale a partir da próxima vez que a pessoa entrar.'), search, info, list);
  document.body.append(dialog);

  let members = [];

  function setInfo(text, isError) {
    info.textContent = text;
    info.classList.toggle('error', !!isError);
    info.hidden = !text;
  }

  function row(m) {
    const el = mk('label', 'admin-row');
    const face = mk('span', 'face', (m.name[0] || '?').toUpperCase());
    if (m.avatar) {
      const img = mk('img');
      img.alt = '';
      img.loading = 'lazy';
      img.src = m.avatar;
      img.addEventListener('error', () => img.remove());
      face.append(img);
    }
    const who = mk('span', 'who');
    who.append(mk('strong', '', m.name), mk('span', 'muted small', m.admin ? 'administrador, sempre entra sem senha' : m.outside ? 'não está neste servidor' : `@${m.username}`));
    const cb = mk('input');
    cb.type = 'checkbox';
    cb.checked = m.free || m.admin;
    cb.disabled = m.admin;
    cb.addEventListener('change', async () => {
      const want = cb.checked;
      cb.disabled = true;
      try {
        await post('/api/admin/free', { session, userId: m.id, name: m.name, free: want });
        m.free = want;
        setInfo(want ? `${m.name} agora entra sem senha.` : `${m.name} vai precisar da senha na próxima entrada.`);
      } catch (e) {
        cb.checked = !want;
        setInfo(e.message, true);
      } finally {
        cb.disabled = false;
      }
    });
    el.append(face, who, cb);
    return el;
  }

  function render() {
    const q = plain(search.value.trim());
    const shown = members.filter((m) => !q || plain(`${m.name} ${m.username || ''}`).includes(q));
    list.replaceChildren(...shown.slice(0, 300).map(row));
    if (members.length && !shown.length) list.append(mk('p', 'muted', 'Ninguém com esse nome.'));
    if (shown.length > 300) list.append(mk('p', 'muted', 'Mostrando 300 pessoas. Use a busca para achar as outras.'));
  }

  async function open() {
    dialog.showModal();
    search.value = '';
    members = [];
    list.replaceChildren();
    setInfo('Carregando...');
    try {
      const r = await post('/api/admin/members', { session });
      members = r.members;
      setInfo(r.problem?.text || '', !!r.problem);
      render();
      if (r.problem?.invite) {
        const add = mk('button', '', 'Adicionar o bot ao servidor');
        add.type = 'button';
        add.addEventListener('click', () => openLink(r.problem.invite));
        list.prepend(add);
      }
    } catch (e) {
      setInfo(e.message, true);
    }
  }

  search.addEventListener('input', render);
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => e.target === dialog && dialog.close());
  dialog.addEventListener('keydown', (e) => e.key === 'Escape' && e.stopPropagation()); // nao sai da tela cheia junto
  button.addEventListener('click', open);
  button.hidden = false;
}
