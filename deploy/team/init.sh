#!/usr/bin/env bash
# Prepares deploy/team/.env for docker compose: copies .env.example and
# fills KAELVIK_SERVER_ADMIN_TOKEN with a random value.
set -euo pipefail
cd "$(dirname "$0")"

if [ -f .env ]; then
  echo ".env already exists — not touching it." >&2
  exit 0
fi

token="$(openssl rand -hex 20 2>/dev/null || head -c 40 /dev/urandom | od -An -tx1 | tr -d ' \n')"
sed "s/^KAELVIK_SERVER_ADMIN_TOKEN=.*/KAELVIK_SERVER_ADMIN_TOKEN=$token/" .env.example > .env
chmod 600 .env
echo "Wrote .env with a fresh administrator token."
echo "Fill in the model and sign-in settings, then: docker compose up -d --build"
