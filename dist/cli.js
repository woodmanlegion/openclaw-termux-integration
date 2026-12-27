import {
  resolveTermuxPaths,
  setupRunitServices,
  querySvStatus,
  runSvCommand,
  stopServiceBounded,
  probeLocalHttpJson,
  readGatewayPort,
  readGatewayOwner,
  readPatchReceipt,
  smsHandlerEntryName,
} from "./runit.js";
import { hasLocalTsmsSend } from "./outbound.js";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { compareVersions } from "../lib/version.js";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HANDLER_BIN = path.resolve(__dirname, "..", "bin", "termux-sms-channel-handler");
const UPGRADE_BIN = path.resolve(__dirname, "..", "bin", "openclaw-termux-upgrade");
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function copyDirRecursiveSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirRecursiveSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

const STAGE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const STAGE_TMP_KEEP_MS = 60 * 60 * 1000;

function listFilesSorted(root, rel = "") {
  const out = [];
  for (const ent of fs
    .readdirSync(path.join(root, rel), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? rel + "/" + ent.name : ent.name;
    if (ent.isDirectory()) out.push(...listFilesSorted(root, r));
    else if (ent.isFile()) out.push(r);
  }
  return out;
}

function upgraderContentHash() {
  const h = createHash("sha256");
  const files = [
    "bin/openclaw-termux-upgrade",
    ...(fs.existsSync(HANDLER_BIN) ? ["bin/termux-sms-channel-handler"] : []),
    ...listFilesSorted(path.join(PLUGIN_ROOT, "lib")).map((r) => "lib/" + r),
  ];
  for (const r of files) {
    h.update(r + "\0");
    h.update(fs.readFileSync(path.join(PLUGIN_ROOT, r)));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

function pruneDirByAge(dir, keepName, maxAgeMs) {
  const now = Date.now();
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === keepName) continue;
    const full = path.join(dir, ent.name);
    try {
      const age = now - fs.statSync(full).mtimeMs;
      const limit = ent.name.includes(".tmp.") ? STAGE_TMP_KEEP_MS : maxAgeMs;
      if (age > limit) fs.rmSync(full, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Stage the detached upgrader + lib/ by content hash into ~/.local/libexec/openclaw-termux/copies/
 * so `openclaw plugins update --all` replacing extensions/ mid-upgrade never breaks the runner.
 */
function stageDurableUpgrader(p) {
  let pluginName = "openclaw-termux-integration";
  try {
    pluginName = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8")).name || pluginName;
  } catch {}
  const copyKey = createHash("sha256")
    .update(path.resolve(p.stateDir) + "\n" + pluginName)
    .digest("hex")
    .slice(0, 12);
  const copiesDir = path.join(p.home, ".local", "libexec", "openclaw-termux", "copies");
  const copyDir = path.join(copiesDir, copyKey);
  const contentName = upgraderContentHash();
  const stageDir = path.join(copyDir, contentName);
  const dstScript = path.join(stageDir, "bin", "openclaw-termux-upgrade");
  fs.mkdirSync(copyDir, { recursive: true });
  fs.writeFileSync(path.join(copyDir, "owner.txt"), "state " + path.resolve(p.stateDir) + "\nplugin " + pluginName + "\n");
  if (!fs.existsSync(path.join(stageDir, ".complete"))) {
    const tmp = stageDir + ".tmp." + process.pid + "." + Date.now();
    fs.mkdirSync(path.join(tmp, "bin"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bin", "openclaw-termux-upgrade"), fs.readFileSync(UPGRADE_BIN), { mode: 0o755 });
    if (fs.existsSync(HANDLER_BIN)) {
      fs.writeFileSync(path.join(tmp, "bin", "termux-sms-channel-handler"), fs.readFileSync(HANDLER_BIN), { mode: 0o755 });
    }
    copyDirRecursiveSync(path.join(PLUGIN_ROOT, "lib"), path.join(tmp, "lib"));
    fs.writeFileSync(path.join(tmp, ".complete"), new Date().toISOString() + "\n");
    try {
      fs.renameSync(tmp, stageDir);
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      if (!fs.existsSync(path.join(stageDir, ".complete"))) throw err;
    }
  } else {
    const now = new Date();
    try {
      fs.utimesSync(stageDir, now, now);
    } catch {}
  }
  pruneDirByAge(copyDir, contentName, STAGE_KEEP_MS);
  pruneDirByAge(copiesDir, copyKey, STAGE_KEEP_MS);
  return dstScript;
}

function buildTermuxChildEnv(p, baseEnv = process.env) {
  const env = {
    ...baseEnv,
    PREFIX: p.prefix,
    SVDIR: p.svdir,
    OPENCLAW_PKG: p.pkgRoot,
    OPENCLAW_NPM_PREFIX: p.npmPrefix || "",
    OPENCLAW_TERMUX_PROFILE: p.profile || "",
    OPENCLAW_TERMUX_STATE_DIR: p.stateDir,
    OPENCLAW_TERMUX_CONFIG_PATH: p.configPath,
    OPENCLAW_TERMUX_SERVICE: p.serviceName,
    ...(p.installerBin ? { OPENCLAW_TERMUX_INSTALL_BIN: p.installerBin } : {}),
    ...(!p.profile && !p.isDefaultProfile
      ? { OPENCLAW_STATE_DIR: p.stateDir, OPENCLAW_CONFIG_PATH: p.configPath }
      : {}),
    TMPDIR: baseEnv.TMPDIR || path.join(p.prefix, "tmp"),
    OPENCLAW_SUPERVISOR_MODE: "external",
    OPENCLAW_SERVICE_REPAIR_POLICY: "external",
    OPENCLAW_CHILD_OOM_SCORE_ADJ: "0",
    OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
  };
  const preload = path.join(p.prefix, "lib", "libtermux-exec-ld-preload.so");
  if (!env.LD_PRELOAD && fs.existsSync(preload)) {
    env.LD_PRELOAD = preload;
  }
  if (fs.existsSync(p.envPath)) {
    const lines = fs.readFileSync(p.envPath, "utf8").split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim().replace(/^export\s+/, "");
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (k && !(k in env)) env[k] = v;
    }
  }
  return env;
}

function readUpgradeLock(p) {
  let real = p.pkgRoot;
  try {
    real = fs.realpathSync(p.pkgRoot);
  } catch {}
  const key = createHash("sha256").update(real).digest("hex").slice(0, 12);
  const lockDir = path.join(p.home, ".local", "state", "openclaw-termux", "locks", "upgrade-" + key);
  let holder;
  try {
    holder = Number.parseInt(fs.readFileSync(path.join(lockDir, "owner"), "utf8").trim(), 10);
  } catch {
    return null;
  }
  if (!Number.isInteger(holder) || holder <= 0) return null;
  try {
    process.kill(holder, 0);
  } catch (err) {
    if (err?.code !== "EPERM") return null;
  }
  return { holder, lockDir };
}

function resolveDurableHandlerBin(p) {
  if (!fs.existsSync(HANDLER_BIN)) return HANDLER_BIN;
  const dir = path.join(p.home, ".local", "libexec", "openclaw-termux", "handler");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dst = path.join(dir, "termux-sms-channel-handler");
  const tmp = dst + ".tmp." + process.pid;
  fs.writeFileSync(tmp, fs.readFileSync(HANDLER_BIN), { mode: 0o755 });
  fs.renameSync(tmp, dst);
  return dst;
}

function setSmsConfigFile(configPath, enabled, extraFields = {}) {
  const raw = fs.readFileSync(configPath, "utf8");
  const cfg = JSON.parse(raw);
  cfg.channels ??= {};
  cfg.channels["termux-sms-channel"] ??= {};
  for (const [k, v] of Object.entries(extraFields)) {
    if (v === undefined) delete cfg.channels["termux-sms-channel"][k];
    else cfg.channels["termux-sms-channel"][k] = v;
  }
  if (enabled !== undefined) cfg.channels["termux-sms-channel"].enabled = enabled;
  const bak = configPath + ".bak";
  fs.copyFileSync(configPath, bak);
  fs.chmodSync(bak, 0o600);
  const tmp = configPath + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, configPath);
  return cfg.channels["termux-sms-channel"];
}

function readConfigQuiet(configPath) {
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
}

export function registerTermuxCli({ program }) {
  const root = program
    .command("termux")
    .description("Manage Termux runit services, bounded lifecycle, detached upgrades, and optional SMS/MMS");

  root
    .command("status")
    .description("Show Termux runit services, Gateway readiness, patch receipt, and optional SMS state")
    .option("--json", "Emit machine-readable JSON")
    .action(async (opts) => {
      const p = resolveTermuxPaths();
      const owner = readGatewayOwner(p);
      const configuredPort = readGatewayPort(p);
      const port = owner.alive && owner.port ? owner.port : configuredPort;
      const receipt = readPatchReceipt(p);
      const [services, healthz, readyz] = await Promise.all([
        querySvStatus(),
        probeLocalHttpJson(port, "/healthz"),
        probeLocalHttpJson(port, "/readyz"),
      ]);
      const cfg = readConfigQuiet(p.configPath);
      const smsChannel = cfg?.channels?.["termux-sms-channel"] ?? null;

      const payload = {
        platform: process.platform,
        arch: process.arch,
        supervisorMode: process.env.OPENCLAW_SUPERVISOR_MODE || "unset",
        openclaw: { pkgRoot: p.pkgRoot, source: p.pkgSource, version: p.pkgVersion, npmPrefix: p.npmPrefix },
        installer: { installerBin: p.installerBin, patchReceipt: receipt },
        gatewayPort: port,
        services,
        profile: {
          name: p.profile || "default",
          source: p.profileSource,
          stateDir: p.stateDir,
          configPath: p.configPath,
          service: p.serviceName,
        },
        gateway: {
          owner,
          configuredPort,
          portAnsweredByOther: !owner.alive && healthz.ok,
          live: owner.alive && healthz.ok,
          ready: owner.alive && Boolean(readyz.json?.ready),
          healthzStatus: healthz.status,
          readyzStatus: readyz.status,
          failing: readyz.json?.failing ?? [],
        },
        sms: {
          configured: Boolean(smsChannel),
          enabled: smsChannel
            ? smsChannel.enabled === false
              ? false
              : Boolean(smsChannel.enabled === true || smsChannel.myNumber || smsChannel.allowFrom)
            : false,
          paused: smsChannel?.paused === true,
          transport: smsChannel?.transport || "local",
          tsmsSendInstalled: hasLocalTsmsSend(),
          handlerLinked: fs.existsSync(path.join(p.smsHandlersDir, smsHandlerEntryName(p))),
        },
      };

      if (opts.json) {
        process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
        return;
      }

      process.stdout.write("=== OpenClaw Termux Status ===\n");
      process.stdout.write("Platform:     " + payload.platform + "/" + payload.arch + " (supervisor=" + payload.supervisorMode + ")\n");
      process.stdout.write("OpenClaw:     " + (p.pkgVersion || "unknown") + " at " + p.pkgRoot + " (" + p.pkgSource + ")\n");
      process.stdout.write(
        "PatchReceipt: " + (receipt.fresh ? "fresh (" + receipt.patchCount + " patches, " + receipt.appliedAt + ")" : "stale/missing (" + receipt.reason + ")") + "\n"
      );
      process.stdout.write("Profile:      " + payload.profile.name + " (" + p.profileSource + ") | service " + p.serviceName + "\n");
      const ownerText = owner.alive
        ? "owner " + owner.ownerProcessId + " (this profile)"
        : payload.gateway.portAnsweredByOther
          ? "port answered by another process; this profile has no running Gateway"
          : "not running";
      process.stdout.write(
        "Gateway:      port " + port + " | live=" + payload.gateway.live + " | ready=" + payload.gateway.ready + " | " + ownerText + "\n"
      );
      if (payload.services.length > 0) {
        process.stdout.write("Services:\n");
        for (const s of payload.services) {
          process.stdout.write("  - " + s.service + ": " + s.raw + (s.downFile ? " [down]" : "") + "\n");
        }
      }
      process.stdout.write(
        "SMS/MMS:      configured=" + payload.sms.configured +
        " | enabled=" + payload.sms.enabled +
        " | paused=" + payload.sms.paused +
        " | transport=" + payload.sms.transport +
        " | tsms-send=" + payload.sms.tsmsSendInstalled + "\n"
      );
    });

  root
    .command("setup")
    .description("Write idempotent Termux runit service scripts (openclaw, svlogd, logcat-persist)")
    .option("--force", "Repoint an existing openclaw service at this install/profile")
    .action(async (opts) => {
      if (process.platform !== "android" && !process.env.OPENCLAW_TERMUX_ALLOW_NON_ANDROID) {
        throw new Error("openclaw termux setup is intended for Android/Termux (set OPENCLAW_TERMUX_ALLOW_NON_ANDROID=1 to test elsewhere).");
      }
      const res = setupRunitServices(process.env, { force: Boolean(opts.force) });
      for (const line of res.actions) {
        process.stdout.write("[termux] " + line + "\n");
      }
    });

  root
    .command("start")
    .description("Remove down file, start runit service, and wait for Gateway /healthz")
    .option("--wait-seconds <n>", "Seconds to poll /healthz before returning", "60")
    .action(async (opts) => {
      const p = resolveTermuxPaths();
      const out = await runSvCommand("up", p.serviceName);
      process.stdout.write(out + "\n");
      const port = readGatewayPort(p);
      const maxWait = Math.max(1, Number(opts.waitSeconds) || 60);
      const deadline = Date.now() + maxWait * 1000;
      while (Date.now() < deadline) {
        const h = await probeLocalHttpJson(port, "/healthz", 2000);
        if (h.ok) {
          process.stdout.write("[termux] Gateway is live on 127.0.0.1:" + port + "\n");
          return;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      process.stdout.write("[termux] Service started; Gateway still warming up (check 'openclaw termux status').\n");
    });

  root
    .command("stop")
    .description("Stop runit service until start or reboot (matches systemd stop; use 'disable' to stay off across reboot)")
    .option("--timeout <sec>", "Seconds to wait before escalating to sv force-stop", "20")
    .option("--persist", "Also write persistent down file (same as 'openclaw termux disable')")
    .action(async (opts) => {
      const stopTimeoutSec = Math.max(1, Number(opts.timeout) || 20);
      const writeDown = Boolean(opts.persist);
      const res = await stopServiceBounded(process.env, { stopTimeoutSec, writeDown });
      if (!res.stopped) {
        throw new Error(
          res.paths.serviceName + " failed to stop cleanly or release gateway.state.lock after escalation"
        );
      }
      process.stdout.write(
        "[termux] " +
          res.paths.serviceName +
          " stopped cleanly" +
          (res.escalated ? " (escalated to sv force-stop)" : "") +
          (writeDown
            ? " — down file written (stays off across reboot until 'openclaw termux start' or 'enable').\n"
            : " (will resume on reboot; use 'openclaw termux disable' to stay off across reboot).\n")
      );
    });

  root
    .command("disable")
    .description("Write persistent down file and stop runit service (stays off across reboot)")
    .option("--timeout <sec>", "Seconds to wait before escalating to sv force-stop", "20")
    .action(async (opts) => {
      const stopTimeoutSec = Math.max(1, Number(opts.timeout) || 20);
      const res = await stopServiceBounded(process.env, { stopTimeoutSec, writeDown: true });
      if (!res.stopped) {
        throw new Error(
          res.paths.serviceName + " failed to stop cleanly or release gateway.state.lock after escalation"
        );
      }
      process.stdout.write(
        "[termux] " +
          res.paths.serviceName +
          " disabled and stopped" +
          (res.escalated ? " (escalated to sv force-stop)" : "") +
          " — down file written (stays off across reboot).\n"
      );
    });

  root
    .command("enable")
    .description("Remove persistent down file so runit starts the Gateway on next boot (does not start now)")
    .action(() => {
      const p = resolveTermuxPaths();
      const downPath = path.join(p.svdir, p.serviceName, "down");
      fs.rmSync(downPath, { force: true });
      process.stdout.write("[termux] " + p.serviceName + " enabled for next boot (run 'openclaw termux start' to start now).\n");
    });

  root
    .command("restart")
    .description("Safely stop (waiting for gateway.state.lock release) and start the runit-supervised Gateway")
    .option("--stop-timeout <sec>", "Seconds to wait before escalating to sv force-stop", "20")
    .option("--wait-seconds <n>", "Seconds to poll /readyz after start", "120")
    .action(async (opts) => {
      const stopTimeoutSec = Math.max(1, Number(opts.stopTimeout) || 20);
      const stopRes = await stopServiceBounded(process.env, { stopTimeoutSec, writeDown: false });
      if (!stopRes.stopped) {
        throw new Error(
          "Aborting restart: " + stopRes.paths.serviceName + " did not exit or release gateway.state.lock"
        );
      }
      process.stdout.write(
        "[termux] Old Gateway stopped" +
          (stopRes.escalated ? " (escalated to sv force-stop)" : "") +
          "; starting fresh instance...\n"
      );
      await runSvCommand("up", stopRes.paths.serviceName);
      const port = readGatewayPort(stopRes.paths);
      const maxWait = Math.max(1, Number(opts.waitSeconds) || 120);
      const deadline = Date.now() + maxWait * 1000;
      while (Date.now() < deadline) {
        const r = await probeLocalHttpJson(port, "/readyz", 2000);
        if (r.ok) {
          process.stdout.write("[termux] Gateway /readyz HTTP 200 on 127.0.0.1:" + port + "\n");
          return;
        }
        await new Promise((r2) => setTimeout(r2, 2000));
      }
      process.stdout.write("[termux] Restart issued; Gateway still warming up (check 'openclaw termux status').\n");
    });

  root
    .command("logs")
    .description("Show or follow svlogd logs for the profile's OpenClaw service")
    .option("-f, --follow", "Follow logs live")
    .option("-n, --lines <n>", "Lines to show", "50")
    .action(async (opts) => {
      const p = resolveTermuxPaths();
      const logFile = path.join(p.logdir, "sv", p.serviceName, "current");
      if (!fs.existsSync(logFile)) {
        throw new Error("Log file not found: " + logFile);
      }
      const args = opts.follow ? ["-n", String(opts.lines), "-f", logFile] : ["-n", String(opts.lines), logFile];
      await new Promise((resolve, reject) => {
        const child = spawn("tail", args, { stdio: "inherit" });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("tail exited " + code))));
      });
    });

  root
    .command("patch")
    .description("Apply Android compatibility patches via openclaw-termux-install")
    .argument("[modules...]", "Optional patch names")
    .option("--dry-run", "Preview without mutating dist/")
    .option("--include-optional", "Include optional patches")
    .action(async (modules, opts) => {
      const p = resolveTermuxPaths();
      if (!p.installerBin) {
        throw new Error("openclaw-termux-install not found.");
      }
      const args = ["patch", "--pkg-root", p.pkgRoot, "--prefix", p.prefix];
      if (opts.dryRun) args.push("--dry-run");
      if (opts.includeOptional) args.push("--include-optional");
      if (Array.isArray(modules) && modules.length > 0) args.push(...modules);
      await new Promise((resolve, reject) => {
        const child = spawn(p.installerBin, args, { stdio: "inherit", env: buildTermuxChildEnv(p) });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("patch exited " + code))));
      });
    });

  root
    .command("probe")
    .description("Run live behavioural probes via openclaw-termux-install")
    .option("--json", "Emit JSON output")
    .action(async (opts) => {
      const p = resolveTermuxPaths();
      if (!p.installerBin) {
        throw new Error("openclaw-termux-install not found.");
      }
      const args = ["probe", "--pkg-root", p.pkgRoot, "--prefix", p.prefix];
      if (opts.json) args.push("--json");
      await new Promise((resolve, reject) => {
        const child = spawn(p.installerBin, args, { stdio: "inherit", env: buildTermuxChildEnv(p) });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("probe exited " + code))));
      });
    });

  root
    .command("env")
    .description("List key names in the profile's .env file (values hidden)")
    .action(() => {
      const p = resolveTermuxPaths();
      if (!fs.existsSync(p.envPath)) {
        process.stdout.write("[termux] No .env file at " + p.envPath + "\n");
        return;
      }
      const lines = fs.readFileSync(p.envPath, "utf8").split(/\r?\n/);
      process.stdout.write("Env keys in " + p.envPath + ":\n");
      for (const line of lines) {
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/);
        if (m) process.stdout.write("  " + m[1] + "\n");
      }
    });

  root
    .command("doctor")
    .description("Check patch receipt freshness, then run openclaw doctor with Termux env")
    .option("--fix", "Pass --fix to openclaw doctor")
    .action(async (opts) => {
      const p = resolveTermuxPaths();
      const receipt = readPatchReceipt(p);
      if (!receipt.fresh) {
        process.stdout.write(
          "[termux] WARN: patch receipt is stale/missing (" +
            receipt.reason +
            "). Run 'openclaw termux patch' (or ~/.local/bin/openclaw-termux-install patch) before doctor --fix.\n"
        );
      } else {
        process.stdout.write("[termux] Patch receipt fresh (" + receipt.patchCount + " patches, " + receipt.appliedAt + ").\n");
      }
      const args = [path.join(p.pkgRoot, "openclaw.mjs")];
      if (p.profile) args.push("--profile", p.profile);
      args.push("doctor");
      if (opts.fix) args.push("--fix");
      await new Promise((resolve, reject) => {
        const child = spawn("node", args, { stdio: "inherit", env: buildTermuxChildEnv(p) });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("doctor exited " + code))));
      });
    });

  root
    .command("backup")
    .description("Take an offline profile-scoped VACUUM INTO + integrity_check backup")
    .action(async () => {
      const p = resolveTermuxPaths();
      await new Promise((resolve, reject) => {
        const child = spawn(UPGRADE_BIN, ["backup"], { stdio: "inherit", env: buildTermuxChildEnv(p) });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("backup exited " + code))));
      });
    });

  root
    .command("restore")
    .description("Restore a pre-upgrade backup archive (Gateway must be stopped)")
    .argument("<archive>", "Path to openclaw-pre-<ver>-<ts>.tar.gz")
    .action(async (archive) => {
      const p = resolveTermuxPaths();
      await new Promise((resolve, reject) => {
        const child = spawn(UPGRADE_BIN, ["restore", path.resolve(archive)], {
          stdio: "inherit",
          env: buildTermuxChildEnv(p),
        });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("restore exited " + code))));
      });
    });

  root
    .command("update")
    .description("Run tmux-safe detached upgrade (backup -> install -> patch/probe -> doctor --fix -> /readyz 180s)")
    .argument("[version]", "Optional exact version or npm dist-tag")
    .option("--latest", "Install npm dist-tag 'latest'")
    .option("--dry-run", "Preview upgrade steps without modifying state")
    .option("--force", "Reinstall even if target version matches installed")
    .option("--downgrade", "Allow installing an older version")
    .option("--skip-backup", "Skip pre-upgrade VACUUM INTO backup")
    .option("--allow-unhosted", "Allow detached launch outside tmux (not recommended from agent exec)")
    .action(async (version, opts) => {
      const p = resolveTermuxPaths();
      const args = ["upgrade"];
      if (opts.latest) args.push("--latest");
      else if (version) args.push(version);
      if (opts.dryRun) args.push("--dry-run");
      if (opts.force) args.push("--force");
      if (opts.downgrade) args.push("--downgrade");
      if (opts.skipBackup) args.push("--skip-backup");

      if (opts.dryRun) {
        await new Promise((resolve, reject) => {
          const child = spawn(UPGRADE_BIN, args, { stdio: "inherit", env: buildTermuxChildEnv(p) });
          child.on("error", reject);
          child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("dry-run exited " + code))));
        });
        return;
      }

      const activeLock = readUpgradeLock(p);
      if (activeLock) {
        throw new Error("Another upgrade is already running (owner " + activeLock.holder + ").");
      }

      if (!process.env.TMUX && !opts.allowUnhosted) {
        const durableBin = stageDurableUpgrader(p);
        const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
        const envParts = [];
        if (p.profile) envParts.push("OPENCLAW_TERMUX_PROFILE=" + sq(p.profile));
        envParts.push("OPENCLAW_TERMUX_STATE_DIR=" + sq(p.stateDir));
        envParts.push("OPENCLAW_TERMUX_CONFIG_PATH=" + sq(p.configPath));
        envParts.push("OPENCLAW_TERMUX_SERVICE=" + sq(p.serviceName));
        if (p.installerBin) envParts.push("OPENCLAW_TERMUX_INSTALL_BIN=" + sq(p.installerBin));
        const quoted = [...envParts, durableBin, ...args].map((s, idx) => (idx < envParts.length ? s : sq(s))).join(" ");
        throw new Error(
          "Refusing unhosted detached update outside tmux (exec SIGTERM teardown kills --wait-pid handoffs). " +
            "Run inside tmux session 'openclaw-update', e.g.:\n  tmux new-session -A -s openclaw-update " +
            "\"" + quoted + "\"\nOr pass --allow-unhosted if running directly from an interactive SSH shell."
        );
      }

      const staged = stageDurableUpgrader(p);
      const logDir = path.join(p.home, ".local", "state", "openclaw-termux", "logs");
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      const logPath = path.join(logDir, "upgrade-" + Date.now() + ".log");
      const outFd = fs.openSync(logPath, "a", 0o600);
      const child = spawn(staged, [...args, "--wait-pid", String(process.pid)], {
        detached: true,
        stdio: ["ignore", outFd, outFd],
        env: buildTermuxChildEnv(p),
      });
      child.unref();
      fs.closeSync(outFd);
      process.stdout.write("[termux] Detached upgrade staged at " + staged + "\n");
      process.stdout.write("[termux] Follow progress: tail -f " + logPath + "\n");
    });

  // Optional SMS/MMS management (decoupled from core supervision)
  const sms = root.command("sms").description("Optional native SIM SMS/MMS channel management (requires termux-sms)");

  const readTermuxSmsFromNumber = (homeDir) => {
    try {
      const cfgPath = path.join(homeDir, ".config", "termux-sms", "config");
      if (!fs.existsSync(cfgPath)) return "";
      for (const raw of fs.readFileSync(cfgPath, "utf8").split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, "").trim();
        const m = line.match(/^FROM_NUMBER\s*=\s*(\S+)$/i);
        if (m) return m[1].trim();
      }
    } catch {}
    return "";
  };

  sms
    .command("setup")
    .description("Configure termux-sms-channel (generates inboundSecret; optionally toggles /eavesdrop viewer)")
    .option("--my-number <e164>", "SIM E.164 phone number (defaults from ~/.config/termux-sms/config FROM_NUMBER)")
    .option("--allow-from <list>", "Comma-separated E.164 allowlist")
    .option("--secondary-from <list>", "Comma-separated E.164 secondary owner numbers")
    .option("--secondary-warning <text>", "Optional notice sent back to secondaryFrom")
    .option("--reject-message <text>", "Optional reply sent to unlisted senders (empty = silent drop)")
    .option("--enable", "Set channels.termux-sms-channel.enabled = true and paused = false")
    .option("--viewer", "Enable token-gated /eavesdrop viewer")
    .option("--no-viewer", "Disable /eavesdrop viewer (remove eavesdropToken)")
    .action(async (opts) => {
      const p = resolveTermuxPaths();
      if (!fs.existsSync(p.configPath)) {
        throw new Error("Missing " + p.configPath + " (run 'openclaw onboard' first)");
      }
      const existingCfg = readConfigQuiet(p.configPath);
      const existingSms = existingCfg?.channels?.["termux-sms-channel"] ?? {};
      const patch = {};
      if (opts.myNumber) {
        patch.myNumber = opts.myNumber;
      } else if (!existingSms.myNumber) {
        const fallbackNum = readTermuxSmsFromNumber(p.home);
        if (fallbackNum) {
          patch.myNumber = fallbackNum;
          process.stdout.write("[termux] Defaulted myNumber from ~/.config/termux-sms/config FROM_NUMBER (value hidden).\n");
        }
      }
      if (opts.allowFrom) patch.allowFrom = opts.allowFrom;
      if (opts.secondaryFrom !== undefined) {
        patch.secondaryFrom = opts.secondaryFrom.trim() || undefined;
      }
      if (opts.secondaryWarning !== undefined) {
        patch.secondaryWarning = opts.secondaryWarning.trim() || undefined;
      }
      if (opts.rejectMessage !== undefined) {
        patch.rejectMessage = opts.rejectMessage.trim() || undefined;
      }
      if (!existingSms.inboundSecret) {
        patch.inboundSecret = randomBytes(24).toString("hex");
        process.stdout.write("[termux] Generated new inboundSecret in " + p.configPath + " (value hidden).\n");
      }
      if (opts.viewer === true) {
        const tok = existingSms.eavesdropToken || randomBytes(18).toString("hex");
        patch.eavesdropToken = tok;
        const port = readGatewayPort(p);
        process.stdout.write("[termux] /eavesdrop viewer enabled. Open once to set cookie: http://127.0.0.1:" + port + "/eavesdrop?token=<stored-in-openclaw.json>\n");
      } else if (opts.viewer === false) {
        patch.eavesdropToken = undefined;
      }
      if (opts.enable) {
        patch.paused = false;
      }
      setSmsConfigFile(p.configPath, opts.enable ? true : undefined, patch);
      if (hasLocalTsmsSend() && fs.existsSync(HANDLER_BIN)) {
        const durableHandler = resolveDurableHandlerBin(p);
        fs.mkdirSync(p.smsHandlersDir, { recursive: true, mode: 0o700 });
        const linkPath = path.join(p.smsHandlersDir, smsHandlerEntryName(p));
        try {
          fs.unlinkSync(linkPath);
        } catch {}
        fs.symlinkSync(durableHandler, linkPath);
        process.stdout.write("[termux] Linked handler: " + linkPath + " -> " + durableHandler + "\n");
      } else {
        process.stdout.write("[termux] Note: tsms-send not found locally; SMS/MMS requires termux-sms on local transport or transport='ssh'.\n");
      }
      process.stdout.write("[termux] Restart via 'openclaw termux restart' to apply channel config.\n");
    });

  sms
    .command("on")
    .description("Resume SMS/MMS channel (sets paused = false)")
    .action(() => {
      const p = resolveTermuxPaths();
      setSmsConfigFile(p.configPath, true, { paused: false });
      process.stdout.write("[termux] SMS/MMS resumed (paused=false). Restart if needed.\n");
    });

  sms
    .command("off")
    .description("Pause SMS/MMS channel WITHOUT disabling the whole plugin (sets paused = true)")
    .action(() => {
      const p = resolveTermuxPaths();
      setSmsConfigFile(p.configPath, undefined, { paused: true });
      process.stdout.write("[termux] SMS/MMS paused (paused=true; plugin and 'openclaw termux' commands stay active).\n");
    });
}
