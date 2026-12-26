# External-Supervisor Plugin, Detached Upgrades & Optional SMS (`plugin`)

## Architecture (Single-Owner — Zero Patch Duplication)

- **Prep (`bin/openclaw-termux-1-prep`)** owns the bare Termux + `runit` substrate (`SVDIR`, `LD_PRELOAD`, `sshd`, boot hooks).
- **Installer (`bin/openclaw-termux-install`)** owns OpenClaw package installation, audited Android `dist/` patches, `.openclaw-termux-patches.json` receipt, and behavioural probes.
- **Plugin (`dist/*`)** provides the OpenClaw plugin surface (`openclaw termux ...`) and delegates all patch/probe work to `openclaw-termux-install`.

## Key Fixes Carried Forward & Hardened

1. **Decoupled Core Supervision vs Optional SMS/MMS:**
   - Full `openclaw termux setup | start | stop | restart | enable | disable | status | logs | patch | probe | env | doctor | backup | restore | update` surface works without `termux-sms` installed.
   - `stop` stops without writing `down` (matching `systemd`: reboot restarts the service); `disable` (or `stop --persist`) writes `down` to stay stopped across reboot; `enable` / `start` removes `down`. Upgrades and initial `setup` still hold `down` until ready.
   - `openclaw termux sms off` sets `paused: true` instead of `enabled: false` so OpenClaw never disables the whole plugin.
2. **Stuck-Shutdown Overlap Guard (`2026-12-09` fix):**
   - `stop` and `restart` poll **both** `sv status` exit **and** `gateway.state.lock` release up to `--stop-timeout` (default `20s`), escalating to `sv force-stop` if hung so an old Gateway never overlaps a new one.
3. **Self-Healing Pre-Exec Receipt Check:**
   - `openclaw/run` runs a fast (`<100ms`) receipt freshness check before `exec node openclaw.mjs gateway run`; if raw `npm install -g openclaw` overwrote `dist/` patches and `~/.local/bin/openclaw-termux-install` is present, it automatically re-patches before booting.
4. **`tmux`-Safe Detached Updates & `VACUUM INTO` Backup/Restore:**
   - `openclaw termux update` refuses unhosted launches outside `tmux` (unless `--allow-unhosted`), preventing `exec` `SIGTERM` teardown from killing `--wait-pid` handoffs.
   - Content-hash staged runner in `~/.local/libexec/openclaw-termux/copies/<key>/<hash>/` survives `openclaw plugins update --all`.
   - Profile-scoped `VACUUM INTO` + `PRAGMA integrity_check` backups (`openclaw-state/` prefix); `restore` moves replaced DBs + `-wal`/`-shm`/`-journal` aside to `backups/replaced-<ts>/`.
   - `/readyz` readiness timeout raised from `90s` to `180s`.
5. **Backup Placement Hygiene:**
   - All replaced run-script/boot backups live under `~/.local/state/openclaw-termux/backups/` (`0600`), never inside `$SVDIR/` or `~/.termux/boot/`.

## Gate 3 Acceptance Criteria

- [ ] `openclaw plugins install <path>` succeeds offline with clean peer symlink and registry record.
- [ ] `openclaw termux setup` creates `$SVDIR/openclaw` (+ `svlogd -tt` logger and `logcat-persist`) without clobbering existing boot hooks.
- [ ] `openclaw termux start`, `status`, `stop`, and `restart` pass with verified `gateway.state.lock` release and zero overlapping Gateway processes.
- [ ] Detached `openclaw-termux-upgrade` backup + restore round-trip and `update --dry-run` succeed cleanly (and `tmux`-hosted `update --force` returns `/readyz 200`).
