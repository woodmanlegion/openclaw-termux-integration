import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { outboundError, transportError } from "./delivery-errors.js";
import { resolveProfileWorkspace } from "./runit.js";

const execFileRaw = promisify(execFile);

async function execFileP(command, args, options) {
  try {
    return await execFileRaw(command, args, options);
  } catch (err) {
    throw transportError(command, err);
  }
}

export const DEFAULT_TERMUX_HOME = "/data/data/com.termux/files/home";
export const DEFAULT_TERMUX_PREFIX = "/data/data/com.termux/files/usr";

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

export function resolveChannelTransport(smsCfg = {}) {
  const mode = smsCfg.transport === "ssh" ? "ssh" : "local";
  const home = process.platform === "android"
    ? (process.env.HOME || DEFAULT_TERMUX_HOME)
    : DEFAULT_TERMUX_HOME;
  const prefix = process.platform === "android"
    ? (process.env.PREFIX || DEFAULT_TERMUX_PREFIX)
    : DEFAULT_TERMUX_PREFIX;
  return {
    mode,
    sshTarget: String(smsCfg.sshTarget || "").trim(),
    sshPort: String(smsCfg.sshPort || 8022),
    remoteHome: home,
    remotePrefix: prefix,
    tsmsSendPath: `${home}/.local/bin/tsms-send`,
  };
}

export function hasLocalTsmsSend() {
  const home = process.env.HOME || DEFAULT_TERMUX_HOME;
  return fs.existsSync(`${home}/.local/bin/tsms-send`);
}

export function assertOutboundRecipientAllowed(to, smsCfg = {}) {
  const clean = String(to || "").trim();
  if (!/^\+?[0-9]{7,15}$/.test(clean)) {
    throw outboundError(`termux-sms-channel: invalid E.164 recipient: ${clean}`, "invalid recipient number");
  }
  const allowRaw = [smsCfg.allowFrom, smsCfg.secondaryFrom].filter(Boolean).join(",");
  const allowed = allowRaw.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length === 0) {
    throw outboundError(
      "termux-sms-channel: outbound refused — allowFrom and secondaryFrom are both empty",
      "allowFrom and secondaryFrom are both empty"
    );
  }
  if (!allowed.includes(clean)) {
    throw outboundError(
      `termux-sms-channel: recipient ${clean} is not in allowFrom/secondaryFrom`,
      "recipient is not in allowFrom/secondaryFrom"
    );
  }
  return clean;
}

export function resolveSafeOutboundFile(filePath, pluginCfg = {}) {
  const resolved = path.resolve(String(filePath || ""));
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw outboundError(
      `termux_mms_send: regular file not found (symlinks refused): ${resolved}`,
      "attachment is not a regular file (symlinks refused)"
    );
  }
  const realFile = fs.realpathSync(resolved);
  const stateDir =
    process.env.OPENCLAW_TERMUX_STATE_DIR ||
    process.env.OPENCLAW_STATE_DIR ||
    path.join(os.homedir(), ".openclaw");
  const defaultRoots = [
    resolveProfileWorkspace(),
    path.join(os.homedir(), ".termux-sms/media"),
    path.join(stateDir, "media", "inbound-termux-sms"),
  ];
  const roots = pluginCfg.sendRoots
    ? String(pluginCfg.sendRoots).split(":").map((s) => s.trim()).filter(Boolean)
    : defaultRoots;

  const ok = roots.some((r) => {
    try {
      const realRoot = fs.realpathSync(path.resolve(r));
      const rel = path.relative(realRoot, realFile);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  });
  if (!ok) {
    throw outboundError(
      `termux_mms_send: file path outside permitted sendRoots: ${realFile}`,
      "attachment is outside the permitted sendRoots"
    );
  }
  return realFile;
}

function assertNotPaused(smsCfg) {
  if (smsCfg?.paused === true) {
    throw outboundError(
      "termux-sms-channel is off; 'openclaw termux sms on' turns it back on",
      "SMS is off; 'openclaw termux sms on' turns it back on"
    );
  }
}

export async function sendSms(to, text, { tag, smsCfg = {}, allowUnlisted = false } = {}) {
  assertNotPaused(smsCfg);
  let target;
  if (allowUnlisted) {
    target = String(to || "").trim();
    if (!/^\+?[0-9]{7,15}$/.test(target)) {
      throw outboundError(`termux-sms-channel: invalid E.164 recipient: ${target}`, "invalid recipient number");
    }
  } else {
    target = assertOutboundRecipientAllowed(to, smsCfg);
  }
  const t = resolveChannelTransport(smsCfg);
  const args = tag ? ["sms", target, String(text), "--tag", tag] : ["sms", target, String(text)];

  if (t.mode === "ssh") {
    if (!t.sshTarget) throw outboundError("termux-sms-channel: sshTarget is required when transport='ssh'", "sshTarget is not set");
    const remoteCmd = [t.tsmsSendPath, ...args].map(shQuote).join(" ");
    await execFileP(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-p", t.sshPort, t.sshTarget, remoteCmd],
      { timeout: 45_000 }
    );
    return;
  }

  await execFileP(t.tsmsSendPath, args, { timeout: 30_000 });
}

export async function sendMms(to, filePath, { tag = "mms-tool", smsCfg = {}, pluginCfg = {} } = {}) {
  assertNotPaused(smsCfg);
  const target = assertOutboundRecipientAllowed(to, smsCfg);
  const realFile = resolveSafeOutboundFile(filePath, pluginCfg);
  const t = resolveChannelTransport(smsCfg);

  if (t.mode === "ssh") {
    if (!t.sshTarget) throw outboundError("termux-sms-channel: sshTarget is required when transport='ssh'", "sshTarget is not set");
    const base = path.basename(realFile).replace(/[^A-Za-z0-9._-]/g, "_");
    const remoteStage = `${t.remotePrefix}/tmp/oc-mms-${Date.now()}-${base}`;
    await execFileP(
      "scp",
      ["-o", "BatchMode=yes", "-P", t.sshPort, realFile, `${t.sshTarget}:${remoteStage}`],
      { timeout: 45_000 }
    );
    try {
      const remoteCmd = [t.tsmsSendPath, "mms", target, remoteStage, "--tag", tag].map(shQuote).join(" ");
      await execFileP(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-p", t.sshPort, t.sshTarget, remoteCmd],
        { timeout: 90_000 }
      );
    } finally {
      await execFileP(
        "ssh",
        ["-o", "BatchMode=yes", "-p", t.sshPort, t.sshTarget, `rm -f ${shQuote(remoteStage)}`],
        { timeout: 10_000 }
      ).catch(() => {});
    }
    return;
  }

  await execFileP(t.tsmsSendPath, ["mms", target, realFile, "--tag", tag], { timeout: 60_000 });
}
