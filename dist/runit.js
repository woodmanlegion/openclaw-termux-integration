import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PATCH_RECEIPT_FILE = ".openclaw-termux-patches.json";

function findOpenClawRoot(start) {
  let dir;
  try {
    dir = fs.realpathSync(start);
    if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  } catch {
    return null;
  }
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      if (pkg?.name === "openclaw" && fs.existsSync(path.join(dir, "openclaw.mjs"))) return dir;
    } catch {}
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function npmGlobalPrefixOf(pkgRoot) {
  const nodeModules = path.dirname(pkgRoot);
  const lib = path.dirname(nodeModules);
  if (
    path.basename(pkgRoot) !== "openclaw" ||
    path.basename(nodeModules) !== "node_modules" ||
    path.basename(lib) !== "lib"
  ) {
    return null;
  }
  return path.dirname(lib);
}

export function resolveOpenClawPackage(env = process.env, prefix = env.PREFIX || "/data/data/com.termux/files/usr") {
  let pkgRoot = null;
  let source = null;
  if (env.OPENCLAW_TERMUX_PKG_ROOT) {
    pkgRoot = findOpenClawRoot(env.OPENCLAW_TERMUX_PKG_ROOT);
    if (!pkgRoot) {
      throw new Error("OPENCLAW_TERMUX_PKG_ROOT does not point at an OpenClaw package: " + env.OPENCLAW_TERMUX_PKG_ROOT);
    }
    source = "OPENCLAW_TERMUX_PKG_ROOT";
  }
  if (!pkgRoot && process.argv[1]) {
    pkgRoot = findOpenClawRoot(process.argv[1]);
    if (pkgRoot) source = "running OpenClaw";
  }
  if (!pkgRoot) {
    pkgRoot = findOpenClawRoot(path.join(PLUGIN_ROOT, "node_modules", "openclaw"));
    if (pkgRoot) source = "plugin peer link";
  }
  if (!pkgRoot) {
    pkgRoot = path.join(prefix, "lib", "node_modules", "openclaw");
    source = "Termux default";
  }
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")).version || null;
  } catch {}
  return { pkgRoot, source, version, npmPrefix: npmGlobalPrefixOf(pkgRoot) };
}

function expandHome(p, home) {
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

function profileFromArgv(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") break;
    if (a === "--dev") return "dev";
    if (a === "--profile" && argv[i + 1]) return argv[i + 1];
    if (a.startsWith("--profile=")) return a.slice("--profile=".length);
  }
  return null;
}

export function resolveOpenClawProfile(env = process.env, home = env.HOME || os.homedir(), argv = process.argv) {
  const envProfile = env.OPENCLAW_PROFILE && env.OPENCLAW_PROFILE !== "default" ? env.OPENCLAW_PROFILE : null;
  const argvProfile = profileFromArgv(argv.slice(2));
  let stateDir;
  let source;
  if (env.OPENCLAW_STATE_DIR) {
    stateDir = path.resolve(expandHome(env.OPENCLAW_STATE_DIR, home));
    source = "OPENCLAW_STATE_DIR";
  } else if (envProfile) {
    stateDir = path.join(home, ".openclaw-" + envProfile);
    source = "OPENCLAW_PROFILE";
  } else if (argvProfile && argvProfile !== "default") {
    stateDir = path.join(home, ".openclaw-" + argvProfile);
    source = "command line";
  } else {
    stateDir = path.join(home, ".openclaw");
    source = "default";
  }
  const configPath = env.OPENCLAW_CONFIG_PATH
    ? path.resolve(expandHome(env.OPENCLAW_CONFIG_PATH, home))
    : path.join(stateDir, "openclaw.json");
  const fromDir = path.basename(stateDir).match(/^\.openclaw-(.+)$/);
  const profile =
    envProfile || (argvProfile && argvProfile !== "default" ? argvProfile : null) || (fromDir ? fromDir[1] : null);
  const isDefault =
    !profile &&
    path.resolve(stateDir) === path.resolve(path.join(home, ".openclaw")) &&
    !env.OPENCLAW_CONFIG_PATH;
  const serviceName = profile ? "openclaw-" + profile.replace(/[^A-Za-z0-9._-]/g, "-") : "openclaw";
  return { profile, stateDir, configPath, source, isDefault, serviceName };
}

