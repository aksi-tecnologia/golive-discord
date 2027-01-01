# Golive Discord

Atividade do Discord para você e seus amigos **transmitirem a tela, com áudio, várias pessoas ao mesmo tempo**, no seu próprio servidor.

![Grade com três transmissões e o menu para escolher quais ver](docs/tela.png)

- Grade que se ajusta sozinha; clique em uma transmissão para tela cheia (Esc volta)
- Resolução de 480p a 1440p ou original, 15/30/60 FPS e bitrate, trocáveis ao vivo
- Volume e mudo por pessoa, inclusive no botão direito
- Menu para escolher de quem ver as transmissões
- Uma sala por canal do Discord: cada canal só vê as próprias transmissões
- Quem abriu a atividade no canal pode parar a transmissão de qualquer pessoa
- **Salvar último minuto**: guarda em MP4 a jogada que acabou de acontecer, sem gastar o servidor
- Login pelo Discord mais senha de acesso, e painel admin para escolher quem entra sem senha

> **Como funciona:** o Discord não permite capturar a tela dentro de uma atividade. Por isso, você *assiste* dentro do Discord e *transmite* por uma página que o botão "Transmitir minha tela" abre no navegador. Detalhes em [docs/ARQUITETURA.md](docs/ARQUITETURA.md).

## Do que você precisa

