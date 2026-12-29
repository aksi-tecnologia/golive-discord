#!/usr/bin/env bash
# Publica o Golive no Docker Swarm, atras de um Traefik ja existente.
# Uso: TRAEFIK_NETWORK=minha_rede TRAEFIK_CERTRESOLVER=meu_resolver ./deploy/swarm.sh
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env ] || { echo "ERRO: crie o .env a partir do .env.example." >&2; exit 1; }
: "${TRAEFIK_NETWORK:?informe a rede do Traefik}"
: "${TRAEFIK_CERTRESOLVER:?informe o certresolver do Traefik}"
export TRAEFIK_NETWORK TRAEFIK_CERTRESOLVER
export TRAEFIK_ENTRYPOINT="${TRAEFIK_ENTRYPOINT:-websecure}"
DOMAIN="$(sed -n 's/^DOMAIN=//p' .env | tr -d '\r')"
TAG="$(date +%Y%m%d%H%M%S)"
export DOMAIN TAG
[ -n "$DOMAIN" ] || { echo "ERRO: DOMAIN vazio no .env." >&2; exit 1; }

docker build -t "golive:$TAG" .
docker stack deploy -c deploy/docker-stack.yml golive
echo "Publicado em https://$DOMAIN. Logs: docker service logs -f golive_app"
