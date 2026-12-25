/**
 * harden.js — Android shared-loopback (127.0.0.1) security audit and narrow --apply engine.
 *
 * Design principles:
 *   - Every Android app shares 127.0.0.1 loopback, so loopback bind alone is never enough.
 *   - --apply repairs ONLY safe reversible filesystem modes (0700 dirs / 0600 files, preserving
 *     execute bits on directories). It never modifies sshd_config, passwords, or secret values.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const E164_RE = /^\+[1-9]\d{7,14}$/;
const ENV_REF_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const BACKUP_NAME_RE = /(\.bak([-._]|$)|~$|\.orig$|\.tmp\.)/i;

function isStrongSecretOrRef(val) {
  const s = String(val ?? "").trim();
  if (!s) return false;
  if (ENV_REF_RE.test(s)) return true;
  return s.length >= 16;
}

function readJsonQuiet(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function parseEnvKeys(envPath) {
  const out = new Map();
  if (!fs.existsSync(envPath)) return out;
  for (const raw of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return out;
}

function runCmdQuiet(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 6000,
      ...opts,
    });
  } catch {
    return null;
  }
}

export function runHardenAudit(options = {}) {
  const home = path.resolve(options.home || process.env.HOME || os.homedir());
  const prefix = path.resolve(options.prefix || process.env.PREFIX || "/data/data/com.termux/files/usr");
  const stateDir = path.resolve(
    options.stateDir || process.env.OPENCLAW_TERMUX_STATE_DIR || path.join(home, ".openclaw")
  );
  const configPath = path.resolve(options.configPath || path.join(stateDir, "openclaw.json"));
  const envPath = path.resolve(options.envPath || path.join(stateDir, ".env"));
  const svdir = path.resolve(options.svdir || process.env.SVDIR || path.join(prefix, "var", "service"));
  const pkgRoot = path.resolve(
    options.pkgRoot || process.env.OPENCLAW_PKG_ROOT || path.join(prefix, "lib", "node_modules", "openclaw")
  );
  const apply = Boolean(options.apply);
  const strictAndroid = Boolean(options.strictAndroid);
  const checkLiveDaemons = options.checkLiveDaemons !== false;
  const checkRootAndroid = options.checkRootAndroid !== false;

  const checks = [];
  const fixed = [];

  function add(id, category, status, detail, severity = "finding") {
    checks.push({ id, category, status, severity, detail });
  }

  function checkMode(id, targetPath, expectedMode, isDir) {
    if (!fs.existsSync(targetPath)) {
      add(id, "permissions", "skip", `${targetPath} absent`);
      return;
    }
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      add(id, "permissions", "pass", `${targetPath} is symlink`);
      return;
    }
    if (isDir && !st.isDirectory()) {
      add(id, "permissions", "fail", `${targetPath} expected directory`);
      return;
    }
    if (!isDir && !st.isFile()) {
      add(id, "permissions", "fail", `${targetPath} expected regular file`);
      return;
    }
    const cur = st.mode & 0o777;
    if (cur === expectedMode) {
      add(id, "permissions", "pass", `${targetPath} mode ${cur.toString(8)}`);
      return;
    }
    if (apply) {
      fs.chmodSync(targetPath, expectedMode);
      fixed.push(`${targetPath}: ${cur.toString(8)} -> ${expectedMode.toString(8)}`);
      add(id, "permissions", "pass", `${targetPath} tightened ${cur.toString(8)} -> ${expectedMode.toString(8)}`);
      return;
    }
    add(
      id,
      "permissions",
      "fail",
      `${targetPath} mode ${cur.toString(8)} (expected ${expectedMode.toString(8)}; run with --apply)`
    );
  }

  // 1. Gateway bind & token auth
  const cfg = readJsonQuiet(configPath);
  if (!cfg) {
    add("gateway-config", "gateway", "fail", `missing or unreadable config: ${configPath}`);
  } else {
    const mode = cfg?.gateway?.mode;
    const bind = cfg?.gateway?.bind;
    const authMode = cfg?.gateway?.auth?.mode;
    const authToken = cfg?.gateway?.auth?.token;

    if (mode === "local" && bind === "loopback") {
      add("gateway-loopback-bind", "gateway", "pass", "gateway.mode=local and gateway.bind=loopback");
    } else {
      add(
        "gateway-loopback-bind",
        "gateway",
        "fail",
        `expected gateway.mode=local & gateway.bind=loopback (got mode=${String(mode)}, bind=${String(bind)})`
      );
    }

    if (authMode === "token" && isStrongSecretOrRef(authToken)) {
      add("gateway-auth-token", "gateway", "pass", "gateway.auth.mode=token with non-empty secret/ref");
    } else {
      add(
        "gateway-auth-token",
        "gateway",
        "fail",
        `expected gateway.auth.mode=token with strong token or \${ENV} ref (got mode=${String(authMode)})`
      );
    }

    // 2. Android shared-loopback SMS/MMS & /eavesdrop controls
    const smsCfg = cfg?.channels?.["termux-sms-channel"];
    const pluginCfg = cfg?.plugins?.entries?.["openclaw-termux-plugin"]?.config || {};
    if (!smsCfg || (!smsCfg.enabled && !smsCfg.myNumber && !smsCfg.allowFrom)) {
      add("sms-controls", "loopback", "pass", "termux-sms-channel not configured (skipped)");
    } else {
      if (isStrongSecretOrRef(smsCfg.inboundSecret)) {
        add("sms-inbound-secret", "loopback", "pass", "inboundSecret configured (strong or ${ENV} ref)");
      } else {
        add(
          "sms-inbound-secret",
          "loopback",
          "fail",
          "channels.termux-sms-channel.inboundSecret missing or <16 chars (mandatory on shared 127.0.0.1)"
        );
      }

      const allowEntries = String(smsCfg.allowFrom ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (allowEntries.length === 0) {
        add("sms-allow-from", "loopback", "fail", "allowFrom is empty (every sender is refused)");
      } else {
        const bad = allowEntries.filter((n) => !E164_RE.test(n));
        if (bad.length > 0) {
          add("sms-allow-from", "loopback", "fail", `allowFrom has non-E.164 entries: ${bad.length}`);
        } else {
          add("sms-allow-from", "loopback", "pass", `allowFrom has ${allowEntries.length} valid E.164 entry/entries`);
        }
      }

      if (smsCfg.secondaryFrom) {
        const secEntries = String(smsCfg.secondaryFrom)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const badSec = secEntries.filter((n) => !E164_RE.test(n));
        if (badSec.length > 0) {
          add("sms-secondary-from", "loopback", "fail", `secondaryFrom has non-E.164 entries: ${badSec.length}`);
        } else {
          add("sms-secondary-from", "loopback", "pass", `secondaryFrom has ${secEntries.length} valid E.164 entry/entries`);
        }
      }

      if (smsCfg.eavesdropToken === undefined || smsCfg.eavesdropToken === "") {
        add("eavesdrop-token", "loopback", "pass", "/eavesdrop disabled (default-off, returns 404)");
      } else if (isStrongSecretOrRef(smsCfg.eavesdropToken)) {
        add("eavesdrop-token", "loopback", "pass", "/eavesdrop enabled with strong eavesdropToken/ref");
      } else {
        add("eavesdrop-token", "loopback", "fail", "eavesdropToken is set but shorter than 16 chars");
      }

      if (pluginCfg.sendRoots) {
        const roots = String(pluginCfg.sendRoots)
          .split(":")
          .map((s) => s.trim())
          .filter(Boolean);
        const unsafe = roots.filter((r) => {
          const norm = path.resolve(r);
          return norm === "/" || norm === "/sdcard" || norm === "/storage/emulated/0";
        });
        if (unsafe.length > 0) {
          add("mms-send-roots", "loopback", "fail", `overly broad sendRoots detected: ${unsafe.join(", ")}`);
        } else {
          add("mms-send-roots", "loopback", "pass", `sendRoots scoped to ${roots.length} directory/directories`);
        }
      } else {
        add("mms-send-roots", "loopback", "pass", "sendRoots uses plugin default scoped directories");
      }
    }
  }

  // 3. Filesystem permissions (never chmod -R 600 on dirs!)
  checkMode("perm-ssh-dir", path.join(home, ".ssh"), 0o700, true);
  checkMode("perm-ssh-authorized-keys", path.join(home, ".ssh", "authorized_keys"), 0o600, false);
  checkMode("perm-state-dir", stateDir, 0o700, true);
  checkMode("perm-openclaw-json", configPath, 0o600, false);
  checkMode("perm-env-file", envPath, 0o600, false);

  const preUpgradeDir = path.join(stateDir, "backups", "pre-upgrade");
  checkMode("perm-backups-dir", path.join(stateDir, "backups"), 0o700, true);
  if (fs.existsSync(preUpgradeDir)) {
    for (const ent of fs.readdirSync(preUpgradeDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith(".tar.gz")) {
        checkMode(`perm-backup-${ent.name}`, path.join(preUpgradeDir, ent.name), 0o600, false);
      }
    }
  }

  const termuxStateDir = path.join(home, ".local", "state", "openclaw-termux");
  checkMode("perm-termux-state-dir", termuxStateDir, 0o700, true);
  if (fs.existsSync(termuxStateDir)) {
    for (const ent of fs.readdirSync(termuxStateDir, { withFileTypes: true })) {
      if (ent.isFile() && (ent.name.endsWith(".typescript") || ent.name.endsWith(".log"))) {
        checkMode(`perm-statefile-${ent.name}`, path.join(termuxStateDir, ent.name), 0o600, false);
      }
    }
  }

  // 3b. Companion termux-sms directories, sensitive files, and handler symlink durability
  const smsCfgDir = path.join(home, ".config", "termux-sms");
  const smsHandlersDir = path.join(smsCfgDir, "handlers.d");
  const smsDataDir = path.join(home, ".termux-sms");
  if (fs.existsSync(smsCfgDir) || fs.existsSync(smsDataDir)) {
    checkMode("perm-sms-config-dir", smsCfgDir, 0o700, true);
    checkMode("perm-sms-handlers-dir", smsHandlersDir, 0o700, true);
    checkMode("perm-sms-config-file", path.join(smsCfgDir, "config"), 0o600, false);
    checkMode("perm-sms-data-dir", smsDataDir, 0o700, true);
    checkMode("perm-sms-state-json", path.join(smsDataDir, "state.json"), 0o600, false);
    checkMode("perm-sms-messages-jsonl", path.join(smsDataDir, "messages.jsonl"), 0o600, false);
    checkMode("perm-sms-media-dir", path.join(smsDataDir, "media"), 0o700, true);
    checkMode("perm-sms-media-inbound-dir", path.join(smsDataDir, "media", "inbound"), 0o700, true);
    const mmsInboundRoot = path.join(smsDataDir, "media", "inbound");
    if (fs.existsSync(mmsInboundRoot)) {
      const myUid = typeof process.getuid === "function" ? process.getuid() : null;
      let totalFiles = 0;
      let looseFiles = 0;
      let fixedFiles = 0;
      let foreignOwnedFiles = 0;
      const walkMms = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isSymbolicLink()) continue;
          const st = fs.lstatSync(full);
          const ownedByMe = myUid === null || st.uid === myUid;
          if (ent.isDirectory()) {
            const curDir = st.mode & 0o777;
            if (curDir !== 0o700 && ownedByMe && apply) {
              try {
                fs.chmodSync(full, 0o700);
                fixed.push("mms-inbound-subdir: " + curDir.toString(8) + " -> 700");
              } catch {}
            }
            walkMms(full);
          } else if (ent.isFile()) {
            totalFiles++;
            const cur = st.mode & 0o777;
            if (!ownedByMe) {
              foreignOwnedFiles++;
              continue;
            }
            if (cur !== 0o600) {
              if (apply) {
                fs.chmodSync(full, 0o600);
                fixedFiles++;
                fixed.push("mms-inbound-file: " + cur.toString(8) + " -> 600");
              } else {
                looseFiles++;
              }
            }
          }
        }
      };
      walkMms(mmsInboundRoot);
      const foreignNote = foreignOwnedFiles > 0 ? `; ${foreignOwnedFiles} root/other-owned protected by 0700 parent` : "";
      if (looseFiles > 0) {
        add(
          "perm-sms-media-inbound-files",
          "permissions",
          "fail",
          `${looseFiles}/${totalFiles} owned saved MMS file(s) not mode 600 (run with --apply)${foreignNote}`
        );
      } else if (fixedFiles > 0) {
        add(
          "perm-sms-media-inbound-files",
          "permissions",
          "pass",
          `tightened ${fixedFiles}/${totalFiles} owned saved MMS file(s) to mode 600${foreignNote}`
        );
      } else if (totalFiles > 0) {
        add(
          "perm-sms-media-inbound-files",
          "permissions",
          "pass",
          `${totalFiles} saved MMS file(s) protected (owned=600${foreignNote})`
        );
      } else {
        add("perm-sms-media-inbound-files", "permissions", "skip", "no saved MMS files yet");
      }
    }

    const stagedMmsDir = path.join(stateDir, "media", "inbound-termux-sms");
    if (fs.existsSync(stagedMmsDir)) {
      checkMode("perm-openclaw-media-dir", path.join(stateDir, "media"), 0o700, true);
      checkMode("perm-openclaw-mms-stage-dir", stagedMmsDir, 0o700, true);
    }

    if (fs.existsSync(smsHandlersDir)) {
      const badHandlers = [];
      for (const ent of fs.readdirSync(smsHandlersDir)) {
        const fp = path.join(smsHandlersDir, ent);
        const st = fs.lstatSync(fp);
        if (!st.isSymbolicLink()) continue;
        const target = fs.readlinkSync(fp);
        if (!fs.existsSync(fp)) {
          badHandlers.push(`${ent} (dangling -> ${target})`);
        } else if (target.includes("/tmp/") || target.includes("/plugin-captures/")) {
          badHandlers.push(`${ent} (ephemeral target -> ${target})`);
        }
      }
      if (badHandlers.length > 0) {
        add("sms-handlers-durable", "loopback", "fail", `fragile handler symlink(s): ${badHandlers.join(", ")}`);
      } else {
        add("sms-handlers-durable", "loopback", "pass", "termux-sms handlers.d symlinks valid and durable");
      }
    }
  }

  // 4. Boot & SVDIR backup hygiene (F-022: no stray .bak-* inside executed dirs)
  const bootDir = path.join(home, ".termux", "boot");
  if (fs.existsSync(bootDir)) {
    const strays = fs.readdirSync(bootDir).filter((n) => BACKUP_NAME_RE.test(n));
    if (strays.length > 0) {
      add("boot-dir-no-backups", "hygiene", "fail", `stray backup file(s) inside ~/.termux/boot/: ${strays.join(", ")}`);
    } else {
      add("boot-dir-no-backups", "hygiene", "pass", "no stray backup files in ~/.termux/boot/");
    }
  }
  if (fs.existsSync(svdir)) {
    const strays = fs.readdirSync(svdir).filter((n) => BACKUP_NAME_RE.test(n));
    if (strays.length > 0) {
      add("svdir-no-backups", "hygiene", "fail", `stray backup entries inside $SVDIR/: ${strays.join(", ")}`);
    } else {
      add("svdir-no-backups", "hygiene", "pass", "no stray backup entries in $SVDIR/");
    }
  }

  // 5. Password retirement (~/.termux_authinfo)
  const authInfoPath = path.join(home, ".termux_authinfo");
  if (fs.existsSync(authInfoPath)) {
    add("ssh-no-password-authinfo", "ssh", "fail", "~/.termux_authinfo exists (retire with passwd -d after verifying keys)");
  } else {
    add("ssh-no-password-authinfo", "ssh", "pass", "~/.termux_authinfo absent (password login disabled)");
  }

  // 6. Phase 2 patch receipt & external-supervisor env defaults
  const envMap = parseEnvKeys(envPath);
  if (
    envMap.get("OPENCLAW_SUPERVISOR_MODE") === "external" &&
    envMap.get("OPENCLAW_SERVICE_REPAIR_POLICY") === "external"
  ) {
    add("env-external-supervisor", "runtime", "pass", "OPENCLAW_SUPERVISOR_MODE & REPAIR_POLICY set to external");
  } else {
    add("env-external-supervisor", "runtime", "fail", ".env missing external supervisor mode/repair policy keys");
  }

  const receiptPath = path.join(pkgRoot, ".openclaw-termux-patches.json");
  const pkgJsonPath = path.join(pkgRoot, "package.json");
  if (fs.existsSync(pkgJsonPath)) {
    const pkgVer = readJsonQuiet(pkgJsonPath)?.version;
    const rcpt = readJsonQuiet(receiptPath);
    if (rcpt && rcpt.openclawVersion === pkgVer) {
      add("phase2-patch-receipt", "runtime", "pass", `fresh patch receipt for ${pkgVer} (${(rcpt.patches || []).length} patches)`);
    } else {
      add("phase2-patch-receipt", "runtime", "fail", `patch receipt missing or stale for ${pkgVer || "unknown"}`);
    }
  }

  // 7. Live runit daemons (sshd + logcat-persist rotation)
  if (checkLiveDaemons && fs.existsSync(svdir)) {
    const svOut = runCmdQuiet("sv", ["status", "sshd"], { env: { ...process.env, SVDIR: svdir } });
    if (svOut && svOut.trim().startsWith("run:")) {
      add("sv-sshd-running", "ssh", "pass", svOut.trim().split("\n")[0]);
    } else {
      add("sv-sshd-running", "ssh", "fail", `supervised sshd not running (${(svOut || "unavailable").trim()})`);
    }

    const lcRunPath = path.join(svdir, "logcat-persist", "run");
    if (fs.existsSync(lcRunPath)) {
      const lcTxt = fs.readFileSync(lcRunPath, "utf8");
      if (/-r\s+\d+/.test(lcTxt) && /-n\s+\d+/.test(lcTxt)) {
        add("logcat-rotation", "resilience", "pass", "logcat-persist configured with size/count rotation");
      } else {
        add("logcat-rotation", "resilience", "fail", "logcat-persist/run missing -r/-n rotation flags");
      }
    }

    if (fs.existsSync(path.join(svdir, "termux-sms-poll"))) {
      const pollOut = runCmdQuiet("sv", ["status", "termux-sms-poll"], { env: { ...process.env, SVDIR: svdir } });
      if (pollOut && pollOut.trim().startsWith("run:")) {
        add("sv-termux-sms-poll-running", "loopback", "pass", pollOut.trim().split("\n")[0]);
      } else {
        add("sv-termux-sms-poll-running", "loopback", "fail", `termux-sms-poll not running (${(pollOut || "unavailable").trim()})`);
      }
    }
  }

  // 8. Android root resilience checks (best-effort when su is present; always stdin ignored = /dev/null)
  if (checkRootAndroid && process.platform === "android") {
    const doze = runCmdQuiet("su", ["-c", "dumpsys deviceidle whitelist"]);
    if (doze) {
      const needed = ["com.termux", "com.termux.boot", "com.termux.api", "com.tailscale.ipn"];
      const missing = needed.filter((pkg) => !doze.includes(`,${pkg},`));
      if (missing.length === 0) {
        add("android-doze-exempt", "resilience", "pass", `all ${needed.length} apps Doze-exempt`);
      } else {
        add(
          "android-doze-exempt",
          "resilience",
          strictAndroid ? "fail" : "warn",
          `missing Doze exemptions: ${missing.join(", ")}`,
          strictAndroid ? "finding" : "warning"
        );
      }
    }
    const bootDump = runCmdQuiet("su", ["-c", "dumpsys package com.termux.boot"]);
    if (bootDump) {
      if (bootDump.includes("stopped=true")) {
        add("android-termux-boot-active", "resilience", "fail", "com.termux.boot has stopped=true (open once on phone)");
      } else {
        add("android-termux-boot-active", "resilience", "pass", "com.termux.boot is active (stopped=false)");
      }
    }
  }

  const findings = checks.filter((c) => c.status === "fail");
  const warnings = checks.filter((c) => c.status === "warn");
  const passed = checks.filter((c) => c.status === "pass");

  return {
    ok: findings.length === 0,
    apply,
    fixed,
    summary: {
      total: checks.length,
      pass: passed.length,
      fail: findings.length,
      warn: warnings.length,
      fixed: fixed.length,
    },
    checks,
  };
}
