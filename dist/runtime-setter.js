import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import { dispatchInboundDirectDm } from "openclaw/plugin-sdk/channel-inbound";
import { registerPluginHttpRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { sendSms, sendMms, hasLocalTsmsSend, resolveChannelTransport } from "./outbound.js";
import { describeDeliveryError } from "./delivery-errors.js";
import { deliverOutboundReply, resolveOutboundFailureDir } from "./reply-delivery.js";
import { resolveProfileWorkspace } from "./runit.js";
import { createInboundQueue, isValidInboundEvent } from "./inbound-queue.js";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_HTML = path.resolve(__dirname, "..", "eavesdrop", "viewer.html");

const MIME_MAP = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
};

const { setRuntime, getRuntime } = createPluginRuntimeStore({
  pluginId: "openclaw-termux-integration",
  errorMessage: "Termux SMS/MMS runtime not initialized",
});

let routesRegistered = false;
let lastPeer = null;
let pendingSlashNotes = [];
const sseClients = new Set();
let inboundQueue = null;
let latestRuntime = null;

function resolveInboundQueueDir() {
  const stateDir =
    process.env.OPENCLAW_TERMUX_STATE_DIR ||
    process.env.OPENCLAW_STATE_DIR ||
    path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "termux-sms-pending");
}

function getInboundQueue(runtime) {
  latestRuntime = runtime;
  if (!inboundQueue) {
    inboundQueue = createInboundQueue({
      queueDir: resolveInboundQueueDir(),
      processItem: async (kind, message) => {
        const rt = latestRuntime ?? runtime;
        if (kind === "sms") await processSmsMessage(message, rt);
        else if (kind === "mms") await processMmsMessage(message, rt);
      },
      onError: (msg) => process.stderr.write("[termux-plugin] " + msg + "\n"),
    });
  }
  return inboundQueue;
}

export function getSmsRuntimeOptional() {
  try {
    return getRuntime();
  } catch {
    return null;
  }
}

function getConfig(runtime) {
  return runtime?.config?.current?.() ?? {};
}

function getPluginConfig(runtime) {
  return getConfig(runtime)?.plugins?.entries?.["openclaw-termux-integration"]?.config ?? {};
}

function getChannelConfig(runtime) {
  return getConfig(runtime)?.channels?.["termux-sms-channel"] ?? {};
}

function listConfiguredModels(cfg) {
  const out = [];
  const seen = new Set();
  const d = cfg?.agents?.defaults?.model;
  if (typeof d === "string" && d) {
    seen.add(d);
    out.push({ id: d, vision: false });
  } else if (d && typeof d === "object") {
    for (const id of [d.primary, ...(d.fallbacks ?? [])].filter(Boolean)) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, vision: false });
      }
    }
  }
  const defaultsMap = cfg?.agents?.defaults?.models ?? {};
  for (const id of Object.keys(defaultsMap)) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push({ id, vision: false });
    }
  }
  const providers = cfg?.models?.providers ?? {};
  for (const [provId, prov] of Object.entries(providers)) {
    for (const m of prov?.models ?? []) {
      const fullId = provId + "/" + m.id;
      const vision = Array.isArray(m.input) && m.input.includes("image");
      const existing = out.find((x) => x.id === fullId);
      if (existing) existing.vision ||= vision;
      else {
        seen.add(fullId);
        out.push({ id: fullId, vision });
      }
    }
  }
  return out;
}

function effectiveDefaultModel(cfg) {
  const m = cfg?.agents?.defaults?.model;
  if (typeof m === "string") return { primary: m, fallbacks: [] };
  if (m && typeof m === "object") {
    return { primary: m.primary ?? "unknown", fallbacks: Array.isArray(m.fallbacks) ? m.fallbacks : [] };
  }
  return { primary: "unknown", fallbacks: [] };
}

