# `openclaw-termux-integration`

Zero-dependency toolkit for hosting **OpenClaw** reliably on Android/Termux under **`runit` / `termux-services`** — no Python required and zero duplicated patch code.

## Two Entrypoints, One Package

| Entrypoint | Purpose |
|---|---|
| `bin/openclaw-termux` | Standalone CLI (`prep`, `install`, `patch`, `probe`, `harden`, `upgrade`, `version`) |
| `openclaw.plugin.json` → `dist/index.js` | OpenClaw plugin (`openclaw termux ...`, `termux_mms_send`, optional `termux-sms-channel` + `/eavesdrop`) |

## Prerequisites (once on the phone)

- Android with **Termux**, **Termux:Boot**, and **Termux:API** from F-Droid/GitHub (matching signing keys).
- Open **Termux:Boot** once so Android clears `stopped=true`.
- Disable battery optimization for Termux, Termux:Boot, Termux:API (and Tailscale if used).
- Optional root (`Magisk` `su`) for unattended Doze checks, Always-on VPN checks, and inbound MMS.
- SSH bootstrap: `pkg install openssh`, `passwd` (temporary), `ssh-copy-id -p 8022 <user>@<phone>`, verify key login, then `passwd -d`.

## Install

```bash
# 0. Clone
pkg install -y git nodejs
git clone https://github.com/<owner>/openclaw-termux-integration.git
cd openclaw-termux-integration

# 1. Prep — Termux baseline packages (includes vim, tmux, jq, rsync, curl), runit/sv helpers, boot hooks
./bin/openclaw-termux prep --dry-run
./bin/openclaw-termux prep

# 2. Install & patch OpenClaw, write ~/.openclaw/.env, and run live probes
./bin/openclaw-termux install --dry-run
./bin/openclaw-termux install
#    (Or run substeps individually: patch --dry-run, patch, probe, install env --write, install status)

# 3. Interactive onboarding (writes ~/.openclaw/openclaw.json)
#    Under OPENCLAW_SUPERVISOR_MODE=external, onboard exits into TUI with
#    ECONNREFUSED until the runit service starts in step 4 — that is expected.
openclaw onboard

# 4. Supervisor plugin — validate, install, create runit services, and start
openclaw plugins validate --root . --entry ./dist/index.js
openclaw plugins install --force --accept-capabilities .
openclaw termux setup
openclaw termux start
openclaw termux status

# 5. Harden — audit and safely tighten permissions & shared-loopback controls
./bin/openclaw-termux harden --check
./bin/openclaw-termux harden --apply
```

Reboot the phone and verify both SSH and `http://127.0.0.1:18789/readyz` (`HTTP 200`) return unattended.

## Optional Native SIM SMS/MMS

See [docs/sms.md](./docs/sms.md) for setting up the standalone `termux-sms` companion, `openclaw termux sms setup`, and re-running `harden --check`.

## Development & Verification

```bash
npm test             # Runs all unit & integration suites (node:test)
npm run pack:check   # Verifies strict runtime-only npm pack allowlist
```

## Documentation

- [docs/architecture.md](./docs/architecture.md) — component ownership & runtime safety contracts
- [docs/prep.md](./docs/prep.md) — Termux + `runit`/`sv` substrate
- [docs/install.md](./docs/install.md) — patch engine & live probes
- [docs/plugin.md](./docs/plugin.md) — supervisor plugin & `tmux`-safe upgrades
- [docs/harden.md](./docs/harden.md) — Android shared-loopback lockdown
- [docs/sms.md](./docs/sms.md) — optional native SIM SMS/MMS setup & re-hardening
- [docs/ci.yml.example](./docs/ci.yml.example) — GitHub Actions CI template

## License

MIT — see [LICENSE](./LICENSE).