- Uma conta no Discord
- Um servidor Linux (VPS) com IP público, portas **80** e **443** livres e [Docker](https://docs.docker.com/engine/install/) com o plugin Compose
- Um domínio ou subdomínio
- Chrome ou Edge no computador de quem vai transmitir

Sem servidor ainda? Veja [Testar no seu computador](#testar-no-seu-computador).

## Passo a passo

### 1. Aponte o domínio para o servidor

No painel do seu domínio, crie um registro **A**, por exemplo `golive.seudominio.com`, com o IP do servidor. O Discord exige domínio com HTTPS; um IP puro não serve. O certificado é gerado automaticamente no passo 4.

### 2. Crie o app no Discord

Abra o [portal do desenvolvedor](https://discord.com/developers/applications) e clique em **New Application**. Dê um nome (é o que aparece no Discord) e clique em **Create**.

No menu à esquerda do app:

1. **Installation**: em *Installation Contexts*, marque **User Install** e **Guild Install**. Em *Install Link*, escolha **Discord Provided Link**.
2. **OAuth2**: em *Redirects*, adicione `https://127.0.0.1` e salve. O Discord exige um endereço ali, mas o Golive não o usa.
3. **Activities → URL Mappings**: na linha de prefixo `/`, coloque o seu domínio em *Target*, sem `https://`: `golive.seudominio.com`.
4. **Activities → Settings**: ligue **Enable Activities**. Para assistir também no celular, marque iOS e Android nas plataformas suportadas.

### 3. Pegue as credenciais

Ainda no portal, na página **OAuth2**:

| Variável no `.env` | Onde pegar |
|---|---|
| `DISCORD_CLIENT_ID` | Campo **Client ID** (é o mesmo *Application ID* da página General Information) |
| `DISCORD_CLIENT_SECRET` | Campo **Client Secret**: clique em **Reset Secret** e copie na hora, porque ele só aparece uma vez |

A *Public Key* e o token do *Bot* **não** servem no lugar do Client Secret.

> O Client Secret é uma senha. Não mande para ninguém e não publique no GitHub. Se vazar, clique em **Reset Secret** de novo e atualize o `.env`.

#### Bot (opcional, recomendado)

O bot liga o **painel admin** com a lista de membros e faz o Discord confirmar em qual canal cada pessoa está. Ele não lê mensagens nem precisa de permissões.

1. No portal, abra a aba **Bot**, clique em **Reset Token** e copie para `DISCORD_BOT_TOKEN`.
2. Na mesma página, em *Privileged Gateway Intents*, ligue **Server Members Intent** e salve.
3. Adicione o bot ao seu servidor: abra `https://discord.com/oauth2/authorize?client_id=SEU_CLIENT_ID&scope=bot&permissions=0`, trocando `SEU_CLIENT_ID` pelo seu.

O token do bot também é uma senha: não publique.

### 4. Instale no servidor

```bash
git clone https://github.com/aksi-tecnologia/golive-discord.git
cd golive-discord
cp .env.example .env
nano .env
```

Preencha `DOMAIN`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` e `ACCESS_PASSWORD` (12 caracteres ou mais, sem espaços, aspas, `#` ou `$`). Depois:

```bash
docker compose up -d --build
```

Abra `https://golive.seudominio.com` no navegador. Se aparecer **"Abra esta atividade pelo Discord"**, o servidor está pronto.

O servidor já usa Traefik ou outro proxy nas portas 80/443? Veja [docs/PROXY.md](docs/PROXY.md).

### 5. Instale a atividade no Discord

1. No portal, em **Installation**, copie o *Install Link* e abra no navegador.
2. Adicione à sua conta ou a um servidor seu.
3. No Discord, entre em um canal de voz ou de texto, abra o **App Launcher**, procure pelo nome do app e clique para iniciar.
4. Digite a senha de acesso.

### 6. Chame os amigos

Um app não verificado só abre para você e para quem você convidar, em servidores com **menos de 25 membros**. Para cada amigo:

1. No portal, abra **App Testers** e adicione o nome de usuário dele (limite de 50).
2. Ele aceita o convite que chega por **e-mail**.
3. No Discord, ele abre **Configurações de Usuário → Avançado**, liga o **Application Test Mode**, cola o *Application ID* do seu app e ativa.
4. Passe a ele a senha de acesso.

Fontes: [visibilidade de atividades](https://support-dev.discord.com/hc/en-us/articles/21204493235991-How-Can-Users-Discover-and-Play-My-Activity) e [verificadas x não verificadas](https://support-dev.discord.com/hc/en-us/articles/26576097154199-What-are-Verified-and-Unverified-Activities).

## Como transmitir

1. Na atividade, clique em **Transmitir minha tela**. Uma página abre no navegador.
2. Escolha resolução, FPS e bitrate e clique em **Iniciar transmissão**.
3. Deixe essa aba aberta enquanto transmite.

**Para enviar som**, compartilhe a *tela inteira* ou uma *guia do Chrome* e marque **Compartilhar áudio**. Compartilhar só uma janela não envia som. Ao compartilhar a tela inteira com áudio, silencie as outras transmissões para não gerar eco.

## Salvar o último minuto

Enquanto você transmite, o botão **Salvar último minuto** aparece na atividade e na página de transmissão. O clipe é montado no seu computador e vai para a pasta de downloads do navegador que está transmitindo.

- Só dá para salvar a própria transmissão, e a aba de transmissão precisa estar aberta. Depois de parar, o botão da página ainda salva o último minuto.
- A qualidade é a da transmissão: para clipes melhores, aumente a resolução, os FPS e o bitrate.
- Mudar a resolução (ou o tamanho da janela compartilhada) recomeça a contagem do minuto.
- O som é o que você compartilhou com a tela; o microfone não entra.
- Ocupa de 15 a 150 MB de memória no seu computador, conforme o bitrate.
- Se o navegador perguntar sobre baixar vários arquivos, permita.

## Salas, anfitrião e admin

- **Sala:** cada canal do Discord é uma sala separada.
- **Anfitrião:** é a primeira pessoa a entrar na atividade naquele canal. Se ela sair e não voltar em 30 segundos, o posto passa para quem está na sala há mais tempo.
- **Parar uma transmissão:** botão direito sobre ela → **Parar transmissão para todos**, ou menu **Transmissões** → **Parar**. Podem fazer isso o anfitrião, os admins e a própria pessoa. Quem foi parado pode transmitir de novo.
- **Admin:** o dono do app no portal (com o bot ligado) e os IDs em `ADMIN_USER_IDS`. O botão **Admin** da atividade lista os membros do servidor; marque quem entra sem senha. Desmarcar volta a pedir a senha na próxima entrada.

## Configuração

| Variável | Para que serve | Padrão |
|---|---|---|
| `DOMAIN` | Domínio público, sem `https://` | obrigatório |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | Credenciais do app | obrigatório |
| `ACCESS_PASSWORD` | Senha de acesso, 12+ caracteres | obrigatório |
| `ALLOWED_USER_IDS` | Só estas contas podem entrar (e as liberadas no painel) | todos com a senha |
| `DISCORD_BOT_TOKEN` | Token do bot: painel admin e confirmação do canal | desligado |
| `ADMIN_USER_IDS` | IDs de outros administradores, separados por vírgula | só o dono do app |
| `REMEMBER_DAYS` | Dias sem pedir a senha de novo (`0` = sempre pede) | `30` |
| `ALLOW_BROWSER` | `true` permite entrar pelo navegador só com nome e senha | `false` |

Para pegar o ID de alguém: ligue o **Modo desenvolvedor** em Configurações de Usuário → Avançado, clique com o botão direito na pessoa e escolha **Copiar ID do usuário**.

Depois de mudar o `.env`, rode `docker compose up -d`. Ao trocar a senha, quem já entrou continua liberado até vencer o `REMEMBER_DAYS`; para exigir a senha nova de todos, rode também `docker compose exec app rm -f /data/trusted.json && docker compose restart app`.

**Atualizar para uma versão nova:** `git pull && docker compose up -d --build`

## Problemas comuns

| O que aparece | O que fazer |
|---|---|
| "Client ID ou Client Secret incorretos" (`invalid_client` no log) | Gere outro secret em OAuth2 → Reset Secret, atualize o `.env` e rode `docker compose up -d` |
| "Falta cadastrar um Redirect" | Adicione `https://127.0.0.1` em OAuth2 → Redirects |
| Tela em branco no Discord | Confira o URL Mapping (`/` → seu domínio) e se o domínio abre com HTTPS no navegador |
| "O Discord não confirmou o canal" | Feche e abra a atividade. Se continuar, confira se o token do bot é do mesmo app do Client ID; sem `DISCORD_BOT_TOKEN` essa checagem não é feita |
| O painel admin não lista ninguém | Ligue **Server Members Intent** na aba Bot e adicione o bot ao servidor |
| O amigo não acha a atividade | Ele aceitou o e-mail e ligou o Application Test Mode? O servidor tem menos de 25 membros? |
| "sem áudio" na transmissão | Quem transmite precisa marcar "Compartilhar áudio" (veja acima) |
| `port is already allocated` | Outro programa usa as portas 80/443: veja [docs/PROXY.md](docs/PROXY.md) |
| O container reinicia sem parar | `docker compose logs app`; a causa comum é senha com menos de 12 caracteres |

## Testar no seu computador

Precisa de [Node.js](https://nodejs.org) 20.6+ e do [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/), que cria um endereço HTTPS temporário e gratuito.

```bash
cloudflared tunnel --url http://localhost:3000
```

Ele mostra um endereço como `https://algum-nome.trycloudflare.com`. Use `algum-nome.trycloudflare.com` como `DOMAIN` no `.env` e como *Target* no URL Mapping. Em outro terminal:

```bash
npm install
npm run dev
```

O endereço muda toda vez que o cloudflared reinicia, então serve só para teste.

## Limitações

- O vídeo inteiro passa pelo seu servidor. Cada espectador recebe cada transmissão visível, então 3 transmissões de 4 Mbps para 5 pessoas usam cerca de 60 Mbps de saída.
- Celular só assiste, não transmite.
- Limite de 12 transmissões e 60 espectadores.

## Desenvolvimento

```bash
npm install && npm run build
npm install --no-save playwright   # precisa do Google Chrome instalado
npm test
```

## Licença

[MIT](LICENSE). Projeto independente, sem vínculo com o Discord.
