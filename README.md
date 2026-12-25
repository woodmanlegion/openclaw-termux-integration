# `openclaw-termux-integration`

> **Status: Integration candidate (Stages 1–4 + optional Stage 5 SMS/MMS verified on Android/Termux hardware)**

Unified, zero-dependency, cleanroom toolkit for hosting **OpenClaw** reliably on Android/Termux under **`runit` / `termux-services`**, with no Python required and zero duplicated patch code.

## Two Entrypoints, One Package

| Entrypoint | Purpose |
|---|---|
| `bin/openclaw-termux` | Standalone CLI (`prep`, `install`, `patch`, `probe`, `harden`, `upgrade`, `version`) |
| `openclaw.plugin.json` → `dist/index.js` | OpenClaw plugin (`openclaw termux ...`, `termux_mms_send`, optional `termux-sms-channel` + `/eavesdrop`) |

## Quick Start

```bash
# Stage 1 — Termux packages, runit/sv helpers, boot hooks (pure bash)
./bin/openclaw-termux prep

# Stage 2 — Install OpenClaw, apply Android compatibility patches, run live probes
./bin/openclaw-termux install --dry-run
./bin/openclaw-termux install patch
./bin/openclaw-termux install probe

# Stage 3 — Validate and install plugin (add --accept-capabilities on 2026.12.20+)
openclaw plugins validate --root . --entry ./dist/index.js
openclaw plugins install --force --accept-capabilities .
openclaw termux setup
openclaw termux start

# Stage 4 — Audit and safely tighten permissions / shared-loopback controls
./bin/openclaw-termux harden --check
./bin/openclaw-termux harden --apply
```

## Development & Verification

```bash
npm test             # Runs all unit & integration suites (node:test)
npm run pack:check   # Verifies strict runtime-only npm pack allowlist
```

## Documentation

- [docs/architecture.md](./docs/architecture.md) — unified architecture & single-owner contracts
- [docs/stage-1-prep.md](./docs/stage-1-prep.md) — Termux + `runit`/`sv` substrate
- [docs/stage-2-install.md](./docs/stage-2-install.md) — patch engine & live probes
- [docs/stage-3-plugin.md](./docs/stage-3-plugin.md) — supervisor plugin & `tmux`-safe upgrades
- [docs/stage-4-harden.md](./docs/stage-4-harden.md) — Android shared-loopback lockdown
- [docs/stage-5-sms.md](./docs/stage-5-sms.md) — optional native SIM SMS/MMS setup & re-hardening
- [docs/ci.yml.example](./docs/ci.yml.example) — GitHub Actions CI template

## License

MIT — see [LICENSE](./LICENSE).
