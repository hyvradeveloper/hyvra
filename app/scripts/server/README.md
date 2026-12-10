# Server: the Hyvra app (API + worker) on hyvra-box

The API (`src/bin/server.ts`) and the worker (`src/bin/worker.ts`) run under systemd with a pinned Bun, behind Caddy
for `api.get-hyvra.com`. Postgres and Redis run on the same box (127.0.0.1). The release runner deploys through the
root-owned wrapper `hyvra-deploy-release`, which calls the pinned copy of `deploy.sh --local`
(docs/runner/OPS.md in the private docs).

| File                   | What                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provision.sh`         | once, as root on the box: users, `/opt/hyvra`, Bun 1.4.5 (checksum-verified), database, `/etc/hyvra/*.env`, units (not enabled), Caddy site staged                                          |
| `deploy.sh`            | `--local --repo <git dir> --ref <sha>`: release dir, capped build, config check, migrate, restart, health by content, automatic return to the previous release; `--local --check` read-only |
| `systemd/`             | `hyvra-api`, `hyvra-worker` (part of `hyvra.target`), `hyvra-migrate` (oneshot), `hyvra-backup` + timer                                                                                     |
| `env.example`          | the two env files the units read; `#OWNER NAME=` lines are filled by the owner only                                                                                                         |
| `Caddyfile`            | the API site, staged as `/etc/caddy/hyvra-api.caddy` until DNS points at the box                                                                                                            |
| `backup.sh`            | `/usr/local/sbin/hyvra-backup`: nightly `pg_dump` to `/opt/hyvra/backups`, 14 kept                                                                                                          |
| `deploy-local.test.sh` | deploy.sh against a fake root (ci-local job `guard`)                                                                                                                                        |

## Layout on the box

- Users: `hyvra` (builds, migrations, owns the release dirs), `hyvra-api`, `hyvra-worker` (services, nologin).
- `/opt/hyvra/releases/<UTC time>-<sha12>` (0755, files 0644), `/opt/hyvra/current` -> the live one, with
  `REVISION` (the sha the runner reads) and `release.env` (`APP_VERSION=<sha>`, so `/health` names the running commit).
- `/etc/hyvra/db.env` (made by provision.sh, password never printed), `api.env`, `worker.env`: root 0600 (systemd
  reads them as root). Order, a later file wins: db.env, api.env (api and worker), worker.env (worker only), `rehearsal.env` if
  present, `release.env`. The migrate unit reads db.env, `rehearsal.env` and `release.env` only (no key reaches it).
- `/etc/hyvra/worker-keystore.env` (root 0600, owner-made, optional): `HL_REWARDS_KEYSTORE_PASSWORD` for the
  HyperCore rewards keystore, loaded by `hyvra-worker.service` only. The worker restarts after any exit
  (`Restart=always`) and a startup failure exits 1; `deploy.sh --local --check` fails while it is not active.
- The token bot (app/scripts/token-ca) writes `HYVR_TOKEN_ADDRESS` into `/etc/hyvra/api.env`, restarts
  `hyvra-api.service` and waits for `http://127.0.0.1:8080/health`; keep PORT=8080. The worker picks the address up at
  its next restart (`systemctl restart hyvra-worker`).

## Deploy and health

deploy.sh refuses unless `HYVRA_ALLOW_REAL_DEPLOY=1` and the file named by `HYVRA_ALLOW_FILE` exists. It stages the
commit, builds inside `systemd-run -p MemoryMax=1200M`, loads every service's environment through `src/config.ts`
(names of bad variables only, never values) as `hyvra-api` (the release's code never runs as root), checks that every
service user can read the release, installs the units and `hyvra-backup` from the pinned copy next to the runner's
deploy.sh (`/usr/local/lib/hyvra-release/{provision.sh,backup.sh,systemd/}`, never from the release tree), migrates,
then restarts api and worker one by one. The API is healthy only when `/health` answers 200 with `ok: true`,
`version` equal to the deployed sha and `chainId` equal to `CHAIN_ID`; the worker when it stays up without a restart
for 20 s. A failure after the switch puts the previous release back (exit 1); a failure before it changes nothing
(exit 75: the runner retries). Migrations are never reversed.

## Rehearsal state (before the mainnet contracts and the owner's secrets)

`provision.sh --rehearsal-on` writes `/etc/hyvra/rehearsal.env` (`NODE_ENV=development`). With it, deploy.sh accepts
the `#OWNER` lines and a missing deployment record, and the app boots in its not-deployed-yet state (no contract
addresses: nothing indexed, no keys: nothing signed). The production config needs `PIMLICO_API_KEY` and
`WEBAUTHN_VALIDATOR_ADDRESS` and refuses to boot without them. Before the real deploy: fill every `#OWNER` line,
put the deployment record `99901.json` in `/var/lib/hyvra-release/deployments`, run `provision.sh --rehearsal-off`.
The runner's arming refuses while `rehearsal.env` exists.

## Hand deploy (root, first release or a rehearsal)

```
touch /root/hyvra-hand-deploy.ok
HYVRA_ALLOW_REAL_DEPLOY=1 HYVRA_ALLOW_FILE=/root/hyvra-hand-deploy.ok HYVRA_DEPLOYMENTS_SRC=/var/lib/hyvra-release/deployments \
  /usr/local/lib/hyvra-release/deploy.sh --local --repo /var/lib/hyvra-release/backend --ref <40-hex sha>
rm -f /root/hyvra-hand-deploy.ok
```
After that the runner and `hyvra-deploy` take over (they need a running revision).

## DNS and Caddy

Add `A api.get-hyvra.com -> <the box's public IPv4>` (DNS only, no proxy), wait until it resolves, then
`bash /usr/local/lib/hyvra-release/provision.sh --enable-caddy` (the pinned root-owned copy installed with the
runner: root never runs a script from the release tree, which the build user owns).

## Card country database (F12)

`provision.sh` installs DB-IP's IP to Country Lite (CC BY 4.0, one pinned month, sha256 checked) at
`/var/lib/hyvra-geoip/dbip-country-lite.mmdb`; the API resolves the client's country from it (no Cloudflare in front).
Missing or older than 75 days: `/health` says `geofence: "off"`, deploy.sh warns, and production refuses every card
order. On a box provisioned before this, or to take a new month (new `GEOIP_URL` and `GEOIP_SHA256` in provision.sh,
then reinstall the runner): `bash /usr/local/lib/hyvra-release/provision.sh --geoip`.

## Backups

`systemctl enable --now hyvra-backup.timer` once there is data (installed disabled). Restore:
`runuser -u postgres -- pg_restore --clean --if-exists -d hyvra /opt/hyvra/backups/<file>.dump`.
