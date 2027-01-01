// Clipe do ultimo minuto: guarda na memoria do navegador o video e o audio ja comprimidos da transmissao
// e, ao pedir, monta um arquivo sem recodificar o video. Nada passa pelo servidor.
import { Output, Mp4OutputFormat, WebMOutputFormat, BufferTarget, EncodedVideoPacketSource, EncodedAudioPacketSource, EncodedPacket } from 'mediabunny';

const WINDOW = 60; // s
const AAC = { codec: 'mp4a.40.2', bitrate: 192000 }; // toca em celular e WhatsApp; opus em MP4 nem sempre

const copy = (chunk) => {
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  return data;
};

// Video e audio vem com relogios que podem ter origens diferentes. A menor diferenca entre a chegada e a
// marca de tempo (o pedaco que menos esperou) poe os dois no relogio da pagina.
const clockOffset = (list) => list.reduce((min, p) => Math.min(min, p.at - p.ts), Infinity);

export class ClipBuffer {
  constructor() {
    this.video = []; // { at, ts, key, data } em segundos
    this.audio = [];
    this.vcfg = null;
    this.acfg = null;
    this.endedAt = null;
    this.fresh = false;
  }

  // Resolucao ou codec mudou: um MP4 nao mistura os dois formatos, entao o clipe recomeca daqui.
  reconfigured() {
    this.fresh = true;
  }

  addVideo(chunk, meta) {
    if (meta?.decoderConfig && (this.fresh || !this.vcfg)) {
      this.vcfg = meta.decoderConfig;
      this.video = [];
      this.fresh = false;
    }
    if (!this.video.length && chunk.type !== 'key') return;
    const at = performance.now() / 1000;
    this.video.push({ at, ts: chunk.timestamp / 1e6, key: chunk.type === 'key', data: copy(chunk) });
    if (chunk.type === 'key') this.trim(at - WINDOW);
  }

  addAudio(chunk, meta) {
    if (meta?.decoderConfig) {
      if (this.acfg && (this.acfg.numberOfChannels !== meta.decoderConfig.numberOfChannels || this.acfg.sampleRate !== meta.decoderConfig.sampleRate)) this.audio = [];
      this.acfg = meta.decoderConfig;
    }
    this.audio.push({ at: performance.now() / 1000, ts: chunk.timestamp / 1e6, data: copy(chunk) });
  }

  // descarta o que ficou antes do ultimo keyframe anterior ao corte
  trim(cut) {
    let first = 0;
    for (let i = 0; i < this.video.length && this.video[i].at <= cut; i++) if (this.video[i].key) first = i;
    if (first) this.video.splice(0, first);
    const a = this.audio.findIndex((p) => p.at > cut - 5);
    if (a > 0) this.audio.splice(0, a);
  }

  end() {
    this.endedAt = performance.now() / 1000;
  }

  get seconds() {
    if (!this.video.length) return 0;
    return Math.min(WINDOW, (this.endedAt ?? performance.now() / 1000) - this.video[0].at);
  }

  async build() {
    const end = this.endedAt ?? performance.now() / 1000;
    this.trim(end - WINDOW);
    const video = this.video.slice(); // a transmissao continua enchendo a lista enquanto o arquivo e montado
    const vcfg = this.vcfg;
    if (!video.length || !vcfg) throw new Error('ainda não há vídeo para salvar');

    const voff = clockOffset(video);
    // Tela parada nao gera quadros: se o keyframe for bem anterior ao corte, ele entra como imagem inicial.
    const start = Math.max(video[0].ts + voff, end - WINDOW - 4);
    const times = [];
    for (const p of video) times.push(Math.max(p.ts + voff - start, times.length ? times[times.length - 1] + 0.0005 : 0));
    const total = Math.max(end - start, times[times.length - 1] + 0.01);

    let audio = [];
    let acfg = this.acfg;
    if (acfg && this.audio.length) {
      const raw = this.audio.slice();
      const aoff = clockOffset(raw);
      const isMp4 = vcfg.codec !== 'vp8';
      const aac = isMp4 ? await toAac(raw, acfg) : null;
      if (aac) acfg = aac.config;
      audio = (aac ? aac.packets : raw).map((p) => ({ data: p.data, t: p.ts + aoff - start })).filter((p) => p.t >= 0 && p.t < total);
    }

    const mp4 = vcfg.codec !== 'vp8';
    const output = new Output({ format: mp4 ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(), target: new BufferTarget() });
    const vsrc = new EncodedVideoPacketSource(vcfg.codec.startsWith('avc1') ? 'avc' : vcfg.codec.startsWith('vp09') ? 'vp9' : 'vp8');
    output.addVideoTrack(vsrc);
    let asrc = null;
    if (audio.length) {
      asrc = new EncodedAudioPacketSource(acfg.codec === 'opus' ? 'opus' : 'aac');
      output.addAudioTrack(asrc);
    }
    await output.start();
    const addVideo = async () => {
      for (let i = 0; i < video.length; i++) {
        const dur = (i + 1 < times.length ? times[i + 1] : total) - times[i];
        await vsrc.add(new EncodedPacket(video[i].data, video[i].key ? 'key' : 'delta', times[i], dur), i ? undefined : { decoderConfig: vcfg });
      }
      vsrc.close();
    };
    const addAudio = async () => {
      if (!asrc) return;
      const frame = acfg.codec === 'opus' ? 0.02 : 1024 / acfg.sampleRate;
      for (let i = 0; i < audio.length; i++) {
        const dur = i + 1 < audio.length ? audio[i + 1].t - audio[i].t : frame;
        await asrc.add(new EncodedPacket(audio[i].data, 'key', audio[i].t, Math.max(0, dur)), i ? undefined : { decoderConfig: acfg });
      }
      asrc.close();
    };
    await Promise.all([addVideo(), addAudio()]); // em paralelo: o arquivo intercala as duas faixas
    await output.finalize();
    return { blob: new Blob([output.target.buffer], { type: mp4 ? 'video/mp4' : 'video/webm' }), ext: mp4 ? 'mp4' : 'webm', seconds: total };
  }
}

// Converte o minuto de Opus para AAC. Devolve null se o navegador nao tiver codificador AAC; ai o clipe sai em Opus.
async function toAac(raw, acfg) {
  const channels = acfg.numberOfChannels;
  const target = { ...AAC, sampleRate: 48000, numberOfChannels: channels };
  let dec;
  let enc;
  try {
    if (!(await AudioEncoder.isConfigSupported(target)).supported) return null;
    const packets = [];
    let config = null;
    let error = null;
    enc = new AudioEncoder({
      output: (chunk, meta) => {
        if (meta?.decoderConfig && !config) config = meta.decoderConfig;
        packets.push({ ts: chunk.timestamp / 1e6, data: copy(chunk) });
      },
      error: (e) => (error = e),
    });
    enc.configure(target);
    dec = new AudioDecoder({
      output: (d) => {
        try {
          enc.encode(d);
        } catch (e) {
          error ??= e;
        } finally {
          d.close();
        }
      },
      error: (e) => (error = e),
    });
    dec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: channels });
    for (const p of raw) dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(p.ts * 1e6), data: p.data }));
    await dec.flush();
    await enc.flush();
    if (error) throw error;
    return config && packets.length ? { packets, config } : null;
  } catch (e) {
    console.warn('AAC indisponivel, clipe em Opus:', e.message);
    return null;
  } finally {
    for (const c of [dec, enc]) if (c && c.state !== 'closed') c.close();
  }
}
