# `openclaw-termux-integration`

> **Status: In development** (projected integration target for the 4-phase Android/Termux rebuild).
> - **Engineering progress & session journal:** `openclaw-termux-journal` *(private)*

---

## Architectural Goal: One Cohesive Package, Two Entrypoints

`openclaw-termux-integration` is the convergence target uniting the four independently developed and hardware-gated phases into one public-ready package:

1. **Standalone CLI (`bin/openclaw-termux <prep|install|plugin|harden|update|restore>`):**
   - Zero npm dependencies (`bash` for Stage 1 before Node exists; pure Node `node:*` stdlib for Stages 2–4).
   - Runs on a blank Termux installation on Day 0 and survives detached offline OpenClaw upgrades.
2. **OpenClaw Plugin (`openclaw.plugin.json` → `openclaw termux ...`):**
   - Installed via `openclaw plugins install` (offline peer symlink + SQLite provenance record).
   - Exposes `setup | start | stop | restart | status | logs | update | patch | env | doctor | harden` plus optional `sms setup | on | off | tap`.

---

## Component Phases

| Phase | Repository | Responsibility | Current Gate Status |
|---|---|---|---|
| **1** | `openclaw-termux-1-prep` | Pure-bash Termux substrate, package baseline, composable `runit`/`sv` helpers, `sshd:8022` cutover, `Termux:Boot` hooks | **Gate 1 passed on hardware** (2026-12-23) |
| **2** | `openclaw-termux-2-install` | OpenClaw install (`--allow-scripts=openclaw`), audited Android `dist/` patches (`--dry-run` + receipt), post-patch behavioural probes, external-supervisor `.env` | In development (skeleton) |
| **3** | `openclaw-termux-3-plugin` | `openclaw termux` external-supervisor `runit` lifecycle, bounded `gateway.state.lock` stop escalation, `tmux`-safe detached updates, `VACUUM INTO` backup/restore, decoupled optional SMS/MMS + `/eavesdrop` | In development (skeleton) |
| **4** | `openclaw-termux-4-harden` | Android shared-loopback (`127.0.0.1`) threat-model enforcement (`openclaw termux harden`), permission & Doze audits, `node:test` + `npm pack` + `--upstream` CI gates | In development (skeleton) |

---

## Repository Hygiene

This package is designed for eventual cleanroom public release. No real hostnames, tailnet names, LAN addresses, real Android `u0_a*` UIDs, personal email addresses, or phone numbers may enter this repository:

```text
YOUR-HOST.YOUR-TAILNET.ts.net
u0_a000@<phone-host>
+15550000000
```

---

## License

MIT — see [LICENSE](./LICENSE).