function ssePublish(eventName, data) {
  const payload = "event: " + eventName + "\ndata: " + JSON.stringify(data) + "\n\n";
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function logEntry(entry, runtime) {
  const cfg = getConfig(runtime);
  ssePublish("message", {
    ...entry,
    model: effectiveDefaultModel(cfg).primary,
    sessionId: lastPeer ? "sms:" + lastPeer.slice(-4) : "ready",
    timestamp: entry.timestamp ?? new Date().toISOString(),
  });
}

function reportRecordError(err) {
  process.stderr.write("[termux-plugin] SMS session record failed: " + (err?.message ?? String(err)) + "\n");
}

function reportDispatchError(err, info) {
  process.stderr.write("[termux-plugin] SMS " + (info?.kind ?? "reply") + " delivery failed: " + (err?.message ?? String(err)) + "\n");
}

const warnedOnce = new Set();

function warnOnce(key, message) {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  process.stderr.write("[termux-plugin] WARNING: " + message + "\n");
}

function secretMatches(got, expected) {
  if (!got || !expected) return false;
  const a = createHash("sha256").update(String(got)).digest();
  const b = createHash("sha256").update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

function allowList(smsCfg) {
  return String(smsCfg.allowFrom ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function isAllowed(sender, smsCfg) {
  const allowed = allowList(smsCfg);
  if (allowed.length === 0) {
    warnOnce("allowFrom", "channels.termux-sms-channel.allowFrom is empty, so every inbound SMS/MMS is refused. Set it with 'openclaw termux sms setup --allow-from <e164,...>'.");
    return false;
  }
  return allowed.includes(sender);
}

function resolveSecondary(sender, smsCfg) {
  if (!smsCfg.secondaryFrom) return null;
  const secondary = String(smsCfg.secondaryFrom).split(",").map((s) => s.trim()).filter(Boolean);
  if (!secondary.includes(sender)) return null;
  const canonical = String(smsCfg.allowFrom ?? "").split(",")[0].trim();
  return canonical || null;
}

function instanceName(smsCfg) {
  const configured = String(smsCfg?.instanceName ?? "").trim();
  if (configured) return configured;
  const host = String(os.hostname?.() ?? "").trim();
  return host && host !== "localhost" ? host : "openclaw-termux";
}

function drainPendingSlashNotes() {
  if (pendingSlashNotes.length === 0) return "";
  const commands = pendingSlashNotes.join(", ");
  pendingSlashNotes = [];
  return "[Context: " + commands + " ran since your last turn -- handled directly, already replied to. Not part of this message; no action needed.]\n\n";
}

const HELP_TEXT = [
  "/status       — system & channel status",
  "/help         — command list",
  "/models       — list configured models",
  "/model [id]   — show or switch default model",
  "/new [prompt] — start a fresh conversation",
  "/reset        — alias for /new",
].join("\n");

async function handleSlashCommand(body, replyTo, runtime) {
  if (!body.startsWith("/")) return false;
  const [cmd, ...rest] = body.trim().split(/\s+/);
  const arg = rest.join(" ").trim();
  const cmdLower = cmd.toLowerCase();
  const smsCfg = getChannelConfig(runtime);

  if (cmdLower !== "/new" && cmdLower !== "/reset") {
    pendingSlashNotes.push(body);
  }

  const slashEntry = {
    type: "slash",
    command: body,
    sender: replyTo,
    reply: null,
    timestamp: new Date().toISOString(),
  };

  const reply = async (text) => {
    try {
      await sendSms(replyTo, text, { tag: "slash", smsCfg });
    } catch (err) {
      const reason = describeDeliveryError(err);
      logEntry(
        {
          type: "outbound_failed",
          kind: "sms",
          error: reason,
          text: `[SMS not delivered: ${reason}]`,
          timestamp: new Date().toISOString(),
        },
        runtime
      );
      throw err;
    }
    slashEntry.reply = text;
    logEntry(slashEntry, runtime);
  };

  switch (cmdLower) {
    case "/status": {
      const cfg = getConfig(runtime);
      const eff = effectiveDefaultModel(cfg);
      const t = resolveChannelTransport(smsCfg);
      await reply(instanceName(smsCfg) + " (" + (runtime?.version ?? "openclaw") + ")\nmodel: " + eff.primary + "\nSMS: " + (smsCfg.myNumber ?? "?") + " [" + t.mode + "]");
      return true;
    }
    case "/help":
      await reply(HELP_TEXT);
      return true;
    case "/models": {
      const cfg = getConfig(runtime);
      const cur = effectiveDefaultModel(cfg).primary;
      const models = listConfiguredModels(cfg);
      const lines = models.map((m) => m.id + (m.vision ? " [vision]" : "") + (m.id === cur ? " *" : ""));
      await reply(lines.length ? lines.join("\n") + "\n* = default" : "No models listed in config.");
      return true;
    }
    case "/model": {
      const cfg = getConfig(runtime);
      const eff = effectiveDefaultModel(cfg);
      if (!arg) {
        const fb = eff.fallbacks.length ? "\nfallbacks: " + eff.fallbacks.join(", ") : "";
        await reply("Current default: " + eff.primary + fb);
        return true;
      }
      if (!runtime?.config?.mutateConfigFile) {
        await reply("Runtime config mutation unavailable on this host.");
        return true;
      }
      const models = listConfiguredModels(cfg);
      const match = models.find((m) => m.id === arg || m.id.endsWith("/" + arg)) ?? (arg.includes("/") ? { id: arg } : null);
      if (!match) {
        await reply("Unknown model: " + arg + "\nUse /models or pass provider/model.");
        return true;
      }
      await runtime.config.mutateConfigFile({
        afterWrite: { mode: "auto" },
        mutate(draft) {
          draft.agents ??= {};
          draft.agents.defaults ??= {};
          const prev = draft.agents.defaults.model;
          if (prev && typeof prev === "object") {
            prev.primary = match.id;
          } else {
            draft.agents.defaults.model = { primary: match.id };
          }
        },
      });
      await reply("Default model set: " + match.id);
      return true;
    }
    case "/new":
    case "/reset": {
      pendingSlashNotes = [];
      logEntry({ type: "reset", command: body, timestamp: new Date().toISOString() }, runtime);
      await dispatchInboundDirectDm({
        cfg: getConfig(runtime),
        channel: "termux-sms-channel",
        accountId: "default",
        peer: { kind: "direct", id: replyTo },
        channelLabel: "SMS",
        conversationLabel: replyTo,
        rawBody: body,
        bodyForAgent: arg || "You are starting a new conversation. Greet the user briefly in plain text.",
        commandBody: body,
        commandAuthorized: true,
        senderAddress: smsCfg.myNumber ?? "",
        recipientAddress: replyTo,
        senderId: replyTo,
        messageId: "reset-" + Date.now(),
        timestamp: Date.now(),
        deliver: async (payload) => {
          await deliverOutboundReply({
            replyTo,
            payload,
            smsCfg,
            pluginCfg: getPluginConfig(runtime),
            context: "reset",
            tag: "slash",
            sendSmsFn: sendSms,
            sendMmsFn: sendMms,
            logEntry,
            runtime,
            failureDir: resolveOutboundFailureDir(),
          });
        },
        onRecordError: reportRecordError,
        onDispatchError: reportDispatchError,
      });
      return true;
    }
    default:
      await reply("Unknown command: " + cmd + "\n" + HELP_TEXT);
      return true;
  }
}

async function processSmsMessage(msg, runtime) {
  const cfg = getConfig(runtime);
  const smsCfg = getChannelConfig(runtime);
  const myNumber = String(smsCfg.myNumber ?? "").trim();
  const sender = String(msg?.sender ?? "").trim();
  const body = String(msg?.body ?? "").trim();
  if (!sender || !body) return;

  const canonicalReplyTo = resolveSecondary(sender, smsCfg);
  if (canonicalReplyTo) {
    const warn = String(smsCfg.secondaryWarning ?? "").trim();
    if (warn) sendSms(sender, warn, { smsCfg }).catch(() => {});
  } else if (!isAllowed(sender, smsCfg)) {
    const reject = String(smsCfg.rejectMessage ?? "").trim();
    if (reject && allowList(smsCfg).length > 0) sendSms(sender, reject, { smsCfg, allowUnlisted: true }).catch(() => {});
    return;
  }

  const replyTo = canonicalReplyTo ?? sender;
  lastPeer = replyTo;
  const parsedDate = new Date(msg.date);
  const timestamp = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();

  logEntry({ type: "inbound", sender, text: body, timestamp }, runtime);

  if (await handleSlashCommand(body, replyTo, runtime)) return;

  await dispatchInboundDirectDm({
    cfg,
    channel: "termux-sms-channel",
    accountId: "default",
    peer: { kind: "direct", id: replyTo },
    channelLabel: "SMS",
    conversationLabel: replyTo,
    rawBody: body,
    bodyForAgent: drainPendingSlashNotes() + body,
    commandBody: body,
    commandAuthorized: false,
    senderAddress: myNumber,
    recipientAddress: replyTo,
    senderId: sender,
    messageId: String(msg.id ?? Date.now()),
    timestamp: new Date(timestamp).getTime(),
    deliver: async (payload) => {
      await deliverOutboundReply({
        replyTo,
        payload,
        smsCfg,
        pluginCfg: getPluginConfig(runtime),
        context: "sms",
        sendSmsFn: sendSms,
        sendMmsFn: sendMms,
        logEntry,
        runtime,
        failureDir: resolveOutboundFailureDir(),
      });
    },
    onRecordError: reportRecordError,
    onDispatchError: reportDispatchError,
  });
}

async function processMmsMessage(mms, runtime) {
  const cfg = getConfig(runtime);
  const smsCfg = getChannelConfig(runtime);
  const myNumber = String(smsCfg.myNumber ?? "").trim();
  const sender = String(mms?.sender ?? "").trim();
  const parts = Array.isArray(mms?.parts) ? mms.parts : [];
  if (!sender) return;

  const canonicalReplyTo = resolveSecondary(sender, smsCfg);
  if (canonicalReplyTo) {
    const warn = String(smsCfg.secondaryWarning ?? "").trim();
    if (warn) sendSms(sender, warn, { smsCfg }).catch(() => {});
  } else if (!isAllowed(sender, smsCfg)) {
    const reject = String(smsCfg.rejectMessage ?? "").trim();
    if (reject && allowList(smsCfg).length > 0) sendSms(sender, reject, { smsCfg, allowUnlisted: true }).catch(() => {});
    return;
  }

  const replyTo = canonicalReplyTo ?? sender;
  lastPeer = replyTo;
  const timestamp = mms.date ? new Date(Number(mms.date) * 1000).toISOString() : new Date().toISOString();

  if (smsCfg.hookScript) {
    for (const part of parts) {
      if (part.saved_path) {
        execFileP(smsCfg.hookScript, [part.mime || "", part.saved_path], { timeout: 30_000 }).catch(() => {});
      }
    }
  }

function resolveMediaStagingDir() {
  const stateDir =
    process.env.OPENCLAW_TERMUX_STATE_DIR ||
    process.env.OPENCLAW_STATE_DIR ||
    path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "media", "inbound-termux-sms");
}

function stageInboundMediaForOpenClaw(srcPath) {
  try {
    const realSrc = fs.realpathSync(srcPath);
    const st = fs.statSync(realSrc);
    if (!st.isFile()) return srcPath;
    try {
      fs.chmodSync(realSrc, 0o600);
    } catch {}
    const stageDir = resolveMediaStagingDir();
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(path.dirname(stageDir), 0o700);
      fs.chmodSync(stageDir, 0o700);
    } catch {}
    const hash = createHash("sha256").update(realSrc).digest("hex").slice(0, 12);
    const base = path.basename(realSrc).replace(/[^A-Za-z0-9._-]/g, "_") || "media";
    const dst = path.join(stageDir, hash + "-" + base);
    if (!fs.existsSync(dst)) {
      const tmp = dst + ".tmp." + process.pid;
      fs.copyFileSync(realSrc, tmp);
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, dst);
    } else {
      try {
        fs.chmodSync(dst, 0o600);
      } catch {}
    }
    return dst;
  } catch (err) {
    process.stderr.write(
      "[termux-plugin] inbound MMS media staging failed (" + (err?.message ?? String(err)) + "); using original path\n"
    );
    return srcPath;
  }
}

  const imageParts = parts.filter((p) => /^image\//i.test(p.mime ?? "") && p.saved_path);
  const textParts = parts.filter((p) => p.text);

  logEntry(
    {
      type: "inbound",
      sender,
      text: textParts.map((p) => p.text).join("\n") || null,
      images: imageParts.map((p) => ({ path: p.saved_path, mime: p.mime })),
      timestamp,
    },
    runtime
  );

  const stagedImagePaths = imageParts.map((p) => stageInboundMediaForOpenClaw(p.saved_path));

  const lines = [];
  if (imageParts.length > 0) {
    lines.push("[MMS — " + imageParts.length + " image(s) received]");
    for (const staged of stagedImagePaths) lines.push("Image: " + staged);
  }
  for (const p of textParts) lines.push("Text: " + String(p.text).slice(0, 500));
  for (const p of parts.filter((x) => !/^image\//i.test(x.mime ?? "") && !x.text && x.saved_path)) {
    lines.push("Attachment: " + p.saved_path + " (" + p.mime + ")");
  }

  const extraContext = {};
  if (stagedImagePaths.length > 0) {
    extraContext.MediaPath = stagedImagePaths[0];
    extraContext.MediaType = imageParts[0].mime;
    if (stagedImagePaths.length > 1) {
      extraContext.MediaPaths = stagedImagePaths;
      extraContext.MediaTypes = imageParts.map((p) => p.mime);
    }
  }

  const rawSummary = "[MMS received — " + parts.length + " part(s)]";
  await dispatchInboundDirectDm({
    cfg,
    channel: "termux-sms-channel",
    accountId: "default",
    peer: { kind: "direct", id: replyTo },
    channelLabel: "SMS",
    conversationLabel: replyTo,
    rawBody: rawSummary,
    bodyForAgent: drainPendingSlashNotes() + (lines.join("\n") || rawSummary),
    commandBody: rawSummary,
    commandAuthorized: false,
    senderAddress: myNumber,
    recipientAddress: replyTo,
    senderId: sender,
    messageId: "mms-" + (mms.id ?? Date.now()),
    timestamp: new Date(timestamp).getTime(),
    extraContext,
    deliver: async (payload) => {
      await deliverOutboundReply({
        replyTo,
        payload,
        smsCfg,
        pluginCfg: getPluginConfig(runtime),
        context: "mms",
        sendSmsFn: sendSms,
        sendMmsFn: sendMms,
        logEntry,
        runtime,
        failureDir: resolveOutboundFailureDir(),
      });
    },
    onRecordError: reportRecordError,
    onDispatchError: reportDispatchError,
  });
}

function readRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = "";
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function isSafeMediaServePath(filePath) {
  try {
    const real = fs.realpathSync(filePath);
    const allowedRoots = [
      path.join(os.homedir(), ".termux-sms"),
      path.join(resolveProfileWorkspace(), "media"),
    ];
    return allowedRoots.some((rootDir) => {
      if (!fs.existsSync(rootDir)) return false;
      const realRoot = fs.realpathSync(rootDir);
      const rel = path.relative(realRoot, real);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    });
  } catch {
    return false;
  }
}

function runDetachedFromHttpAdmission(fn) {
  const launch = () => setImmediate(fn);
  const detached = globalThis[Symbol.for("openclaw.detachedAsyncContext")];
  if (detached && typeof detached.runInAsyncScope === "function") {
    detached.runInAsyncScope(launch);
    return;
  }
  const syms = [
    Symbol.for("openclaw.asyncContext"),
    Symbol.for("openclaw.asyncWorkScope"),
    Symbol.for("openclaw.asyncWorkScopeAncestry"),
  ];
  const exitNext = (i) => {
    if (i >= syms.length) return launch();
    const als = globalThis[syms[i]];
    if (als && typeof als.exit === "function") {
      als.exit(() => exitNext(i + 1));
    } else {
      exitNext(i + 1);
    }
  };
  exitNext(0);
}

const VIEWER_COOKIE = "termux_eavesdrop";

function readCookie(req, name) {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return "";
      }
    }
  }
  return "";
}

