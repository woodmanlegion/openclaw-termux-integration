# `openclaw-termux-integration`

> **READ ALL THE WAY THROUGH — TWICE**, or have an agent walk you through the install. Several Android/Termux steps look broken if you don't expect them, and skipping one Android toggle (like battery optimization or opening Termux:Boot once) breaks unattended reboot.

Zero-dependency toolkit for hosting **OpenClaw** reliably on Android/Termux under **`runit` / `termux-services`** — no Python required and zero duplicated patch code.

## Two Entrypoints, One Package

| Entrypoint | Purpose |
|---|---|
| `bin/openclaw-termux` | Standalone CLI (`prep`, `install`, `patch`, `probe`, `harden`, `upgrade`, `version`) |
| `openclaw.plugin.json` → `dist/index.js` | OpenClaw plugin (`openclaw termux ...`, `termux_mms_send`, optional `termux-sms-channel` + `/eavesdrop`) |

## Prerequisites (once on the phone)

- Android with **Termux**, **Termux:Boot**, and **Termux:API** from F-Droid/GitHub (matching signing keys — never mix with Play Store builds).
- Open **Termux:Boot** once so Android clears `stopped=true`.
- Disable battery optimization ("Allow always running in the background") for **Termux**, **Termux:Boot**, **Termux:API** (and **Tailscale** if used). *(Note: clearing Termux storage silently removes `com.termux` from the exemption list.)*
- Optional root (`Magisk` `su`) for unattended Doze checks, Always-on VPN recovery, and inbound MMS.
- SSH bootstrap: `pkg install openssh`, `passwd` (temporary), `ssh-copy-id -p 8022 <user>@<phone>`, verify key login, then `passwd -d`.

## Install

```bash
# 0. Clone
pkg install -y git nodejs
git clone https://github.com/woodmanlegion/openclaw-termux-integration.git
cd openclaw-termux-integration

# 1. Prep — Termux baseline packages (includes vim, tmux, jq, rsync, curl), runit/sv helpers, boot hooks
#    Add --with-tailscale if running Tailscale Android on LineageOS 24 (multiTUN watchdog)
./bin/openclaw-termux prep --dry-run
./bin/openclaw-termux prep

# 2. Install & patch OpenClaw, write ~/.openclaw/.env, and run live probes
./bin/openclaw-termux install --dry-run
./bin/openclaw-termux install
#    (Or run substeps individually: patch --dry-run, patch, probe, install env --write, install status)

# 3. Interactive onboarding (writes ~/.openclaw/openclaw.json)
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

## What Looks Weird (But Is Expected)

| What you see | Why it's normal / what to do |
|---|---|
| `esbuild` / `protobufjs` install scripts blocked during `npm install` | Expected with `--allow-scripts=openclaw` on npm 12+; OpenClaw runs cleanly without them. |
| `openclaw onboard` (or bare `openclaw`) jumps into `tui` with `ECONNREFUSED 127.0.0.1:18789` | Under `OPENCLAW_SUPERVISOR_MODE=external`, onboarding writes `openclaw.json` and skips starting the Gateway — press Ctrl+C and continue to step 4 (`openclaw termux start`). |
| `openclaw gateway status\|start\|stop\|install` says `Gateway service install not supported on android` | OpenClaw only bundles `systemd`/`launchd`/`schtasks`. Manage the supervised Gateway with **`openclaw termux start\|stop\|restart\|enable\|disable\|status\|logs`**. `stop` matches `systemd` (stays stopped until `start` or reboot); `disable` writes the `runit` `down` file to stay off across reboot. Foreground `openclaw gateway` remains available for live logging/debugging. |
| `openclaw doctor --fix` warns about SQLite snapshot `FICLONE: Permission denied \| EACCES` | Android SELinux/filesystem limitation; use `openclaw termux backup` (`VACUUM INTO` + `PRAGMA integrity_check`) instead. |
| `openclaw plugins registry --refresh` refuses while running | Offline-only command — run `openclaw termux stop`, refresh, then `openclaw termux start`. |
| `harden --check` mentions `root/other-owned protected by 0700 parent` | Older MMS attachments extracted via `cp` under `su` are root-owned; newer `termux-sms` reads by numeric part id so new files are `0600` Termux-UID-owned. |

> **Security note on SMS/MMS:** Sender identity is checked strictly against `allowFrom` / `secondaryFrom`, **but SMS caller ID can be spoofed at the carrier level**. Treat incoming SMS/MMS text and attachments as untrusted input, and keep sensitive actions gated appropriately.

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

## What does ⚙CC mean?

If you spotted **⚙CC** at the end of a pull request here: the gear means a machine helped, and CC is [Claude Code](https://claude.com/claude-code), Anthropic's coding agent. It replaces the longer "Generated with Claude Code" footer. It says how the change was made, not whether it was reviewed or tested.

## License

MIT — see [LICENSE](./LICENSE).
