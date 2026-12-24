# vault.ouro.bot host

Vaultwarden for `vault.ouro.bot` runs on ouroboros-host in Docker, inside its own Colima VM `ouro-vault`. Cloudflare Tunnel `ouro-vault` (`ad3998b3-…`) carries traffic to it; `cloudflared` runs as a container beside Vaultwarden and Postgres 17. Every agent reads its credentials from this server, so when it is down, agents lose their credentials and runtime config.

What keeps it up:

- **Its own VM.** Other jobs use other Colima profiles (`ouroprobe` is started and stopped by probe runs). Don't put anything else in `ouro-vault`, and don't move the vault into a shared VM.
- **`bot.ouro.vault-vm`**, a launchd job that runs `vault.sh tick` at login and every 5 minutes. It starts the VM if it's down, restarts it if it runs but its Docker can't be reached for at least a minute, and asks both sides when their database went live. If this Mac's is the newest, it serves; the side that isn't the newest stops. It never starts sanctuary's vault. If sanctuary can't be asked, it goes by whether Cloudflare lists sanctuary's connector, so if sanctuary served while this Mac was off and is off itself when this Mac boots, this Mac serves its older vault and logs a warning. When sanctuary is back, `status` lists what the older side has that the newer one lacks. To stop the vault on purpose, unload this job first.
- **A second copy on sanctuary**, so the vault outlives this Mac. `bot.ouro.vault-copy` runs `vault.sh copy` every 15 minutes, and sanctuary serves nobody until someone moves the vault there. Sanctuary is in the same house as the Mac mini, so this doesn't cover the house losing power or network.
- **`bot.ouro.vault-backup`**, which dumps Postgres nightly at 03:15 into `~/ouro-vault-stack/backups/`. It dumps the side with the newest vault, keeps a dump only if that vault has users and `pg_dump` succeeded, and it prunes dumps older than 14 days only after a good one. It then copies the dump to `aris-mac-mini:ouro-vault-backups/`, checks the sha256 and logs `offhost ok` or `offhost FAILED` in `backups/bot.ouro.vault-backup.log`.
- **`ouro-v2 doctor --all`'s infra lines** (`vault`, `vault-backup`, `vault-backup-offhost`, `vault-second-copy` and `vault-set-aside`), which a launchd job on ouroboros-host (`bot.ouro.doctor`) runs every 15 minutes and tells Slugger about once when any turns red: the vault stops answering `https://vault.ouro.bot/alive`, the newest dump is empty or more than 26 hours old, or the last good copy to the mini (`backups/offhost-ok`) is; sanctuary's copy (`backups/second-copy-ok`) is more than an hour old; or entries are set aside, or that hasn't been checked for an hour (`backups/nothing-set-aside`). The entries live under `infra` in `~/.ouro-cli/fleet.json`.

## Install or repair

Secrets live only in `~/ouro-vault-stack/.env` (`VAULT_PG_PASSWORD`, `VAULT_ADMIN_TOKEN`, `CLOUDFLARE_TUNNEL_TOKEN`), and `rsa_key.pem` lives in `~/ouro-vault-stack/data/`. Never copy either into the repo, logs or chat. Sanctuary holds them too: `rsa_key.pem` in its `data/`, and the values from `.env` in Docker's own files, readable by root there.

To sign in by hand, use the agents' own client (`src/repertoire/bitwarden-native.ts` in ourostack/ouroboros), not `bw`: `bw` 2026.3.0 fails to sign in to this Vaultwarden version with a new account, and no agent has used it here since 2026-11-12.

Don't run `docker-compose up` by hand: it starts the vault on a side that may not have the newest one. On a rebuilt Mac, `install.sh` starts an empty database. If sanctuary has a copy, run `serve` there, then `vault.sh to ouroboros-host`. Otherwise restore a dump (below).

```bash
infra/vault-host/install.sh                         # both machines and the three launchd jobs; safe to rerun, never moves the vault
~/ouro-vault-stack/vault.sh status
curl -sI https://vault.ouro.bot | head -1           # HTTP/2 200
```

## Move it to sanctuary, or back

`~/ouro-vault-stack/vault.sh status` shows which side serves, the age of the last copy and anything written on one side only.

