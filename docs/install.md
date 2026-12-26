# OpenClaw Install, Audited Patches & Behavioural Probes (`install`)

Goal: bridge a Termux + `runit` substrate to a **patched, behaviour-verified offline OpenClaw installation** before any third-party OpenClaw plugin is loaded.

---

## Why the Installer Is Standalone (Pure `node:*` Stdlib)

Every `npm install -g openclaw@<version>` replaces `$PREFIX/lib/node_modules/openclaw/dist/` with unpatched upstream files. Because Android kernels lacking `CONFIG_PID_NS` (`/proc/self/ns/pid` → `ENOENT`) break SQLite state-ownership and maintenance leases *before* an OpenClaw plugin CLI can load, the patch/probe engine runs standalone outside OpenClaw (`bin/openclaw-termux-install`).

The supervisor plugin (`openclaw termux ...`) delegates `patch` / `doctor` / `update` checks to this single canonical engine rather than duplicating patch files.

---

## Active Patches Audited Against `openclaw@2026.12.20`

| Patch | Status | Scope |
|---|---|---|
| `pid-ns-unsupported` | **Active (Required)** | Covers **all three** synchronous `/proc/self/ns/pid` shapes: **(A)** `gateway-lock-payload` `.match(...)`, **(B)** `bootFingerprint` ternary (`openclaw-state-db-fast-path` + workers), **(C)** bare `readlinkSync` (`state-lease-process-owner` + handoff/recovery bundles — injecting `statSync` into `node:fs` import or `process.getBuiltinModule`). Safely skips already-guarded async `.catch(()=>null)` cleanup workers and `crabbox-staging` `try/catch`. Fails loudly in `--strict` mode if any unrecognized synchronous site appears. |
| `host-env-security` | **Active (Re-confirmed in `2026.12.20`)** | Removes `LD_` from ``blockedPrefixes:[`DYLD_`,`LD_`,`BASH_FUNC_`]`` across all `dist/` and worker bundles so `libtermux-exec-ld-preload.so` survives child exec. *(Earlier `2026.12.5` note claiming `LD_` was removed upstream does not hold in `2026.12.20`.)* |
| `hardlink-fallback` | **Active (Required)** | Switches `strategy: "link-required"` to `"link-or-copy"` (excluding `state-migrations.no-replace-move`), adds Android `EACCES`/`EPERM`/`ENOTSUP`/`EXDEV` copy/rename fallbacks across `preserve()`, archive artifact creation, `moveLegacyMigrationFileNoReplace`, and `assertMigrationArtifactPublication`. |
| `staging-ancestors` | **Active (Required)** | Allows Android system `uid 1000` and shared storage `gid 9997` inside `assertTrustedPosixStagingAncestors`. |
| `shell-env` | **Active (Required)** | Points `DEFAULT_SHELL` to `$PREFIX/bin/bash`. |
| `tmp-paths` | **Active (Required)** | Redirects hardcoded `/tmp` broker socket and `.TMPDIR` fallbacks to `$PREFIX/tmp`. |
| `oom-score` | **Optional (`--include-optional`)** | Normally bypassed by `OPENCLAW_CHILD_OOM_SCORE_ADJ=0` in `.env`. |
| `playwright-android` | **Out of core scope** | Bare Termux has no X11/desktop; keep browser automation optional and separate. |

---

## Gate 2 Acceptance Criteria

- [ ] `openclaw-termux-install patch --dry-run` exits `0` with zero `unrecognized` sites and zero `dist/` mutations.
- [ ] `openclaw-termux-install patch` writes `.openclaw-termux-patches.json` receipt cleanly.
- [ ] Every patched `.js/.mjs/.cjs` file passes syntax verification (`node --check`).
- [ ] `openclaw-termux-install probe` passes all 7 behavioural probes on hardware.
- [ ] `openclaw-termux-install env --write` populates external-supervisor keys in `~/.openclaw/.env` (`0600`).
- [ ] Offline `openclaw status` and `openclaw doctor` run with zero PID-namespace or `sqlite-maintenance` self-lock errors.
