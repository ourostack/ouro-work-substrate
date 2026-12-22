# vault.ouro.bot host

Vaultwarden for `vault.ouro.bot` runs on ouroboros-host in Docker, inside its own Colima VM `ouro-vault`. Cloudflare Tunnel `ouro-vault` (`ad3998b3-…`) carries traffic to it; `cloudflared` runs as a container beside Vaultwarden and Postgres 17. Every agent reads its credentials from this server, so when it is down, agents lose their credentials and runtime config.

What keeps it up:

- **Its own VM.** Other jobs use other Colima profiles (`ouroprobe` is started and stopped by probe runs). Don't put anything else in `ouro-vault`, and don't move the vault into a shared VM.
- **`bot.ouro.vault-vm`**, a launchd job that runs `colima start ouro-vault` at login and every 5 minutes. `colima start` does nothing when the VM is running. After a reboot or a stop, the VM and the containers (`restart: unless-stopped`) are back in about 4 minutes.
- **`bot.ouro.vault-backup`**, which dumps Postgres nightly at 03:15 into `~/ouro-vault-stack/backups/`. It keeps a dump only if `pg_dump` wrote bytes, and it prunes dumps older than 14 days only after a good one. It then copies the dump to `aris-mac-mini:ouro-vault-backups/`, checks the sha256 and logs `offhost ok` or `offhost FAILED` in `backups/bot.ouro.vault-backup.log`.
- **`ouro-v2 doctor --all`'s infra lines** (`vault`, `vault-backup` and `vault-backup-offhost`), which a launchd job on ouroboros-host (`bot.ouro.doctor`) runs every 15 minutes and tells Slugger about once when any turns red: the vault stops answering `https://vault.ouro.bot/alive`, the newest dump is empty or more than 26 hours old, or the last good copy to the mini (`backups/offhost-ok`) is. The entries live under `infra` in `~/.ouro-cli/fleet.json`.

## Install or repair

Secrets live only in `~/ouro-vault-stack/.env` (`VAULT_PG_PASSWORD`, `VAULT_ADMIN_TOKEN`, `CLOUDFLARE_TUNNEL_TOKEN`), and `rsa_key.pem` lives in `~/ouro-vault-stack/data/`. Never copy either into the repo, logs or chat.

```bash
infra/vault-host/install.sh                         # copies compose + backup script, loads both launchd jobs; safe to rerun
cd ~/ouro-vault-stack && DOCKER_CONTEXT=colima-ouro-vault docker-compose up -d
curl -sI https://vault.ouro.bot | head -1           # HTTP/2 200
```

## When vault.ouro.bot fails

- **530 with `error code: 1033`** means the tunnel has no connector. Run `colima list`: if `ouro-vault` is not Running, run `launchctl kickstart gui/$(id -u)/bot.ouro.vault-vm` and wait about 4 minutes. Its log is `~/ouro-vault-stack/backups/bot.ouro.vault-vm.log`. `cloudflared tunnel info ouro-vault` lists live connectors.
- **502**: the tunnel is up but Vaultwarden isn't. Check `docker --context colima-ouro-vault ps` and `docker --context colima-ouro-vault logs ouro-vaultwarden`.
- **Restore**: `docker --context colima-ouro-vault exec -i ouro-vault-db pg_restore --clean --no-owner --no-acl -U vaultwarden -d vaultwarden < <dump>`. Use the newest non-empty dump in `~/ouro-vault-stack/backups/`, or on the mini in `~/ouro-vault-backups/` if this host's disk is gone.

## History

- 2026-12-10: moved off Azure onto this host, in the shared `ouroprobe` VM, with containers started by hand.
- 2026-12-12 16:44 PST: the host rebooted. Nothing started Colima again, so the vault answered 530 until 2026-12-18 13:46 UTC, about 5.5 days. During that time the backup job wrote 0-byte dumps, and the 14-day prune would soon have deleted the last good ones. Fixed by giving the vault its own VM, the boot job, the safe backup script and the Slugger alerts above.