function readConfigQuiet(configPath) {
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
}

export function resolveProfileWorkspace(env = process.env, home = env.HOME || os.homedir()) {
  const prof = resolveOpenClawProfile(env, home);
  const cfg = readConfigQuiet(prof.configPath);
  return typeof cfg?.agents?.defaults?.workspace === "string"
    ? path.resolve(expandHome(cfg.agents.defaults.workspace, home))
    : path.join(prof.stateDir, "workspace");
}

export function smsHandlerEntryName(p) {
  if (p.isDefaultProfile) return "termux-sms-channel-handler";
  const tag = p.profile || path.basename(p.stateDir).replace(/^\./, "");
  return "termux-sms-channel-handler-" + tag.replace(/[^A-Za-z0-9._-]/g, "-");
}

export function findInstaller(env = process.env, home = env.HOME || os.homedir()) {
  const candidates = [
    env.OPENCLAW_TERMUX_INSTALL_BIN || null,
    path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "openclaw-termux-install"),
    path.join(home, ".local", "bin", "openclaw-termux-install"),
    path.join(home, ".local", "libexec", "openclaw-termux", "stage-2", "bin", "openclaw-termux-install"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function readPatchReceipt(p) {
  const receiptPath = path.join(p.pkgRoot, PATCH_RECEIPT_FILE);
  try {
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    const pkgMtimeMs = fs.statSync(path.join(p.pkgRoot, "package.json")).mtimeMs;
    const versionMatches = receipt.openclawVersion === p.pkgVersion;
    const notStale = pkgMtimeMs <= (receipt.appliedAtMs || 0) + 1000;
    return {
      present: true,
      fresh: Boolean(versionMatches && notStale),
      reason: !versionMatches
        ? "version-mismatch"
        : !notStale
          ? "package-json-newer-than-receipt"
          : null,
      openclawVersion: receipt.openclawVersion || null,
      appliedAt: receipt.appliedAt || null,
      patchCount: Array.isArray(receipt.patches) ? receipt.patches.length : 0,
      receiptPath,
    };
  } catch {
    return {
      present: false,
      fresh: false,
      reason: "receipt-missing",
      openclawVersion: null,
      appliedAt: null,
      patchCount: 0,
      receiptPath,
    };
  }
}

export function resolveTermuxPaths(env = process.env) {
  const prefix = env.PREFIX || "/data/data/com.termux/files/usr";
  const home = env.HOME || os.homedir();
  const svdir = env.SVDIR || path.join(prefix, "var", "service");
  const logdir = env.LOGDIR || path.join(prefix, "var", "log");
  const openclaw = resolveOpenClawPackage(env, prefix);
  const prof = resolveOpenClawProfile(env, home);
  const workspace = resolveProfileWorkspace(env, home);
  return {
    prefix,
    home,
    svdir,
    logdir,
    pkgRoot: openclaw.pkgRoot,
    pkgSource: openclaw.source,
    pkgVersion: openclaw.version,
    npmPrefix: openclaw.npmPrefix,
    profile: prof.profile,
    profileSource: prof.source,
    isDefaultProfile: prof.isDefault,
    stateDir: prof.stateDir,
    serviceName: prof.serviceName,
    configPath: prof.configPath,
    envPath: path.join(prof.stateDir, ".env"),
    bootDir: path.join(home, ".termux", "boot"),
    logcatDir: path.join(home, ".termux", "logs"),
    backupDir: path.join(home, ".local", "state", "openclaw-termux", "backups"),
    userBin: path.join(home, ".local", "bin"),
    installerBin: findInstaller(env, home),
    workspace,
    workspaceBin: path.join(workspace, "bin"),
    smsHandlersDir: path.join(home, ".config", "termux-sms", "handlers.d"),
  };
}

// Store backups outside $SVDIR/ and ~/.termux/boot/ so runsvdir/Termux:Boot never execute them.
function writeScriptAtomic(targetPath, content, backupDir) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) {
    const cur = fs.readFileSync(targetPath, "utf8");
    if (cur === content) {
      fs.chmodSync(targetPath, 0o700);
      return { changed: false };
    }
    if (backupDir) {
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      const tag = targetPath.replace(/^\//, "").replace(/\//g, "__");
      const bak = path.join(backupDir, `${tag}.bak-${Date.now()}`);
      fs.copyFileSync(targetPath, bak);
      fs.chmodSync(bak, 0o600);
    }
  }
  const tmp = targetPath + ".tmp." + process.pid;
  fs.writeFileSync(tmp, content, { mode: 0o700 });
  fs.renameSync(tmp, targetPath);
  return { changed: true };
}

function shQuote(v) {
  return "'" + String(v).split("'").join("'\\''") + "'";
}

export function buildOpenClawRunScript(p) {
  const stateLines =
    p.profile || p.isDefaultProfile
      ? []
      : [
          "export OPENCLAW_STATE_DIR=" + shQuote(p.stateDir),
          "export OPENCLAW_CONFIG_PATH=" + shQuote(p.configPath),
        ];
  const profileArg = p.profile ? " --profile " + shQuote(p.profile) : "";
  const installerBin = p.installerBin || path.join(p.userBin, "openclaw-termux-install");
  return [
    "#!" + p.prefix + "/bin/sh",
    "# openclaw-termux: pkg=" + p.pkgRoot + " state=" + p.stateDir,
    "export OPENCLAW_EXEC_SHELL_SNAPSHOT=0",
    "export OPENCLAW_CHILD_OOM_SCORE_ADJ=0",
    "export OPENCLAW_SUPERVISOR_MODE=external",
    "export OPENCLAW_SERVICE_REPAIR_POLICY=external",
    ...stateLines,
    'export TMPDIR="${TMPDIR:-' + p.prefix + '/tmp}"',
    'export PATH="' + p.workspaceBin + ":" + p.userBin + ":" + p.prefix + "/bin:" + p.prefix + '/bin/applets:/system/bin"',
    'if [ -z "${LD_PRELOAD:-}" ] && [ -f "' + p.prefix + '/lib/libtermux-exec-ld-preload.so" ]; then',
    '  export LD_PRELOAD="' + p.prefix + '/lib/libtermux-exec-ld-preload.so"',
    "fi",
    'if [ -f "' + p.envPath + '" ]; then',
    "  set -a",
    '  . "' + p.envPath + '"',
    "  set +a",
    "fi",
    "exec 2>&1",
    "# Fast (<100ms) self-heal if a raw npm install overwrote dist/ patches",
    'if ! node -e \'const fs=require("node:fs"),p=require("node:path");const r=process.argv[1];const v=JSON.parse(fs.readFileSync(p.join(r,"package.json"),"utf8")).version;const c=JSON.parse(fs.readFileSync(p.join(r,".openclaw-termux-patches.json"),"utf8"));const m=fs.statSync(p.join(r,"package.json")).mtimeMs;if(c.openclawVersion!==v||m>(c.appliedAtMs||0)+1000)process.exit(1)\' "' + p.pkgRoot + '" 2>/dev/null; then',
    '  if [ -x "' + installerBin + '" ]; then',
    '    echo "[openclaw-termux] patch receipt stale/missing; running openclaw-termux-install patch..."',
    '    "' + installerBin + '" patch --pkg-root "' + p.pkgRoot + '" || echo "[openclaw-termux] WARN: auto-patch failed; continuing startup"',
    '  else',
    '    echo "[openclaw-termux] WARN: patch receipt stale/missing and openclaw-termux-install not found at ' + installerBin + '"',
    '  fi',
    "fi",
    'exec node "' + p.pkgRoot + '/openclaw.mjs"' + profileArg + " gateway run",
    "",
  ].join("\n");
}

export function buildSvlogdRunScript(p) {
  return [
    "#!" + p.prefix + "/bin/sh",
    "pwd=${PWD%/*}",
    "service=${pwd##*/}",
    'mkdir -p "${LOGDIR:-' + p.logdir + '}/sv/$service"',
    'exec svlogd -tt "${LOGDIR:-' + p.logdir + '}/sv/$service"',
    "",
  ].join("\n");
}

export function buildLogcatPersistRunScript(p) {
  return [
    "#!" + p.prefix + "/bin/sh",
    'mkdir -p "' + p.logcatDir + '"',
    "exec 2>&1",
    'exec /system/bin/logcat -b all -v threadtime -f "' + p.logcatDir + '/logcat.txt" -r 51200 -n 5',
    "",
  ].join("\n");
}

export function setupRunitServices(env = process.env, opts = {}) {
  const p = resolveTermuxPaths(env);
  const actions = [];

  const svc = p.serviceName;
  const ocDir = path.join(p.svdir, svc);
  const ocRun = path.join(ocDir, "run");
  const isNew = !fs.existsSync(ocRun);
  if (!isNew) {
    const txt = fs.readFileSync(ocRun, "utf8");
    const marker = txt.match(/^# openclaw-termux: pkg=(.+) state=(.+)$/m);
    const legacy = txt.match(/exec node "([^"]+)\/openclaw\.mjs"/);
    const curPkg = marker ? marker[1] : legacy ? legacy[1] : null;
    const curState = marker ? marker[2] : path.join(p.home, ".openclaw");
    const mismatch = [];
    if (curPkg && path.resolve(curPkg) !== path.resolve(p.pkgRoot)) {
      mismatch.push("the OpenClaw at " + curPkg + " (this command: " + p.pkgRoot + ")");
    }
    if (path.resolve(curState) !== path.resolve(p.stateDir)) {
      mismatch.push("the state at " + curState + " (this command: " + p.stateDir + ")");
    }
    if (mismatch.length > 0 && !opts.force) {
      throw new Error(
        "The " + svc + " service runs " + mismatch.join(" and ") +
          ". Run setup from that install and profile, or pass --force to point the service here."
      );
    }
  }
  actions.push("OpenClaw package: " + p.pkgRoot + " (" + p.pkgSource + ")");
  actions.push("Profile: " + (p.profile || "default") + ", state " + p.stateDir + ", service " + svc);
  fs.mkdirSync(ocDir, { recursive: true, mode: 0o700 });
  if (isNew) {
    fs.writeFileSync(path.join(ocDir, "down"), "");
    actions.push("created " + svc + "/down (stays stopped until 'openclaw termux start')");
  }
  const r1 = writeScriptAtomic(ocRun, buildOpenClawRunScript(p), p.backupDir);
  actions.push(svc + "/run: " + (r1.changed ? "updated" : "unchanged"));
  const r1Log = writeScriptAtomic(path.join(ocDir, "log", "run"), buildSvlogdRunScript(p), p.backupDir);
  actions.push(svc + "/log/run: " + (r1Log.changed ? "updated" : "unchanged"));

  if (fs.existsSync("/system/bin/logcat")) {
    const lcDir = path.join(p.svdir, "logcat-persist");
    const rLc = writeScriptAtomic(path.join(lcDir, "run"), buildLogcatPersistRunScript(p), p.backupDir);
    writeScriptAtomic(path.join(lcDir, "log", "run"), buildSvlogdRunScript(p), p.backupDir);
    actions.push("logcat-persist/run: " + (rLc.changed ? "updated" : "unchanged"));
  }

  fs.mkdirSync(p.bootDir, { recursive: true });
  const bootEntries = fs.readdirSync(p.bootDir).filter((f) => f !== "tclaw-boot" && f !== "openclaw-boot");
  const otherStartsRunit = bootEntries.some((f) => {
    try {
      const txt = fs.readFileSync(path.join(p.bootDir, f), "utf8");
      return (
        txt.includes("runsvdir") ||
        txt.includes("termux-services") ||
        txt.includes("etc/profile") ||
        f.includes("start-services")
      );
    } catch {
      return false;
    }
  });

  if (otherStartsRunit) {
    actions.push("boot: existing Termux:Boot script already starts runit (" + bootEntries.join(", ") + ")");
  } else {
    const bootScript = path.join(p.bootDir, "10-start-services");
    const rBoot = writeScriptAtomic(
      bootScript,
      "#!" + p.prefix + "/bin/sh\nexport PREFIX=" + shQuote(p.prefix) + "\nexport SVDIR=" + shQuote(p.svdir) + '\nexport LD_PRELOAD="' + p.prefix + '/lib/libtermux-exec-ld-preload.so"\ntermux-wake-lock 2>/dev/null || true\n. "' + p.prefix + '/etc/profile.d/start-services.sh"\n',
      p.backupDir
    );
    actions.push("boot: " + bootScript + " " + (rBoot.changed ? "written" : "unchanged"));
  }

  return { paths: p, actions };
}

export async function querySvStatus(services = null, env = process.env) {
  const p = resolveTermuxPaths(env);
  if (!services) services = [p.serviceName, "termux-sms-poll", "sshd", "ollama", "logcat-persist"];
  const results = [];
  for (const svc of services) {
    const unitDir = path.join(p.svdir, svc);
    if (!fs.existsSync(unitDir)) continue;
    try {
      const { stdout } = await execFileP("sv", ["status", svc], {
        env: { ...env, SVDIR: p.svdir },
        timeout: 5000,
      });
      const line = stdout.trim().split("\n")[0] || "";
      results.push({
        service: svc,
        installed: true,
        running: line.startsWith("run:"),
        downFile: fs.existsSync(path.join(unitDir, "down")),
        raw: line,
      });
    } catch (err) {
      results.push({
        service: svc,
        installed: true,
        running: false,
        downFile: fs.existsSync(path.join(unitDir, "down")),
        raw: String(err?.stdout || err?.stderr || err?.message || "sv error").trim(),
      });
    }
  }
  return results;
}

export async function runSvCommand(action, service = null, env = process.env) {
  const p = resolveTermuxPaths(env);
  if (!service) service = p.serviceName;
  const unitDir = path.join(p.svdir, service);
  if (!fs.existsSync(unitDir)) {
    throw new Error("Service directory not found: " + unitDir + " (run 'openclaw termux setup' first)");
  }
  const downPath = path.join(unitDir, "down");
  if (action === "up") {
    if (service === p.serviceName && !fs.existsSync(p.configPath)) {
      throw new Error("Refusing to start " + service + ": missing " + p.configPath + " (run 'openclaw onboard' first)");
    }
    fs.rmSync(downPath, { force: true });
  } else if (action === "down") {
    fs.writeFileSync(downPath, "");
  }
  const { stdout, stderr } = await execFileP("sv", [action, service], {
    env: { ...env, SVDIR: p.svdir },
    timeout: 15_000,
  });
  return (stdout || stderr || "sv " + action + " " + service + ": ok").trim();
}

export async function waitForServiceStopped(
  p,
  {
    timeoutSec = 20,
    forceAfterTimeout = true,
    pollMs = 1000,
    svFn = (action, svc) => runSvCommand(action, svc),
    statusFn = (svc) => querySvStatus([svc]),
    ownerFn = (paths) => readGatewayOwner(paths),
  } = {}
) {
  const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;
  let escalated = false;

  const isClear = async () => {
    const statuses = await statusFn(p.serviceName);
    const svRunning = Boolean(statuses[0]?.running);
    const owner = ownerFn(p);
    return { clear: !svRunning && !owner.alive, svRunning, owner };
  };

  while (Date.now() < deadline) {
    const st = await isClear();
    if (st.clear) return { stopped: true, escalated };
    await new Promise((r) => setTimeout(r, pollMs));
  }

  if (forceAfterTimeout) {
    escalated = true;
    try {
      await svFn("force-stop", p.serviceName);
    } catch {}
    const forceDeadline = Date.now() + 10_000;
    while (Date.now() < forceDeadline) {
      const st = await isClear();
      if (st.clear) return { stopped: true, escalated: true };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  const finalState = await isClear();
  return {
    stopped: finalState.clear,
    escalated,
    svRunning: finalState.svRunning,
    owner: finalState.owner,
  };
}

/**
 * Bounded stop preventing the 2026-12-09 stuck-shutdown overlap bug:
 * writes persistent down file, runs sv down, waits for BOTH runsv exit AND
 * gateway.state.lock release, escalating to sv force-stop if bounded timeout expires.
 */
export async function stopServiceBounded(env = process.env, { stopTimeoutSec = 20, writeDown = true } = {}) {
  const p = resolveTermuxPaths(env);
  const unitDir = path.join(p.svdir, p.serviceName);
  if (!fs.existsSync(unitDir)) {
    throw new Error("Service directory not found: " + unitDir + " (run 'openclaw termux setup' first)");
  }
  const downPath = path.join(unitDir, "down");
  if (writeDown) fs.writeFileSync(downPath, "");
  try {
    await execFileP("sv", ["down", p.serviceName], {
      env: { ...env, SVDIR: p.svdir },
      timeout: 10_000,
    });
  } catch {}
  const res = await waitForServiceStopped(p, {
    timeoutSec: stopTimeoutSec,
    forceAfterTimeout: true,
    svFn: (action, svc) => runSvCommand(action, svc, env),
    statusFn: (svc) => querySvStatus([svc], env),
    ownerFn: (paths) => readGatewayOwner(paths),
  });
  return { paths: p, ...res };
}

export async function probeLocalHttpJson(port, routePath, timeoutMs = 3000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch("http://127.0.0.1:" + port + routePath, { signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, ok: res.ok, json, text };
  } catch (err) {
    return { status: 0, ok: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(t);
  }
}

export function readGatewayPort(p, env = process.env) {
  const fallback = Number(env.OPENCLAW_GATEWAY_PORT) || (p.profile === "dev" ? 19001 : 18789);
  const cfg = readConfigQuiet(p.configPath);
  return Number(cfg?.gateway?.port) || fallback;
}

export function readGatewayOwner(p) {
  const roots = [
    path.join(p.stateDir, "tmp"),
    path.join(p.prefix, "tmp"),
    os.tmpdir(),
    "/tmp",
  ];
  const seen = new Set();
  for (const root of roots) {
    let names = [];
    try {
      names = fs.readdirSync(root).filter((n) => n.startsWith("openclaw-"));
    } catch {
      continue;
    }
    for (const n of names) {
      const lockPath = path.join(root, n, "gateway.state.lock");
      if (seen.has(lockPath)) continue;
      seen.add(lockPath);
      let lock;
      try {
        lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      } catch {
        continue;
      }
      if (!lock?.stateDir || path.resolve(lock.stateDir) !== path.resolve(p.stateDir)) continue;
      const ownerField = "owner" + "Pid";
      const procId = Number(lock[ownerField] ?? lock.pid);
      let alive = false;
      try {
        process.kill(procId, 0);
        alive = true;
      } catch (err) {
        alive = err?.code === "EPERM";
      }
      return {
        found: true,
        ownerProcessId: procId || null,
        port: Number(lock.port) || null,
        alive,
        lockPath,
      };
    }
  }
  return { found: false, ownerProcessId: null, port: null, alive: false, lockPath: null };
}