- **ouroboros-host is up:** `~/ouro-vault-stack/vault.sh to sanctuary`. To bring it back, `vault.sh to ouroboros-host`. Every write is carried over. The vault can't be reached while the last copy loads. If a step fails, the side that served before serves again.
- **ouroboros-host is dead:** `ssh sanctuary /mnt/cache/appdata/ouro-vault/vault.sh serve`. It serves the last copy, so up to about 15 minutes of writes can be missing. When that Mac comes back, its vault is the older one, so it stops itself within about 5 minutes.
- **Sanctuary is dead while it serves:** `~/ouro-vault-stack/vault.sh serve`. When sanctuary comes back, its vault is the older one, and this Mac stops it within about 5 minutes. Run this even if the 5-minute job already made this Mac serve: without it, sanctuary's vault still counts as the newest, and its return sets aside everything written here meanwhile.
- **Written on both sides:** `status` lists the entries set aside: written on the older side after the two parted, and missing from the newest. Doctor's `vault-set-aside` line stays red, and `to` refuses to move, until they're settled. The agent that owns the vault adds the ones worth keeping through the side that serves, then runs `vault.sh settle "what it chose and why"`, which records that in `backups/settled.log` for the entries `status` last showed. They stay in the replaced database `was_<time>`. An entry written in the second a copy was taken, then edited where the vault serves, can be listed too; settle it. Deleted entries, and changes to anything but entries, aren't listed, so a green line doesn't cover them. Nothing is thrown away: each move keeps the database it replaced as `was_<time>`.

How it avoids losing a write: a copy always loads into a new database, and `serve` renames it into place in one transaction. `to` serves exactly the copy it just took. `serve` on its own takes the newest copy only if that copy was taken after its own database last went live, and refuses while the other side still answers. A side writes down that it goes live before its connector starts, and the side that wrote that last is the one the 5-minute job keeps.

## When vault.ouro.bot fails

- **530 with `error code: 1033`** means the tunnel has no connector. The 5-minute job fixes that by itself, whether the VM is down or `colima list` calls it Running while its network on this Mac is dead (Lima's `usernet` process carries it, one for all Colima profiles; `colima start` then only answers "already running"). Give it 10 minutes, or run it now with `launchctl kickstart gui/$(id -u)/bot.ouro.vault-vm`: that takes about 2 minutes. Its log is `~/ouro-vault-stack/backups/bot.ouro.vault-vm.log`. `cloudflared tunnel info ouro-vault` lists live connectors.
- **502**: the tunnel is up but Vaultwarden isn't. Check `docker --context colima-ouro-vault ps` and `docker --context colima-ouro-vault logs ouro-vaultwarden`.
- **Restore**: `docker --context colima-ouro-vault exec -i ouro-vault-db pg_restore --clean --no-owner --no-acl -U vaultwarden -d vaultwarden < <dump>`. Use the newest dump in `~/ouro-vault-stack/backups/`, or on the mini in `~/ouro-vault-backups/` if this host's disk is gone. Then run `~/ouro-vault-stack/vault.sh resume newest`, or an older vault on sanctuary counts as the newer one.
- **A new database password**: Postgres reads `VAULT_PG_PASSWORD` only when it first creates its data. After changing it, run `ALTER ROLE vaultwarden PASSWORD …` on both sides, then recreate Vaultwarden.

## History

- 2026-12-10: moved off Azure onto this host, in the shared `ouroprobe` VM, with containers started by hand.
- 2026-12-12 16:44 PST: the host rebooted. Nothing started Colima again, so the vault answered 530 until 2026-12-18 13:46 UTC, about 5.5 days. During that time the backup job wrote 0-byte dumps, and the 14-day prune would soon have deleted the last good ones. Fixed by giving the vault its own VM, the boot job, the safe backup script and the Slugger alerts above.
- 2026-12-22: second copy installed on sanctuary and drilled on the real machines. A move and the move back left the vault unreachable for 5.0 s and 4.3 s. With this Mac's three containers stopped, sanctuary answered 3.8 s later, most of it `serve`; a real failure also takes however long somebody needs to notice and run it. Every entry matched afterwards.
- 2026-12-24: Lima's `usernet` process ended at 12:50:50 UTC, and the vault answered 530 until 13:01:46, when the VM was restarted by hand: the 5-minute job couldn't repair a VM that still ran. Now it does. What ended the process isn't known.
