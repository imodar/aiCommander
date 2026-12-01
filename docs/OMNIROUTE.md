# OmniRoute: free models for Commander

[OmniRoute](https://github.com/cheaper-inference/OmniRoute) (MIT) is an AI gateway: one local
address in front of many model providers, with automatic fallback when one is down or out of
quota. Commander uses it for one thing: **free models**. Claude Code runs against OmniRoute's
Anthropic-compatible endpoint, so an agent, the orchestrator or a team member can work on free
models with the same tools as on Claude.

Commander stays a command center: OmniRoute is a separate service on the same server, and
Commander adds no AI call of its own in between.

## What the server scripts do

`deploy/account/install.sh` and `update.sh` (cPanel account mode) handle everything:

| Piece | Where |
| --- | --- |
| OmniRoute program (pinned version, about 3 GB) | `~/aicommander/tools/omniroute-<version>`, linked as `tools/omniroute` |
| Its data (OmniRoute's own SQLite file, logs) | `~/aicommander/state/omniroute` |
| Its settings and dashboard password | `~/aicommander/etc/omniroute.env` (mode 600) |
| Commander's key to it | `~/aicommander/state/secrets/omniroute-api-key` (mode 600) |
| Service | `aicommander-omniroute-<account>.service`, `127.0.0.1:20128` only |

Everything stays inside the account, so copying the account still moves all of it.

On every install and update, `deploy/account/omniroute-setup.mjs` puts back these safety rules,
even if someone changed them in the dashboard:

- **Loopback only, key required**: OmniRoute listens on `127.0.0.1`, `REQUIRE_API_KEY=true`,
  its SOCKS5 proxy is off. Nothing is reachable from the internet.
- **Official API keys only**: every provider that is not an API-key or local provider is
  blocked: subscription sign-ins (Claude, ChatGPT/Codex, Copilot, Cursor and others),
  web-cookie scrapers, keyless providers, cloud agents and upstream proxies. Using a
  subscription through a proxy can break that provider's terms, so it is never allowed here.
- **Free only**: paid models are hidden (`hidePaidModels`), providers OmniRoute marks
  `tos: avoid` are excluded, and Commander's key has a spend cap of **$0.01 a day**, so a paid
  model that slipped through stops at once.
- Commander's default model is `auto/coding:free`: OmniRoute picks the best free coding model
  among the providers you connected, and fails (instead of paying) when none is left.

## First time on the server

1. Update as usual (as `modarai`): `bash ~/aicommander/src/deploy/account/update.sh`.
   It downloads OmniRoute once (a few minutes).
2. Once, as root, so the OmniRoute service and its restart rule exist:
   `bash /home2/modarai/aicommander/src/deploy/account/install.sh --domain ai.modar.cc`
   (safe to run again; it keeps data, secrets and settings).
3. Check: `bash ~/aicommander/src/deploy/account/check.sh` shows an "OmniRoute" section.

## Add free providers (the only manual step)

OmniRoute starts with no provider, so free routes answer "no executable targets" until you add
at least one free API key. Add them in Commander: **Accounts & Keys > OmniRoute (free models) >
Free provider keys in OmniRoute**. Pick the provider, paste the key, "Add to OmniRoute".
Commander signs in to OmniRoute on loopback (with the password in `etc/omniroute.env`), adds the
key, tests it, and drops it again if the provider refuses it. The key is never shown again.

Only these free, official API-key providers can be added there:

| Provider | Where to get the key | Notes |
| --- | --- | --- |
| Google AI Studio (Gemini) | aistudio.google.com/apikey | free tier while no billing is set up on the Google project |
| Groq | console.groq.com/keys | free tier, hard rate limits, no card |
| Cerebras | cloud.cerebras.ai | free tier; do not add a card |
| Mistral (La Plateforme) | console.mistral.ai | free "Experiment" plan |
| NVIDIA NIM | build.nvidia.com | free developer credits |
| OpenRouter free models | openrouter.ai/keys | only `:free` models are used here |

Never add a payment method to an account whose key you put in OmniRoute: the free-only
filters work on OmniRoute's catalog, and a provider with a card on file can still bill.

OmniRoute's own dashboard (usage, quotas, routing) is optional. It listens on the server's
loopback only; to look at it, open an SSH tunnel from your computer
(`ssh -L 20128:127.0.0.1:20128 modarai@ai.modar.cc`), then <http://127.0.0.1:20128>. Password:
`grep INITIAL_PASSWORD ~/aicommander/etc/omniroute.env`. If you change it there, put the new
one in that file too, so Commander and updates can still sign in.

## Use it in Commander

- **Accounts & Keys** shows "OmniRoute on this server (free models)" by itself once the key
  exists. It is read only.
- **Agent Studio / Providers**: choose "Free models through OmniRoute (Claude Code)" for the
  advisor, the orchestrator or a worker; "Test connection" lists the free routes.
- **Team**: add a member with the OmniRoute account. Its tasks run on this server's folders
  only (the key never leaves the server).

## Trouble

| Symptom | Fix |
| --- | --- |
| "no executable targets" / model not found | No free provider is connected yet, or all are out of quota: add a key in the dashboard. |
| check.sh: OmniRoute is not set up as a service | Run install.sh once as root (step 2 above). |
| update.sh: free-only setup did not finish, sign-in failed | The dashboard password changed: put it in `INITIAL_PASSWORD` in `etc/omniroute.env`, then `update.sh --force`. |
| Commander's OmniRoute key answered 401 | `update.sh --force` creates a new key. |
| Logs | as root: `journalctl -u aicommander-omniroute-modarai -n 80` |

To remove OmniRoute: as root `systemctl disable --now aicommander-omniroute-modarai`, then
delete `tools/omniroute*`, `state/omniroute`, `etc/omniroute.env` and
`state/secrets/omniroute-api-key`. Commander keeps working without it.
