#!/data/data/com.termux/files/usr/bin/bash
# sv-helpers.sh — Shared Termux runit/sv helper primitives
#
# Designed to be sourced by openclaw-termux-1-prep and by any downstream
# runit-managed service installer (OpenClaw Gateway, logcat-persist, or
# standalone SMS/MCP pollers such as termux-sms-poll).

export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
export SVDIR="${SVDIR:-$PREFIX/var/service}"
export LOGDIR="${LOGDIR:-$PREFIX/var/log}"
export OPENCLAW_TERMUX_STATE_HOME="${OPENCLAW_TERMUX_STATE_HOME:-$HOME/.local/state/openclaw-termux}"
export OPENCLAW_TERMUX_BACKUP_DIR="${OPENCLAW_TERMUX_BACKUP_DIR:-$OPENCLAW_TERMUX_STATE_HOME/backups}"

sv_helper_log() {
  printf '%s %s\n' "${LOG_PREFIX:-[sv-helpers]}" "$*"
}

sv_helper_warn() {
  printf '%s WARN: %s\n' "${LOG_PREFIX:-[sv-helpers]}" "$*" >&2
}

# Write a file idempotently from stdin:
# - Skips write if identical.
# - Stores 0600 backups in $OPENCLAW_TERMUX_BACKUP_DIR (NEVER inside
#   ~/.termux/boot/ where Termux:Boot executes every file, and NEVER inside
#   $SVDIR/ where runsvdir treats subdirectories as services).
sv_write_if_changed() {
  local dest="$1"
  local mode="$2"
  local dry="${DRY_RUN:-0}"
  mkdir -p "$PREFIX/tmp"
  local tmp
  tmp="$(mktemp "$PREFIX/tmp/openclaw-termux-write.XXXXXX")"
  cat > "$tmp"

  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
    sv_helper_log "unchanged: $dest"
    rm -f "$tmp"
    return 0
  fi

  if [ "$dry" -eq 1 ]; then
    if [ -f "$dest" ]; then
      sv_helper_log "DRY-RUN: would update $dest (diff follows):"
      diff -u "$dest" "$tmp" || true
    else
      sv_helper_log "DRY-RUN: would create $dest (mode $mode)"
    fi
    rm -f "$tmp"
    return 0
  fi

  mkdir -p "$(dirname "$dest")"
  if [ -f "$dest" ]; then
    mkdir -p "$OPENCLAW_TERMUX_BACKUP_DIR"
    chmod 0700 "$OPENCLAW_TERMUX_BACKUP_DIR"
    local safe_tag
    safe_tag="$(printf '%s' "$dest" | sed 's|^/||; s|/|__|g')"
    local bak="$OPENCLAW_TERMUX_BACKUP_DIR/${safe_tag}.bak-$(date +%Y%m%d-%H%M%S)"
    cp -p "$dest" "$bak"
    chmod 0600 "$bak"
    sv_helper_log "backup: $bak"
  fi
  mv "$tmp" "$dest"
  chmod "$mode" "$dest"
  sv_helper_log "wrote: $dest (mode $mode)"
}

# Ensure runsvdir is running with LD_PRELOAD exported so #!/usr/bin/env
# shebangs resolve in child services.
sv_ensure_daemon() {
  export LD_PRELOAD="${LD_PRELOAD:-$PREFIX/lib/libtermux-exec-ld-preload.so}"
  if [ -f "$PREFIX/etc/profile.d/start-services.sh" ]; then
    # shellcheck disable=SC1090
    source "$PREFIX/etc/profile.d/start-services.sh"
    export SVDIR="${SVDIR:-$PREFIX/var/service}"
    export LOGDIR="${LOGDIR:-$PREFIX/var/log}"
    return 0
  fi
  sv_helper_warn "missing $PREFIX/etc/profile.d/start-services.sh (is termux-services installed?)"
  return 1
}

# Wait for runsvdir to attach to $SVDIR/<service>/supervise/ok.
# start-services.sh launches service-daemon asynchronously in the background.
sv_wait_supervise_ok() {
  local svc="$1"
  local timeout_sec="${2:-15}"
  local i
  for i in $(seq 1 "$timeout_sec"); do
    if [ -e "$SVDIR/$svc/supervise/ok" ]; then
      return 0
    fi
    sleep 1
  done
  sv_helper_warn "timed out after ${timeout_sec}s waiting for $SVDIR/$svc/supervise/ok"
  return 1
}

# Return 0 if an operator placed an intentional down file on the service.
sv_is_intentionally_down() {
  local svc="$1"
  [ -e "$SVDIR/$svc/down" ]
}

# Require the SAME running PID across two samples >= interval_sec apart so a
# port-conflict crash-loop is never mistaken for a healthy daemon.
sv_verify_stable_pid() {
  local svc="$1"
  local interval_sec="${2:-3}"
  local attempts="${3:-8}"
  local sample1="" sample2="" i
  for i in $(seq 1 "$attempts"); do
    sample1="$(sv status "$svc" 2>/dev/null | sed -n "s/^run: ${svc}: (pid \([0-9]*\)).*/\1/p" || true)"
    if [ -n "$sample1" ]; then
      sleep "$interval_sec"
      sample2="$(sv status "$svc" 2>/dev/null | sed -n "s/^run: ${svc}: (pid \([0-9]*\)).*/\1/p" || true)"
      if [ -n "$sample2" ] && [ "$sample1" = "$sample2" ]; then
        sv_helper_log "ok: supervised $svc stable on pid $sample2"
        return 0
      fi
      sv_helper_log "waiting for stable $svc pid (sample1=${sample1:-none}, sample2=${sample2:-none})"
    else
      sleep 2
    fi
  done
  sv_helper_warn "supervised $svc did not stabilize on a single PID"
  sv status "$svc" 2>&1 || true
  return 1
}

# Install or update a runit unit ($SVDIR/<service>/run + paired svlogd log/run)
# from stdin without blindly overwriting or restarting an unchanged service.
sv_install_unit() {
  local svc="$1"
  local mode_flag="${2:-}"
  local svc_dir="$SVDIR/$svc"
  local log_dir="$LOGDIR/sv/$svc"

  if [ "${DRY_RUN:-0}" -eq 0 ]; then
    mkdir -p "$svc_dir/log" "$log_dir"
    chmod 0700 "$svc_dir" "$svc_dir/log" "$log_dir"
  fi

  sv_write_if_changed "$svc_dir/run" 0700

  sv_write_if_changed "$svc_dir/log/run" 0700 <<EOF
#!/data/data/com.termux/files/usr/bin/sh
export PREFIX=/data/data/com.termux/files/usr
mkdir -p "$log_dir"
exec "$PREFIX/bin/svlogd" -tt "$log_dir"
EOF

  if [ "$mode_flag" = "--down" ] && [ "${DRY_RUN:-0}" -eq 0 ]; then
    touch "$svc_dir/down"
  fi
}
