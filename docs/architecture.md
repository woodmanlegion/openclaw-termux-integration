# Architecture — Single-Owner Integrated Package

`openclaw-termux-integration` provides a zero-dependency toolkit for running OpenClaw on Android/Termux with **two entrypoints** and **zero duplicated patch files**:

1. **Standalone CLI entrypoint:** `bin/openclaw-termux` (`prep | install | patch | probe | harden | upgrade | version`)
2. **OpenClaw plugin entrypoint:** `openclaw.plugin.json` → `dist/index.js` (`openclaw termux ...`, `termux_mms_send`, optional `termux-sms-channel` + `/eavesdrop`)

## Component Ownership

- **Prep (`bin/openclaw-termux-1-prep` + `lib/sv-helpers.sh`):** Pure `bash` Termux + `runit`/`sv` substrate, independent of OpenClaw so it stays reusable for peripheral/MCP phone topologies.
- **Installer & patch engine (`bin/openclaw-termux-install` + `lib/{dist-walk,patch-engine,probes,version}.js` + `patches/*.js`):** Sole owner of Android compatibility patches, `.openclaw-termux-patches.json` receipt, `.env` defaults, and live probes.
- **Supervisor & SMS plugin (`dist/*`, `bin/openclaw-termux-upgrade`, `bin/termux-sms-channel-handler`, `eavesdrop/viewer.html`):** Delegates patching/probing to `bin/openclaw-termux-install` (via `OPENCLAW_TERMUX_INSTALL_BIN`, repo-relative `../bin/openclaw-termux-install`, or `~/.local/bin/openclaw-termux-install`). Runs `<100ms` receipt self-heal in `$SVDIR/openclaw/run`, bounded `stop`/`restart`, `tmux`-guarded detached upgrades with `VACUUM INTO` backups, and un-pruned durable staging for the SMS webhook handler (`~/.local/libexec/openclaw-termux/handler/`).
- **Hardening CLI (`bin/openclaw-termux-harden` + `lib/{harden,doctor-warnings}.js`):** Android shared-loopback (`127.0.0.1`) audit and safe `--apply` permission fixer (`0700` dirs / `0600` files, never breaking directory execute bits, UID-safe for root-owned `mms-receive` files, count-only reporting without sender-number folder names).
- **Shared `lib/version.js`:** Single canonical module combining version comparison, `newestVersion`, channel-tag resolution, `npm >= 12` `--allow-scripts=openclaw` detection, and CLI usage (`compare` / `newest`).

## Key Runtime Safety Notes

- OpenClaw `2026.12.20` requires `--accept-capabilities` on plugin installs and restricts native inbound media staging to `getMediaDir()` (`~/.openclaw/media/`), so `dist/runtime-setter.js` stages inbound MMS images into `~/.openclaw/media/inbound-termux-sms/` (`0700` dir / `0600` file) and `dist/outbound.js` permits that root in `defaultRoots`.
- Always redirect `</dev/null` on Android root Binder calls (`su -c "settings..."`, `cmd`, `dumpsys`).
- Never place backups or temporary files inside `~/.termux/boot/` or `$SVDIR/`.
- Never run detached upgrades outside `tmux` from non-interactive shells.
