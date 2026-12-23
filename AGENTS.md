# AGENTS.md — `openclaw-termux-integration`

Read `$HOME/projects/agents-md/AGENTS.md` before committing, pushing, or filing issues. Those standing rules win over anything else in this repository.

## Project Context & Repository Role

- **Status:** In development (projected integration of the four phase repositories).
- **Progress & Continuity Journal:** Tracked in the private repository `openclaw-termux-journal`.
- **Component Phases:**
  1. `openclaw-termux-1-prep` — Termux & `runit` substrate (Gate 1 verified 2026-12-23)
  2. `openclaw-termux-2-install` — OpenClaw install, audited Android patches, behavioural probes
  3. `openclaw-termux-3-plugin` — External-supervisor `runit` plugin (`openclaw termux ...`), `tmux`-safe detached updates, `VACUUM INTO` backup/restore, optional SMS/MMS + `/eavesdrop`
  4. `openclaw-termux-4-harden` — Android shared-loopback (`127.0.0.1`) lockdown, permissions, and CI release gates
- **Visibility Lifecycle:** This repository stays **PRIVATE** during active development and integration testing. If and when integration passes full Day-0 wipe-to-hardened-reboot verification, this combined design is the sole target intended for public release (minted cleanly per `agents-md` rules), while the individual phase repositories (`1-prep`..`4-harden`) are renamed with an `archived_` prefix and archived (or deleted).

## Sanitization & Commit Gate (`--upstream` Cleanroom Hygiene)

Enforce full `--upstream` cleanroom hygiene from Commit 0:

1. Never commit secrets, tokens, OAuth URLs, SSH private keys, gateway tokens, webhook secrets, or `openclaw.json` credential sections.
2. Never put real hostnames, Tailscale MagicDNS names, LAN/tailnet device IPs, real Android `u0_a*` UIDs, GitHub account names covered by local `identity.txt`, personal emails, or real phone numbers in code, tests, docs, or commit messages. Use placeholders (`u0_a000@<phone-host>`, `YOUR-HOST.YOUR-TAILNET.ts.net`, `+15550000000`, `<owner>`).
3. Run both scan gates before every commit:
   ```bash
   node "$HOME/projects/agents-md/scripts/scan-secrets.mjs" --path "$HOME/projects/openclaw-termux-integration"
   node "$HOME/projects/agents-md/scripts/scan-secrets.mjs" --path "$HOME/projects/openclaw-termux-integration" --upstream
   ```
4. Stage files explicitly by name (`git add <file>` — never `git add .` or `git add -A`).
5. Zero agent attribution (`Co-Authored-By`, "Generated with", etc.).
6. Within the active `openclaw-termux` project repositories (`1-prep`..`4-harden`, `-integration`, `-journal`), commit and push verified checkpoints proactively so session or folder loss never strands state. Do not touch repositories outside this set without an explicit operator request and confirmation.
