// Visualizador: recebe os fluxos por WebSocket, decodifica com WebCodecs e desenha na grade.
import { T_VIDEO, T_AUDIO, unpack, wsUrl } from './common.js';

const GAP = 8;
const AUDIO_START_DELAY = 0.08; // s de folga ao (re)iniciar o audio
const AUDIO_MAX_AHEAD = 0.6; // s; acima disso o audio esta atrasado e e descartado

export function startViewer({ session, grid, empty, streamsBtn, clipBtn, onStatus }) {
  const tiles = new Map(); // id -> tile
  let ws = null;
  let focus = null;
  let closed = false;
  let retry = 0;
  let audioCtx = null;
  let hostId = null; // anfitriao da sala: pode parar qualquer transmissao
  let admin = false;
  let lastHeard = 0;
  let myId = null; // id do proprio usuario: a transmissao dele comeca sem som
  // id do usuario -> { volume, muted, hidden }; sobrevive a reconexoes e, quando o cliente deixa, a novas sessoes
  const prefs = new Map();
  try {
    for (const [k, v] of Object.entries(JSON.parse(localStorage.getItem('golive-prefs') || '{}'))) prefs.set(k, v);
  } catch {}
  const savePrefs = () => {
    try {
      localStorage.setItem('golive-prefs', JSON.stringify(Object.fromEntries(prefs)));
    } catch {}
  };
  const emptyText = empty.textContent;
  let menuTile = null;
  let menuClosedAt = 0;

  function ensureAudio() {
    if (!audioCtx) {
      try {
        audioCtx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
      } catch {
        audioCtx = new AudioContext();
      }
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }
  // navegadores so liberam audio depois de um gesto do usuario
  const unlock = () => ensureAudio();
  window.addEventListener('pointerdown', unlock);
  window.addEventListener('keydown', unlock);

  const canStop = (tile) => tile.mine || admin || (hostId !== null && hostId === myId);
  // o arquivo e montado e baixado pela pagina de transmissao, no navegador de quem transmite
  const saveClip = (tile) => {
    notice('Salvando o clipe...');
    sendCtl({ t: 'clip', id: tile.id });
  };
  let noticeTimer = 0;
  function notice(text) {
    clearTimeout(noticeTimer);
    onStatus?.(text);
    noticeTimer = setTimeout(() => ws?.readyState === 1 && onStatus?.(''), 8000);
  }
  const stopStream = (tile) => sendCtl({ t: 'stop', id: tile.id });
  const sendCtl = (obj) => ws && ws.readyState === 1 && ws.send(JSON.stringify(obj));

  // ---------- layout ----------
  function layout() {
    const shown = [...tiles.values()].filter((t) => !t.hidden);
    const n = shown.length;
    empty.hidden = n > 0;
    if (!n) {
      const p = empty.querySelector('p') || empty;
      p.textContent = tiles.size
        ? 'Voc\u00ea ocultou todas as transmiss\u00f5es. Use o menu Transmiss\u00f5es para escolher quais ver.'
        : emptyText.trim();
    }
    for (const t of tiles.values()) if (t.hidden) t.el.hidden = true;
    const W = grid.clientWidth;
    const H = grid.clientHeight;
    if (!n || !W || !H) return;
    if (focus !== null && tiles.has(focus)) {
      for (const t of shown) {
        const on = t.id === focus;
        t.el.hidden = !on;
        if (on) {
          t.el.style.width = `${W - GAP * 2}px`;
          t.el.style.height = `${H - GAP * 2}px`;
        }
      }
      return;
    }
    let best = { w: 0, h: 0 };
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const cw = (W - GAP * (cols + 1)) / cols;
      const ch = (H - GAP * (rows + 1)) / rows;
      const w = Math.min(cw, (ch * 16) / 9);
      if (w > best.w) best = { w, h: (w * 9) / 16 };
    }
    for (const t of shown) {
      t.el.hidden = false;
      t.el.style.width = `${Math.floor(best.w)}px`;
      t.el.style.height = `${Math.floor(best.h)}px`;
    }
  }
  new ResizeObserver(layout).observe(grid);

  function setFocus(id) {
    focus = id !== null && tiles.has(id) ? id : null;
    grid.classList.toggle('focused', focus !== null);
    if (menuTile) refreshMenu(menuTile);
    sendCtl({ t: 'focus', id: focus });
    layout();
  }
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (menuTile) closeMenu();
    else if (!panel.hidden) togglePanel(false);
    else if (focus !== null) setFocus(null);
  });

  // ---------- menu de contexto (botao direito na transmissao) ----------
  const menu = document.createElement('div');
  menu.className = 'ctx';
  menu.hidden = true;
  menu.setAttribute('role', 'menu');
  document.body.append(menu);
  const mk = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  const menuItem = (fn, keepOpen) => {
    const b = mk('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.addEventListener('click', () => {
      if (menuTile) fn(menuTile);
      if (!keepOpen) closeMenu();
    });
    return b;
  };
  const m = {
    title: mk('div', 'ctx-title'),
    mute: menuItem((t) => t.toggleMute(), true),
    row: mk('label', 'ctx-row'),
    range: mk('input'),
    pct: mk('span', 'ctx-pct'),
    up: menuItem((t) => t.setVolume(t.volume + 0.1), true),
    down: menuItem((t) => t.setVolume(t.volume - 0.1), true),
    none: mk('div', 'ctx-note', 'Esta transmiss\u00e3o n\u00e3o tem \u00e1udio.'),
    full: menuItem((t) => setFocus(focus === t.id ? null : t.id)),
    hide: menuItem((t) => t.setHidden(true)),
    clip: menuItem((t) => saveClip(t)),
    stop: menuItem((t) => stopStream(t)),
  };
  m.range.type = 'range';
  m.range.min = '0';
  m.range.max = '200';
  m.range.setAttribute('aria-label', 'Volume');
  m.range.addEventListener('input', () => menuTile?.setVolume(Number(m.range.value) / 100));
  m.row.append(mk('span', '', 'Volume'), m.range, m.pct);
  m.up.textContent = 'Aumentar volume (+10%)';
  m.down.textContent = 'Diminuir volume (-10%)';
  m.hide.textContent = 'Ocultar transmiss\u00e3o';
  menu.append(m.title, m.mute, m.row, m.up, m.down, m.none, m.full, m.hide, m.clip, m.stop);
  m.clip.textContent = 'Salvar \u00faltimo minuto';
  m.stop.textContent = 'Parar transmiss\u00e3o para todos';
  m.stop.className = 'stop';

  function refreshMenu(tile) {
    if (menuTile !== tile) return;
    const hasAudio = !!tile.meta.audio;
    const pct = Math.round(tile.volume * 100);
    m.title.textContent = tile.nameEl.textContent;
    m.mute.textContent = tile.muted ? 'Ativar som' : 'Silenciar';
    m.range.value = String(pct);
    m.pct.textContent = `${pct}%`;
    for (const e of [m.mute, m.row, m.up, m.down]) e.hidden = !hasAudio;
    m.none.hidden = hasAudio;
    m.stop.hidden = !canStop(tile);
    m.clip.hidden = !tile.mine;
    m.full.textContent = focus === tile.id ? 'Sair da tela cheia' : 'Tela cheia';
  }
  function openMenu(tile, x, y) {
    menuTile = tile;
    refreshMenu(tile);
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
    m.mute.hidden ? m.full.focus() : m.mute.focus();
  }
  function closeMenu() {
    if (!menuTile) return;
    menuTile = null;
    menu.hidden = true;
    menuClosedAt = performance.now();
  }
  window.addEventListener('pointerdown', (e) => menuTile && !menu.contains(e.target) && closeMenu(), true);
  window.addEventListener('blur', closeMenu);

  // ---------- painel "Transmissoes": escolher de quem ver ----------
  const panel = mk('div', 'ctx streams');
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Transmiss\u00f5es vis\u00edveis');
  document.body.append(panel);
  function sendHidden() {
    sendCtl({ t: 'hide', ids: [...tiles.values()].filter((t) => t.hidden).map((t) => t.id) });
  }
  function refreshPanel() {
    const all = [...tiles.values()];
    if (clipBtn) clipBtn.hidden = !all.some((t) => t.mine);
    const shown = all.filter((t) => !t.hidden).length;
    if (streamsBtn) {
      streamsBtn.textContent = all.length ? `Transmiss\u00f5es (${shown}/${all.length})` : 'Transmiss\u00f5es';
      streamsBtn.setAttribute('aria-expanded', String(!panel.hidden));
    }
    if (panel.hidden) return;
    const focusables = () => [...panel.querySelectorAll('input, button')];
    const focusIdx = focusables().indexOf(document.activeElement);
    panel.replaceChildren(mk('div', 'ctx-title', 'Ver transmiss\u00f5es de'));
    if (!all.length) panel.append(mk('div', 'ctx-note', 'Ningu\u00e9m est\u00e1 transmitindo.'));
    for (const t of all) {
      const row = mk('label', 'ctx-row check');
      const cb = mk('input');
      cb.type = 'checkbox';
      cb.checked = !t.hidden;
      cb.addEventListener('change', () => t.setHidden(!cb.checked));
      row.append(cb, mk('span', '', t.nameEl.textContent));
      const line = mk('div', 'ctx-line');
      line.append(row);
      if (canStop(t)) {
        const stop = mk('button', 'stop', 'Parar');
        stop.type = 'button';
        stop.title = `Parar a transmiss\u00e3o de ${t.meta.user.name} para todos`;
        stop.setAttribute('aria-label', stop.title);
        stop.addEventListener('click', () => stopStream(t));
        line.append(stop);
      }
      panel.append(line);
    }
    if (all.length > 1) {
      const showAll = mk('button', '', 'Mostrar todas');
      showAll.type = 'button';
      showAll.addEventListener('click', () => all.forEach((t) => t.hidden && t.setHidden(false)));
      const hideAll = mk('button', '', 'Ocultar todas');
      hideAll.type = 'button';
      hideAll.addEventListener('click', () => all.forEach((t) => !t.hidden && t.setHidden(true)));
      panel.append(showAll, hideAll);
    }
    if (focusIdx >= 0) focusables()[Math.min(focusIdx, focusables().length - 1)]?.focus();
  }
  function togglePanel(open) {
    panel.hidden = !open;
    refreshPanel();
    if (!open || !streamsBtn) return;
    const b = streamsBtn.getBoundingClientRect();
    const r = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(4, Math.min(b.left, window.innerWidth - r.width - 4))}px`;
    panel.style.top = `${b.bottom + 4}px`;
  }
  clipBtn?.addEventListener('click', () => {
    const own = [...tiles.values()].find((t) => t.mine);
    if (own) saveClip(own);
  });
  streamsBtn?.addEventListener('click', () => togglePanel(panel.hidden));
  window.addEventListener('pointerdown', (e) => {
    if (!panel.hidden && !panel.contains(e.target) && e.target !== streamsBtn) togglePanel(false);
  }, true);
  window.addEventListener('resize', closeMenu);

  // ---------- decodificadores ----------
  function setupVideo(tile) {
    closeDecoder(tile.vdec);
    tile.waitKey = true;
    tile.vdec = null;
    const { codec } = tile.meta.video;
    if (!('VideoDecoder' in window)) return setNote(tile, 'Este cliente não suporta WebCodecs.');
    const config = { codec, optimizeForLatency: true };
    VideoDecoder.isConfigSupported(config)
      .then(({ supported }) => {
        if (!supported) return setNote(tile, `Codec ${codec} não suportado aqui.`);
        if (!tiles.has(tile.id) || tile.meta.video.codec !== codec) return;
        const dec = new VideoDecoder({
          output: (frame) => {
            const c = tile.canvas;
            if (c.width !== frame.displayWidth || c.height !== frame.displayHeight) {
              c.width = frame.displayWidth;
              c.height = frame.displayHeight;
            }
            tile.ctx.drawImage(frame, 0, 0);
            frame.close();
            tile.frames++;
            if (tile.note) setNote(tile, '');
          },
          error: (e) => {
            console.warn('decoder de video:', e.message);
            if (tile.vdec === dec && (tile.vretries = (tile.vretries || 0) + 1) <= 20) {
              setupVideo(tile);
              sendCtl({ t: 'key', id: tile.id });
            }
          },
        });
        dec.configure(config);
        tile.vdec = dec;
        sendCtl({ t: 'key', id: tile.id });
      })
      .catch((e) => setNote(tile, `Falha no decoder: ${e.message}`));
  }

  function setupAudio(tile) {
    closeDecoder(tile.adec);
    tile.adec = null;
    const a = tile.meta.audio;
    tile.muteBtn.hidden = !a;
    tile.volEl.hidden = !a;
    tile.noAudioEl.hidden = !!a;
    if (!a || !('AudioDecoder' in window)) return;
    const ctx = ensureAudio();
    if (!tile.gain) {
      tile.gain = ctx.createGain();
      tile.gain.connect(ctx.destination);
      tile.gain.gain.value = tile.muted ? 0 : tile.volume;
    }
    const dec = new AudioDecoder({
      output: (data) => {
        try {
          const t = ctx.currentTime;
          if (ctx.state !== 'running' || tile.nextTime > t + AUDIO_MAX_AHEAD) {
            tile.nextTime = 0;
            return;
          }
          const buf = ctx.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate);
          for (let ch = 0; ch < data.numberOfChannels; ch++) {
            data.copyTo(buf.getChannelData(ch), { planeIndex: ch, format: 'f32-planar' });
          }
          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.connect(tile.gain);
          if (tile.nextTime < t + 0.01) tile.nextTime = t + AUDIO_START_DELAY;
          src.start(tile.nextTime);
          tile.nextTime += buf.duration;
        } finally {
          data.close();
        }
      },
      error: (e) => {
        console.warn('decoder de audio:', e.message);
        tile.aerr = e.message;
        if (tile.adec === dec && (tile.aretries = (tile.aretries || 0) + 1) <= 3) setupAudio(tile);
      },
    });
    // Opus sempre decodifica em 48 kHz, qualquer que seja a taxa da captura
    dec.configure({ codec: a.codec, sampleRate: a.codec === 'opus' ? 48000 : a.sampleRate, numberOfChannels: a.channels });
    tile.adec = dec;
  }

  function closeDecoder(dec) {
    try {
      if (dec && dec.state !== 'closed') dec.close();
    } catch {}
  }

  // ---------- tiles ----------
  function setNote(tile, text) {
    tile.note = text;
    tile.noteEl.textContent = text;
    tile.noteEl.hidden = !text;
  }

  function label(tile) {
    const v = tile.meta.video;
    tile.nameEl.textContent = tile.meta.user.name + (tile.mine ? ' (voc\u00ea)' : '');
    tile.infoEl.textContent = v.height ? `${v.height}p${v.fps}` : '';
  }

  function addTile(meta) {
    removeTile(meta.id);
    const el = document.createElement('div');
    el.className = 'tile';
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 9;
    const bar = document.createElement('div');
    bar.className = 'bar';
    const nameEl = document.createElement('span');
    nameEl.className = 'name';
    const infoEl = document.createElement('span');
    infoEl.className = 'info';
    const muteBtn = document.createElement('button');
    muteBtn.className = 'mute';
    muteBtn.type = 'button';
    muteBtn.textContent = '\u{1F50A}';
    muteBtn.title = 'Silenciar';
    muteBtn.setAttribute('aria-label', 'Silenciar');
    const volEl = document.createElement('input');
    volEl.className = 'vol';
    volEl.type = 'range';
    volEl.min = '0';
    volEl.max = '200';
    volEl.value = '100';
    volEl.title = 'Volume';
    volEl.setAttribute('aria-label', 'Volume');
    const noAudioEl = document.createElement('span');
    noAudioEl.className = 'noaudio';
    noAudioEl.textContent = 'sem \u00e1udio';
    const audioBox = document.createElement('div');
    audioBox.className = 'audio';
    audioBox.append(noAudioEl, muteBtn, volEl);
    audioBox.addEventListener('click', (e) => e.stopPropagation()); // nao alterna a tela cheia
    const noteEl = document.createElement('div');
    noteEl.className = 'note';
    noteEl.hidden = true;
    bar.append(nameEl, infoEl, audioBox);
    el.append(canvas, noteEl, bar);
    grid.append(el);

    const tile = {
      id: meta.id, meta, el, canvas, ctx: canvas.getContext('2d', { alpha: false, desynchronized: true }),
      nameEl, infoEl, muteBtn, volEl, noAudioEl, volume: 1, noteEl, note: '', vdec: null, adec: null, gain: null,
      waitKey: true, nextTime: 0, muted: false, frames: 0,
      mine: myId !== null && meta.user.id === myId, hidden: false,
    };
    const saved = prefs.get(meta.user.id);
    if (saved) Object.assign(tile, saved);
    else if (tile.mine) tile.muted = true; // nao ouvir a propria transmissao
    tiles.set(meta.id, tile);
    el.addEventListener('click', () => {
      if (performance.now() - menuClosedAt < 400) return; // o clique so fechou o menu
      setFocus(focus === tile.id ? null : tile.id);
    });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMenu(tile, e.clientX, e.clientY);
    });
    const applyVolume = () => {
      const pct = Math.round(tile.volume * 100);
      if (tile.gain) tile.gain.gain.value = tile.muted ? 0 : tile.volume;
      volEl.value = String(pct);
      volEl.title = `Volume: ${pct}%`;
      muteBtn.textContent = tile.muted ? '\u{1F507}' : '\u{1F50A}';
      muteBtn.title = tile.muted ? 'Ativar som' : 'Silenciar';
      muteBtn.setAttribute('aria-label', muteBtn.title);
      prefs.set(tile.meta.user.id, { volume: tile.volume, muted: tile.muted, hidden: tile.hidden });
      savePrefs();
      refreshMenu(tile);
    };
    tile.setVolume = (v) => {
      tile.volume = Math.min(2, Math.max(0, Math.round(v * 100) / 100));
      tile.muted = tile.volume === 0;
      applyVolume();
    };
    tile.toggleMute = () => {
      tile.muted = !tile.muted;
      if (!tile.muted && tile.volume === 0) tile.volume = 1;
      applyVolume();
    };
    tile.setHidden = (hide) => {
      tile.hidden = !!hide;
      tile.waitKey = true;
      tile.nextTime = 0;
      if (tile.hidden && menuTile === tile) closeMenu();
      applyVolume(); // grava a preferencia
      if (tile.hidden && focus === tile.id) setFocus(null);
      else layout();
      sendHidden();
      refreshPanel();
    };
    muteBtn.addEventListener('click', tile.toggleMute);
    volEl.addEventListener('input', () => tile.setVolume(Number(volEl.value) / 100));
    applyVolume();
    label(tile);
    if (tile.hidden) sendHidden();
    refreshPanel();
    setNote(tile, 'Conectando...');
    setupVideo(tile);
    setupAudio(tile);
    layout();
  }

  function removeTile(id) {
    const tile = tiles.get(id);
    if (!tile) return;
    if (menuTile === tile) closeMenu();
    closeDecoder(tile.vdec);
    closeDecoder(tile.adec);
    tile.gain?.disconnect();
    tile.el.remove();
    tiles.delete(id);
    if (focus === id) setFocus(null);
    else layout();
    refreshPanel();
  }

  function updateTile(meta) {
    const tile = tiles.get(meta.id);
    if (!tile) return addTile(meta);
    const codecChanged = tile.meta.video.codec !== meta.video.codec;
    const audioChanged = JSON.stringify(tile.meta.audio) !== JSON.stringify(meta.audio);
    tile.meta = meta;
    label(tile);
    if (codecChanged) setupVideo(tile);
    else tile.waitKey = true;
    if (audioChanged) setupAudio(tile);
  }

  // ---------- midia ----------
  function onMedia(buf) {
    const m = unpack(buf);
    const tile = tiles.get(m.id);
    if (!tile || tile.hidden) return;
    if (m.type === T_VIDEO) {
      const dec = tile.vdec;
      if (!dec || dec.state !== 'configured') return;
      if (!tile.waitKey && dec.decodeQueueSize > 12) {
        // muito atrasado: pula para o proximo keyframe
        tile.waitKey = true;
        sendCtl({ t: 'key', id: tile.id });
      }
      if (tile.waitKey) {
        if (!m.key) return;
        tile.waitKey = false;
      }
      try {
        dec.decode(new EncodedVideoChunk({ type: m.key ? 'key' : 'delta', timestamp: m.timestamp, data: m.data }));
      } catch (e) {
        console.warn('decode:', e.message);
        tile.waitKey = true;
      }
    } else if (m.type === T_AUDIO) {
      const dec = tile.adec;
      if (!dec || dec.state !== 'configured' || tile.muted) return;
      try {
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: m.timestamp, data: m.data }));
      } catch {}
    }
  }

  // ---------- conexao ----------
  function connect() {
    if (closed) return;
    onStatus?.('Conectando...');
    ws = new WebSocket(wsUrl());
    ws.binaryType = 'arraybuffer';
    lastHeard = performance.now();
    ws.onopen = () => {
      retry = 0;
      ws.send(JSON.stringify({ t: 'watch', session }));
    };
    ws.onmessage = (ev) => {
      lastHeard = performance.now();
      if (typeof ev.data !== 'string') return onMedia(ev.data);
      const m = JSON.parse(ev.data);
      if (m.t === 'state') {
        onStatus?.('');
        myId = m.you ?? null;
        hostId = m.host ?? null;
        admin = !!m.admin;
        [...tiles.keys()].forEach(removeTile);
        m.streams.forEach(addTile);
        layout();
        sendHidden();
        refreshPanel();
      } else if (m.t === 'stream-add') addTile(m.stream);
      else if (m.t === 'stream-update') updateTile(m.stream);
      else if (m.t === 'stream-remove') removeTile(m.id);
      else if (m.t === 'clip-result') notice(m.text);
      else if (m.t === 'host') {
        hostId = m.id;
        if (menuTile) refreshMenu(menuTile);
        refreshPanel();
      } else if (m.t === 'error') onStatus?.(m.error);
    };
    const sock = ws;
    ws.onclose = (ev) => {
      if (closed || sock !== ws) return;
      if (ev.code === 4003) {
        closed = true;
        return onStatus?.('Sessão expirada. Feche e abra a atividade de novo.');
      }
      onStatus?.('Conexão perdida. Reconectando...');
      setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
    };
  }
  connect();
  // O servidor manda sinal a cada 10 s. Sem nada por 35 s, a conexao morreu sem avisar e a tela ficaria congelada.
  setInterval(() => {
    if (closed || !ws || ws.readyState > 1 || performance.now() - lastHeard < 35e3) return;
    const old = ws;
    ws = null;
    old.close();
    onStatus?.('Conex\u00e3o perdida. Reconectando...');
    connect();
  }, 5000);
  layout();

  return {
    room: () => ({ myId, hostId, admin }),
    stats: () => [...tiles.values()].map((t) => ({ id: t.id, hidden: t.hidden, mine: t.mine, muted: t.muted, volume: t.volume, frames: t.frames, note: t.note, audio: t.nextTime > 0, w: t.canvas.width, h: t.canvas.height })),
    debug: () => ({ ctx: audioCtx?.state, tiles: [...tiles.values()].map((t) => ({ meta: t.meta.audio, adec: t.adec?.state, next: t.nextTime, aerr: t.aerr })) }),
    close: () => {
      closed = true;
      ws?.close();
    },
  };
}