function viewerAccess(req, res, runtime) {
  const expected = String(getChannelConfig(runtime).eavesdropToken ?? "").trim();
  if (!expected) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("The /eavesdrop viewer is off. Turn it on with 'openclaw termux sms setup --viewer'.\n");
    return false;
  }
  const got = String(req.headers["x-termux-eavesdrop-token"] ?? "").trim() || readCookie(req, VIEWER_COOKIE);
  if (secretMatches(got, expected)) return true;
  res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("unauthorized\n");
  return false;
}

function registerRoutesOnce(runtime) {
  if (routesRegistered) return;
  routesRegistered = true;

  registerPluginHttpRoute({
    pluginId: "openclaw-termux-integration",
    path: "/termux-sms-channel/inbound",
    auth: "plugin",
    handler: (req, res) => {
      if (req.method !== "POST") return false;
      const smsCfg = getChannelConfig(runtime);
      if (smsCfg.enabled === false || smsCfg.paused === true) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "termux-sms-channel is off" }));
        return true;
      }
      const expectedSecret = String(smsCfg.inboundSecret ?? "").trim();
      if (!expectedSecret) {
        warnOnce("inboundSecret", "channels.termux-sms-channel.inboundSecret is not set, so /termux-sms-channel/inbound refuses every message. Run 'openclaw termux sms setup' to generate one.");
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "inboundSecret is not configured; run 'openclaw termux sms setup'" }));
        return true;
      }
      const got = String(req.headers["x-termux-sms-secret"] ?? "").trim();
      if (!secretMatches(got, expectedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return true;
      }
      readRequestBody(req)
        .then((raw) => {
          let kind, message;
          try {
            ({ kind, message } = JSON.parse(raw));
          } catch (err) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "bad json: " + err?.message }));
            return;
          }
          if (!isValidInboundEvent(kind, message)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid inbound payload: expected kind 'sms'|'mms' and JSON object message" }));
            return;
          }
          const queue = getInboundQueue(runtime);
          let queued;
          try {
            queued = queue.enqueue(kind, message);
          } catch (err) {
            process.stderr.write("[termux-plugin] inbound queue persist failed: " + (err?.message ?? String(err)) + "\n");
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "failed to persist inbound message" }));
            return;
          }
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: true, duplicate: queued.duplicate }));
          runDetachedFromHttpAdmission(() => {
            queue.drain().catch((err) =>
              process.stderr.write("[termux-plugin] inbound queue drain error: " + (err?.message ?? String(err)) + "\n")
            );
          });
        })
        .catch((err) => {
          try {
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err?.message || "request error" }));
          } catch {}
        });
      return true;
    },
  });

  registerPluginHttpRoute({
    pluginId: "openclaw-termux-integration",
    path: "/eavesdrop",
    auth: "plugin",
    handler: (req, res) => {
      if (req.method !== "GET") return false;
      const query = (req.url ?? "").match(/[?&]token=([^&]*)/);
      if (query) {
        const expected = String(getChannelConfig(runtime).eavesdropToken ?? "").trim();
        let offered = "";
        try {
          offered = decodeURIComponent(query[1]);
        } catch {}
        if (expected && secretMatches(offered, expected)) {
          res.writeHead(303, {
            "Set-Cookie": VIEWER_COOKIE + "=" + encodeURIComponent(expected) + "; Path=/eavesdrop; HttpOnly; SameSite=Strict",
            Location: "/eavesdrop",
            "Cache-Control": "no-store",
          });
          res.end();
          return true;
        }
      }
      if (!viewerAccess(req, res, runtime)) return true;
      try {
        const html = fs.readFileSync(VIEWER_HTML, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } catch {
        res.writeHead(404);
        res.end("viewer.html not found");
      }
      return true;
    },
  });

  registerPluginHttpRoute({
    pluginId: "openclaw-termux-integration",
    path: "/eavesdrop/events",
    auth: "plugin",
    handler: (req, res) => {
      if (req.method !== "GET") return false;
      if (!viewerAccess(req, res, runtime)) return true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const cfg = getConfig(runtime);
      const meta = JSON.stringify({
        model: effectiveDefaultModel(cfg).primary,
        sessionId: lastPeer ? "sms:" + lastPeer.slice(-4) : "ready",
      });
      res.write("event: meta\ndata: " + meta + "\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return true;
    },
  });

  registerPluginHttpRoute({
    pluginId: "openclaw-termux-integration",
    path: "/eavesdrop/media",
    auth: "plugin",
    handler: (req, res) => {
      if (req.method !== "GET") return false;
      if (!viewerAccess(req, res, runtime)) return true;
      const m = (req.url ?? "").match(/[?&]path=([^&]*)/);
      const file = m ? decodeURIComponent(m[1]) : null;
      if (!file || !isSafeMediaServePath(file)) {
        res.writeHead(404);
        res.end("not found");
        return true;
      }
      const mime = MIME_MAP[path.extname(file).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime });
      fs.createReadStream(file).pipe(res);
      return true;
    },
  });
}

