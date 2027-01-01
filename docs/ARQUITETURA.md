# Arquitetura

## Restrições do Discord

| Restrição | Consequência |
|---|---|
| A atividade roda em um iframe sem permissão de captura | A captura acontece em uma página fora do Discord |
| [WebRTC não é suportado em atividades](https://docs.discord.com/developers/activities/development-guides/networking) | O vídeo trafega por WebSocket e é decodificado com WebCodecs |
| Toda a rede sai pelo proxy `<client_id>.discordsays.com` | Um único URL Mapping: `/` → seu domínio |

```
Página /transmitir (Chrome/Edge)               Atividade no Discord
getDisplayMedia → VideoEncoder/AudioEncoder    VideoDecoder → canvas, AudioDecoder → WebAudio
        │ WebSocket                                     ▲ WebSocket pelo proxy do Discord
        ▼                                               │
        └────► proxy HTTPS (Caddy/Traefik) ► app Node ──┘
```

| Arquivo | Papel |
|---|---|
| `server/index.js` | Arquivos estáticos, API de login e relay WebSocket |
| `client/activity.js` | Entrada da atividade: SDK do Discord e senha |
| `client/viewer.js` | Grade, tela cheia, menus, decodificação |
| `client/admin.js` | Painel admin |
| `client/clip.js` | Clipe do último minuto |
| `client/transmitir.js` | Captura, codificação e controles de qualidade |
| `client/common.js` | Protocolo binário e utilitários |

## Acesso

1. A atividade chama `authorize` (escopo `identify`) e envia o código para `POST /api/token`; junto com o canal e a instância. O servidor identifica a conta e cria uma sessão presa à sala daquele canal. Com `DISCORD_BOT_TOKEN`, o canal vem da [API de instâncias do Discord](https://docs.discord.com/developers/activities/development-guides/multiplayer-experience), não do cliente, e quem não está nele é recusado.
2. `POST /api/login` confere a senha. A conta fica liberada por `REMEMBER_DAYS`, em `/data/trusted.json`. Contas liberadas no painel admin ficam em `/data/access.json` e pulam esta etapa.
3. O espectador conecta em `/ws` com `{t:"watch", session}`.
4. Para transmitir, `POST /api/ticket` gera um link de uso único, válido por 5 minutos, que a página troca por uma sessão da mesma sala em `POST /api/redeem`.

Senhas erradas são limitadas, a cada 10 minutos, a 5 por usuário, 30 por IP e 200 no total.

## Parar e limpar transmissões

O anfitrião da sala, um admin ou o próprio dono envia `{t:"stop", id}`. O servidor tira a transmissão da lista na hora, fecha a conexão e a derruba à força depois de 2 segundos, sem depender do navegador de quem transmite. O servidor também testa as conexões a cada 10 segundos e encerra quem transmite em até 30 segundos sem resposta. O espectador reconecta sozinho se ficar 35 segundos sem ouvir o servidor.

## Clipe do último minuto

A página de transmissão guarda na memória os últimos 60 segundos já comprimidos, a partir de um keyframe. Ao salvar, o [Mediabunny](https://mediabunny.dev) monta o MP4 sem recodificar o vídeo (WebM quando o codec é VP8), e o áudio passa de Opus para AAC quando o navegador tem esse codificador. O botão da atividade envia `{t:"clip", id}`, e o servidor só repassa o pedido para a página da própria pessoa.

## Protocolo de mídia

`[tipo u8][flags u8][streamId u16 LE][timestamp f64 LE em µs]` + conteúdo. Tipo 1 é vídeo, 2 é áudio; o bit 0 de `flags` marca keyframe. O servidor preenche o `streamId`.

- Vídeo: H.264 (Annex B), com VP9 e VP8 como alternativas. Keyframe a cada 3 s e sob demanda.
- Áudio: Opus a 128 kbps.
- Bitrate automático: `largura × altura × fps × 0,07`, entre 1,5 e 20 Mbps.

Como WebSocket é TCP, atraso vira fila. Para conter isso, o transmissor descarta quadros com mais de 1,5 MB no buffer, o servidor pausa o vídeo de quem tem mais de 4 MB na fila, e o espectador pula para o próximo keyframe quando acumula 12 quadros. Transmissões ocultas, e as que ficam atrás da tela cheia, não têm o vídeo enviado.
