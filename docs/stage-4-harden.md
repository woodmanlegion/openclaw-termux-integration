# Stage 4 (`openclaw-termux-4-harden`) — Shared-Loopback Lockdown & Release Gates

Audits and narrowly enforces the Android/Termux security posture:

1. **Gateway Loopback & Token Auth:** `gateway.mode=local`, `gateway.bind=loopback`, `gateway.auth.mode=token` with strong token or `${ENV}` reference.
2. **Android Shared-Loopback SMS/MMS & `/eavesdrop` Controls:**
   - Mandatory `inboundSecret` (`>=16` chars or `${ENV}` ref) for `/termux-sms-channel/inbound` (`timingSafeEqual` SHA-256 verification lives in Phase 3's `runtime-setter.js`).
   - Non-empty E.164 `allowFrom`.
   - Default-off `/eavesdrop` (`404` when `eavesdropToken` is unset) or strong token/ref.
   - Scoped `sendRoots` (rejects `/`, `/sdcard`, `/storage/emulated/0`).
   - Skipped cleanly when `termux-sms-channel` is not configured (re-run after optional Phase 5 SMS setup).
3. **Filesystem Permissions (`0700` dirs / `0600` files):** `~/.ssh`, `authorized_keys`, `~/.openclaw*`, `openclaw.json`, `.env`, `backups/`, `*.tar.gz`, `~/.local/state/openclaw-termux/`, `*.typescript`, `*.log`. `--apply` repairs modes without stripping directory execute bits.
4. **Boot & Service Hygiene:** Zero stray `.bak-*` files inside `~/.termux/boot/` or `$SVDIR/`.
5. **SSH & Password Retirement:** `runsv`-supervised `sshd` running, `~/.termux_authinfo` absent.
6. **Runtime & Patch Integrity:** Phase 2 `.openclaw-termux-patches.json` receipt fresh and `.env` carries `OPENCLAW_SUPERVISOR_MODE=external` + `OPENCLAW_SERVICE_REPAIR_POLICY=external`.
7. **Android Resilience:** `logcat-persist` `-r`/`-n` rotation, `com.termux.boot` `stopped=false`, and Doze exemptions (always with stdin ignored so Binder calls never fail).

## Gate 4 Acceptance Criteria

- [ ] `npm test`, `npm pack --dry-run`, and `scan-secrets.mjs --upstream` pass cleanly.
- [ ] `openclaw-termux-harden --check` passes on hardware with `0` findings.
- [ ] Full unattended phone reboot brings both `sshd:8022` and `runit`-supervised OpenClaw Gateway back to `/readyz 200`, and `openclaw-termux-harden --check` still passes `0` findings after reboot.