export function setSmsRuntime(runtime) {
  setRuntime(runtime);
  const cfg = getConfig(runtime);
  const smsCfg = cfg?.channels?.["termux-sms-channel"];
  const t = resolveChannelTransport(smsCfg ?? {});

  if (smsCfg?.enabled && t.mode === "local" && !hasLocalTsmsSend()) {
    process.stderr.write(
      "[termux-plugin] WARNING: termux-sms-channel is enabled in local mode, but ~/.local/bin/tsms-send is missing.\n"
    );
  }
  registerRoutesOnce(runtime);
  if (smsCfg?.enabled !== false && smsCfg?.paused !== true) {
    const queue = getInboundQueue(runtime);
    queue.drain().catch((err) =>
      process.stderr.write("[termux-plugin] startup inbound queue drain error: " + (err?.message ?? String(err)) + "\n")
    );
    // Replay any handler-side outage backlog once the Gateway starts up (best-effort, non-blocking).
    try {
      const handlerPath = path.join(os.homedir(), ".local", "libexec", "openclaw-termux", "handler", "termux-sms-channel-handler");
      if (fs.existsSync(handlerPath)) {
        const timer = setTimeout(() => {
          execFile(handlerPath, ["--replay"], { timeout: 25_000 }, () => {});
        }, 2_000);
        if (typeof timer.unref === "function") timer.unref();
      }
    } catch {}
  }
}
