# Stage 1 (`openclaw-termux-1-prep`) — Termux & `runit` Substrate

Goal: after an unattended Android reboot, with no human touching the phone, the device returns reachable over SSH on port `8022` under a supervised `runit` (`runsvdir`) tree with exported `SVDIR` and `LD_PRELOAD`, wake-lock held, and Android Doze exemptions in place.

This stage has **zero OpenClaw dependency** and assumes only a fresh Termux install alongside **Termux:Boot** and **Termux:API** (all installed from the same app store source so shared-UID signing works). The `runit`/`sv` substrate (`lib/sv-helpers.sh`) is designed to host any downstream supervised service — whether OpenClaw (`openclaw-termux-3-plugin`) or a pure phone-as-peripheral SMS/MMS/webhook poller (`termux-sms-poll`).

---

## Order of Operations

The sequence is load-bearing; inverting steps causes silent failures.

### 0. First Contact (Manual by Design)

Install your public key into `~/.ssh/authorized_keys` (`0600`), start a temporary bootstrap `sshd`, confirm key login from your workstation, and remove any temporary password with `passwd -d` (`~/.termux_authinfo` absent).

### 1. Android Preflight (Warn-Only)

Reports device-level prerequisites without silently mutating Android system settings:

- **Termux:Boot opened at least once:** Android keeps newly installed apps in `stopped=true` until first launch, preventing `BOOT_COMPLETED` delivery.
- **Doze (`deviceidle`) exemptions:** Checks `com.termux`, `com.termux.boot`, `com.termux.api`, and `com.tailscale.ipn`.
- **Lock screen:** A secure lock screen keeps Credential Encrypted storage locked after reboot until first unlock, blocking unattended Termux startup.
- **Always-on VPN:** Reports whether `always_on_vpn_app` is configured in Android Secure Settings.

Every root call invoking Android Binder services (`settings`, `cmd`, `locksettings`, `dumpsys`) redirects stdin from `</dev/null` so an interactive Termux PTY never causes `Failed transaction`.

### 2. Package Baseline

`pkg update -y` runs **before** any package install (stale indices 404 otherwise). When `--with-media` is requested, `ffmpeg` installs *before* bulk `apt-get upgrade` so large media unpacks do not contend with an in-flight upgrade. All `apt-get` calls pass `DEBIAN_FRONTEND=noninteractive` and `--force-confdef` / `--force-confold`.

Core packages installed:
`openssh`, `termux-services` (`runit`), `nodejs` (bundles `npm >= 12`), `git`, `tmux`, `jq`, `rsync`, `termux-api`, `curl`.

### 3. Shared `runit` / `sv` Helper Contract (`lib/sv-helpers.sh`)

Installed to `~/.local/libexec/openclaw-termux/sv-helpers.sh` so future `runit` services share one consistent operational contract:

1. `PREFIX`, `SVDIR="$PREFIX/var/service"`, and `LOGDIR="$PREFIX/var/log"` are **exported** at source time.
2. `sv_write_if_changed` compares before writing and stores `0600` backups in `~/.local/state/openclaw-termux/backups/` — **never** inside `~/.termux/boot/` (where `Termux:Boot` executes every file, including `.bak-*`) and **never** inside `$SVDIR/` (where `runsvdir` treats subdirectories as services).
3. `sv_wait_supervise_ok` waits up to 15s for `$SVDIR/<service>/supervise/ok` after `start-services.sh` spawns `service-daemon` asynchronously.
4. `sv_verify_stable_pid` requires the **same** `run:` PID across two samples `>=3s` apart so a port-conflict restart loop is never misread as healthy.
5. `sv_install_unit` pairs every `<service>/run` with a `<service>/log/run` running `svlogd -tt` so crash loops always leave timestamped logs.

### 4. Safe `sshd:8022` Cutover to `runit`

1. Export `LD_PRELOAD="$PREFIX/lib/libtermux-exec-ld-preload.so"` and source `$PREFIX/etc/profile.d/start-services.sh`.
2. Wait for `$SVDIR/sshd/supervise/ok` (`sv_wait_supervise_ok sshd 15`), then run `sv-enable sshd`.
3. Scan `/proc/[0-9]*` (digits-only guard) and terminate only manual `sshd` listener processes whose parent is **not** `runsv` (active `sshd-session` child connections survive).
4. Require the **same** supervised `sshd` PID across two samples `>=3s` apart (`sv_verify_stable_pid sshd 3`).

### 5. Idempotent `~/.termux/boot/` Hooks

- **`10-start-services`:** Acquires `termux-wake-lock`, exports `PREFIX`, `SVDIR`, and `LD_PRELOAD` **before** sourcing `start-services.sh` (so `runsvdir` and its children can execute `#!/usr/bin/env` shebangs without exit `127`).
- **`20-tailscale`** *(optional, `--with-tailscale`)*:
  - Includes a documented temporary workaround (2026-12-23) for the boot-time collision between LineageOS 24 / Android 17 `VpnManagerService.startAlwaysOnVpn` and Tailscale Android `<= 1.106.x` (`libtailscale/multitun.go` pre-[`tailscale-android#991`](https://github.com/tailscale/tailscale-android/pull/991), amplified by [`tailscale#22129`](https://github.com/tailscale/tailscale/issues/22129)).
  - Runs detached in the background so `30-sshd-ensure` is never delayed; polls Tailscale's Quad100 responder (`100.100.100.100` via `ping` or `bash` `/dev/tcp/100.100.100.100/53`, requiring zero root or SELinux-blocked `netlink`) for up to 30s so Always-on VPN comes up undisturbed; re-verifies 25s later after boot link settle (`wlan0` → `eth0`); and only runs a serialized `DISCONNECT_VPN` → `sleep 3` → `CONNECT_VPN` cycle if the data plane is actually down or wedged.
- **`30-sshd-ensure`:** Exports `PREFIX`, `SVDIR`, and `LD_PRELOAD`; respects an intentional `$SVDIR/sshd/down` file; cleans up any stray non-`runsv` `sshd` listener via a digits-only `/proc` loop; runs `sv up sshd`; and logs the final `sv status sshd` verdict to `~/.local/state/openclaw-termux/boot.log`.

---

## Gate 1 Verification Checklist

- [ ] Test `30-sshd-ensure` in an empty environment prior to reboot:
  `env -i HOME="$HOME" /data/data/com.termux/files/usr/bin/sh "$HOME/.termux/boot/30-sshd-ensure"`
- [ ] Record pre-reboot `boot_id` (`/proc/sys/kernel/random/boot_id`), trigger reboot (`su -c "svc power reboot" </dev/null`), and confirm unattended SSH returns on port `8022` with a new `boot_id` within ~60s.
- [ ] `sv status sshd` reports `run:` with a single `runsv`-owned `sshd` listener and identical PID across two samples `>=3s` apart.
- [ ] `runsvdir` `/proc/<pid>/environ` exports `SVDIR` and `LD_PRELOAD`.
- [ ] `~/.termux/boot/` contains only active hook scripts (no `.bak-*` files).
- [ ] `~/.termux_authinfo` is absent (password authentication retired).
