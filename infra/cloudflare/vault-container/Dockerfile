FROM vaultwarden/server:1.33.2-alpine

ENV ROCKET_ADDRESS=0.0.0.0 \
    ROCKET_PORT=8080 \
    SIGNUPS_ALLOWED=false \
    INVITATIONS_ALLOWED=true \
    WEBSOCKET_ENABLED=false \
    DATA_FOLDER=/data

COPY entrypoint.sh /usr/local/bin/ouro-vault-entrypoint.sh
RUN chmod +x /usr/local/bin/ouro-vault-entrypoint.sh

EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/ouro-vault-entrypoint.sh"]
