# Usar um proxy que já existe

O `docker-compose.yml` sobe um Caddy nas portas 80 e 443. Se elas já estão ocupadas, publique só o app pelo proxy que você tem. O proxy precisa aceitar **WebSocket** e repassar o cabeçalho `X-Forwarded-For`.

## Traefik v3 com Docker Swarm

Descubra o nome da rede e do *certresolver* do seu Traefik e rode, na pasta do projeto, em um nó manager:

```bash
TRAEFIK_NETWORK=minha_rede TRAEFIK_CERTRESOLVER=meu_resolver ./deploy/swarm.sh
```

O entrypoint padrão é `websecure`; para outro, acrescente `TRAEFIK_ENTRYPOINT=nome`. Mantenha uma réplica só, porque as sessões ficam na memória. A imagem é construída no próprio nó; em um cluster com vários nós, envie-a para um registry.

## Nginx, Caddy ou outro

Crie um `docker-compose.override.yml` que publica o app só no próprio servidor:

```yaml
services:
  app:
    ports:
      - "127.0.0.1:3000:3000"
```

Suba apenas o app, sem o Caddy:

```bash
docker compose up -d --build app
```

E aponte o proxy para `http://127.0.0.1:3000`. Exemplo de Nginx, dentro do `server` que já tem HTTPS:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 1h;
}
```
