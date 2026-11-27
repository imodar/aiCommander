# Deploying Commander on your own server (systemd, no Docker)

For one VPS (Ubuntu 24.04 LTS recommended, Debian 12 works, or AlmaLinux 8/9 with cPanel/WHM) with a domain such as
`ai.modar.cc`. Three scripts in `deploy/host/` do everything:

| Script | When | Does |
|---|---|---|
| `check.sh` | any time; the other two run it on every run | checks OS, systemd, memory, disk, Node 22.12+, git, Claude Code CLI and sign-ins, outbound HTTPS (GitHub, Anthropic, npm), the two service users, folder owners and modes, the settings file, ports, DNS, firewall, services, local and HTTPS health. Every `[FAIL]` line prints its fix. Changes nothing. |
| `install.sh` | once (safe to run again) | installs Node 22, Claude Code, Caddy; creates the users and folders; builds a release; writes the systemd units and the Caddyfile; asks for the owner password; starts everything; runs the full check |
| `update.sh` | for every update | check, `git pull` of `main` (fast-forward only), build the new release next to the running one, stop, snapshot data and secrets, switch, start, health; on a failed start it switches back to the previous release by itself; full check |

The Docker Compose setup in `docs/DEPLOY.md` remains an alternative. Do not run both on one host.

> **On a cPanel server where everything must live inside one cPanel account** (so that copying or
> transferring the account moves Commander with it), use **account mode** in `deploy/account/`
> instead. See [Account mode](#account-mode-everything-inside-one-cpanel-account) below.

## What runs where

| | |
|---|---|
| `aicommander.service` | Commander (API + web UI) as user `aicommander`, on **127.0.0.1:8787 only** |
| `aicommander-advisor.service` | the advisor runner as user `aicadvisor`: runs only `claude` or `codex`, with its own home and sign-in. Commander reaches it only through the socket `/run/aicommander-advisor/runner.sock` (group `aicsock`) |
| `caddy.service` | HTTPS on 443 (Let's Encrypt certificate, renewed automatically), 80 redirects to 443 |
| `/opt/aicommander/src` | the git checkout `update.sh` pulls (root-owned) |
| `/opt/aicommander/releases/<time>-<commit>` | built releases; `/opt/aicommander/current` points at the running one; the newest 3 are kept |
| `/opt/aicommander/pre-update/<time>` | data + secrets snapshot taken before each update (newest 5 kept) |
| `/etc/aicommander/commander.env` | **your settings** (owner name, password hash, switches). Created once, never overwritten |
| `/etc/aicommander/paths.env`, `deploy.conf` | written by the scripts |
| `/var/lib/aicommander/data` | Commander's data (projects, sessions, approvals, steering). Starts **empty**: no demo data |
| `/var/lib/aicommander/secrets` | `master.key` + encrypted accounts and CLI profiles (back up separately from data) |
| `/var/lib/aicommander/data-backups` | Commander's own scheduled backups |
| `/var/lib/aicadvisor` | the advisor's own Claude/Codex sign-in; Commander cannot read it, and the advisor cannot read Commander's data |

Both service users are system users without a login shell, sudo or docker access. The units run
with `NoNewPrivileges`, a read-only system (`ProtectSystem=strict`), no capabilities, and write access
only to their own folder.

## What you configure outside the server

1. **DNS:** an `A` record `ai.modar.cc -> <server public IPv4>` (and `AAAA` only if the server has IPv6).
2. **Firewall** (provider panel and/or `install.sh --setup-firewall`): inbound **22 (SSH), 80, 443** only.
   Never open 8787. Outbound HTTPS (443) must reach github.com, api.github.com, api.anthropic.com,
   claude.ai, registry.npmjs.org, deb.nodesource.com, and the Ubuntu mirrors.
3. **GitHub read access for the server:** a read-only *deploy key* (below).

## First deploy

As root (or with sudo) on the server:

```sh
# 1. Deploy key, so the server can pull the private repository (read-only).
ssh-keygen -t ed25519 -N "" -C "ai.modar.cc deploy" -f /root/.ssh/aicommander_deploy
cat /root/.ssh/aicommander_deploy.pub
#    Add it at https://github.com/imodar/aiCommander/settings/keys (Add deploy key, no write access).

# 2. Clone main into /opt/aicommander/src.
apt-get update && apt-get install -y git
mkdir -p /opt/aicommander
ssh-keyscan github.com >> /root/.ssh/known_hosts
git clone -c core.sshCommand="ssh -i /root/.ssh/aicommander_deploy -o IdentitiesOnly=yes" \
  git@github.com:imodar/aiCommander.git /opt/aicommander/src

# 3. Install (asks for the owner password, 12+ characters).
bash /opt/aicommander/src/deploy/host/install.sh --domain ai.modar.cc --owner modar --setup-firewall

# 4. Sign the advisor in (prints a link: open it, sign in, paste the code back).
sudo -u aicadvisor -H "$(command -v claude)" auth login --claudeai

# 5. Check again: everything green.
bash /opt/aicommander/src/deploy/host/check.sh
```

Then open `https://ai.modar.cc`, sign in as the owner, and add accounts in the UI:

- **Claude for the orchestrator:** Accounts & Keys, add a Claude account, *Sign in* (the browser
  sign-in runs on the server, the token stays encrypted in `secrets/`), then assign it in Agent Studio.
- **GitHub:** Accounts & Keys, add a GitHub token (fine-grained, the repos you want), then bind each
  project to its repo in Project setup.

Options: `--advisor codex|off`, `--email you@example.com` (Let's Encrypt notices), `--proxy none`
(you run your own HTTPS proxy; see `deploy/host/nginx.conf.example`). A server reachable only over
VPN can set `TLS_MODE="internal"` in `/etc/aicommander/deploy.conf` (Caddy's own CA instead of Let's Encrypt).

## On a cPanel / WHM server (AlmaLinux, CloudLinux)

The same scripts work as root on a cPanel server. They detect cPanel and use `--proxy cpanel`:
no Caddy, because Apache (or LiteSpeed) already holds 80/443. Instead they write an include
for the domain's own vhost (`/etc/apache2/conf.d/userdata/{ssl,std}/2_4/<cpanel user>/<domain>/aicommander.conf`)
that proxies to 127.0.0.1:8787, and AutoSSL keeps the certificate. Node 22 comes from the
`nodejs:22` dnf module. The code, data and services stay outside every cPanel account
(`/opt/aicommander`, `/var/lib/aicommander`), so a cPanel account change or deletion does not touch them.

Before `install.sh`:

1. In cPanel (any account), **Domains > Create A New Domain**: `ai.modar.cc` (the document root is
   only used for AutoSSL checks). Point its DNS A record at the server.
2. **SSL/TLS Status > Run AutoSSL**, until `ai.modar.cc` has a valid certificate.
3. Get a root shell: WHM > **Terminal**, or `su -` over SSH.

Then follow "First deploy" above, without `--setup-firewall` (manage the firewall in WHM: CSF or
firewalld; port 8787 is never reachable from outside because Commander binds to 127.0.0.1).
The check also verifies that Apache has `mod_proxy_http`, `mod_headers` and `mod_rewrite`
(WHM > EasyApache 4) and that SELinux, if enforcing, lets Apache connect to Commander.

## Every update

```sh
sudo bash /opt/aicommander/src/deploy/host/update.sh
```

`--with-tests` also runs the repository's typecheck and tests on the new release before switching.
`--force` rebuilds even when nothing changed. If the new release does not start healthy, the script
switches back by itself and prints the snapshot taken just before, with the restore command. The
switch back does not restore data by itself: if the failed release already changed data in a way the
previous one cannot read, run the printed restore command.

`/etc/caddy/Caddyfile` is rewritten on every install and update. To serve other sites on this server,
install with `--proxy none` and run your own proxy config instead.

## Common tasks

| | |
|---|---|
| status | `bash /opt/aicommander/src/deploy/host/check.sh` |
| logs | `journalctl -u aicommander -f`, `journalctl -u aicommander-advisor -f`, `journalctl -u caddy -f` |
| restart | `systemctl restart aicommander` |
| new owner password | `bash /opt/aicommander/src/deploy/host/install.sh --domain ai.modar.cc --reset-password` |
| settings | edit `/etc/aicommander/commander.env` (e.g. `AICOMMANDER_GITHUB_WRITES=1`), then `systemctl restart aicommander` |
| back up | copy `/var/lib/aicommander/data-backups` and, separately, `/var/lib/aicommander/secrets` off the server |

## Account mode: everything inside one cPanel account

`deploy/account/{check,install,update}.sh` put Commander, Node.js, the Claude Code CLI, the settings,
the data and the secrets in **one folder owned by the cPanel user**, for example `/home2/modarai/aicommander`:

| Folder | Holds |
|---|---|
| `src/` | git checkout of `main` (update.sh pulls here) |
| `releases/`, `current` | built releases; `current` points to the running one |
| `pre-update/` | data + secrets snapshot before each update (5 kept) |
| `tools/` | Node.js (from nodejs.org, checksum verified) and the Claude Code CLI |
| `etc/` | `commander.env` (your settings, never overwritten), `paths.env`, `deploy.conf` |
| `state/` | `data/`, `secrets/` (encrypted tokens and sign-ins), `home/` (CLI home), work folders |

Only three small files live outside, and `install.sh` recreates them: the systemd unit
`aicommander-<user>.service` (runs as the cPanel user on 127.0.0.1:8787), a sudoers rule that lets that user
start/stop only this unit, and the Apache userdata include that proxies `https://<domain>` to Commander.

First deploy:

```bash
# As the cPanel user (SSH):
ssh-keygen -t ed25519 -N "" -f ~/.ssh/aicommander_deploy   # add the .pub as a read-only deploy key on GitHub
mkdir -p ~/aicommander && ssh-keyscan github.com >> ~/.ssh/known_hosts
git clone -c core.sshCommand="ssh -i ~/.ssh/aicommander_deploy -o IdentitiesOnly=yes" \
  git@github.com:imodar/aiCommander.git ~/aicommander/src
# In cPanel: Domains > create ai.modar.cc (document root NOT inside ~/aicommander), then SSL/TLS Status > Run AutoSSL.
# As root (WHM > Terminal, or su -):
bash /home2/modarai/aicommander/src/deploy/account/install.sh --domain ai.modar.cc --owner modar
```

Then open `https://ai.modar.cc`, sign in, add a Claude account on **Accounts & Keys**, and assign it to the
advisor and the orchestrator in **Agent Studio**.

Every update, as the cPanel user (no root): `bash ~/aicommander/src/deploy/account/update.sh`.
It checks first, pulls, builds beside the running release, snapshots, switches, and switches back by itself if
the new release is not healthy.

After moving the account to another server: as root there, run the same `install.sh` once.
New owner password: `install.sh --domain ai.modar.cc --reset-password` as root.

Trade-off: there is no separate advisor user in this mode. Commander runs as the cPanel user, so anything else
running as that user (a website's PHP, for example) could read its files. Keep `~/aicommander` out of every
document root (check.sh fails if it is served) and keep other sites off this account if you can.
