#!/bin/sh
set -eu

mkdir -p /data
# Restore the persistent RSA signing key from Cloudflare Secrets so Vaultwarden JWTs survive container restarts.
if [ -n "${RSA_KEY_PEM:-}" ]; then
  umask 077
  printf '%s\n' "$RSA_KEY_PEM" > /data/rsa_key.pem
fi

exec /start.sh
