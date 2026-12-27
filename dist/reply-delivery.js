/**
 * reply-delivery.js — Unified outbound SMS/MMS reply delivery & persistent failure tracking.
 *
 * Pure Node stdlib helper (no openclaw/plugin-sdk imports) so unit tests exercise every branch.
 * - Routes payload.mediaUrl / payload.mediaUrls through sendMms() (preserving allowFrom & sendRoots).
 * - Routes payload.text through sendSms().
 * - Never rethrows outbound delivery failures back into inbound-queue drain() (which would re-run
 *   side-effecting agent turns and risk duplicate replies). Instead, persists each failed part
 *   atomically (0700 dir / 0600 files) in <stateDir>/termux-sms-outbound-failed/.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export function resolveOutboundFailureDir(stateDir) {
  const base =
    stateDir ||
    process.env.OPENCLAW_TERMUX_STATE_DIR ||
    process.env.OPENCLAW_STATE_DIR ||
    path.join(os.homedir(), ".openclaw");
  return path.join(base, "termux-sms-outbound-failed");
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
}

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {}
  fs.renameSync(tmp, filePath);
}

export function extractMediaUrls(payload) {
  if (!payload || typeof payload !== "object") return [];
  const raw = [];
  if (typeof payload.mediaUrl === "string" && payload.mediaUrl.trim()) {
    raw.push(payload.mediaUrl.trim());
  }
  if (Array.isArray(payload.mediaUrls)) {
    for (const u of payload.mediaUrls) {
      if (typeof u === "string" && u.trim()) raw.push(u.trim());
    }
  }
  const seen = new Set();
  const out = [];
  for (const u of raw) {
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}

export function resolveLocalMediaPath(ref) {
  const s = String(ref ?? "").trim();
  if (!s) throw new Error("termux-sms-channel: empty media path");
  if (/^https?:\/\//i.test(s)) {
    throw new Error(`termux-sms-channel: remote media URLs are not supported directly (download locally within sendRoots first): ${s}`);
  }
  if (/^file:\/\//i.test(s)) {
    return fileURLToPath(s);
  }
  if (!path.isAbsolute(s)) {
    return path.resolve(s);
  }
  return s;
}

export function recordFailedOutboundReply({
  dir = resolveOutboundFailureDir(),
  replyTo,
  kind,
  text = null,
  mediaUrl = null,
  tag = null,
  context = "sms",
  error,
  attempts = 1,
  nowFn = () => Date.now(),
}) {
  ensurePrivateDir(dir);
  const ts = nowFn();
  const safeKind = kind === "mms" ? "mms" : "sms";
  const id = `${safeKind}-${ts}-${randomBytes(4).toString("hex")}`;
  const filePath = path.join(dir, `${id}.json`);
  const record = {
    id,
    failedAt: new Date(ts).toISOString(),
    replyTo: String(replyTo ?? ""),
    kind: safeKind,
    context,
    tag: tag || null,
    text: text !== null && text !== undefined ? String(text) : null,
    mediaUrl: mediaUrl !== null && mediaUrl !== undefined ? String(mediaUrl) : null,
    attempts,
    error: String(error?.message ?? error ?? "unknown error"),
  };
  writeJsonAtomic(filePath, record);
  return { id, filePath, record };
}

export async function deliverOutboundReply({
  replyTo,
  payload,
  smsCfg = {},
  pluginCfg = {},
  context = "sms",
  tag,
  sendSmsFn,
  sendMmsFn,
  logEntry = () => {},
  runtime,
  failureDir = resolveOutboundFailureDir(),
  onError = (msg) => process.stderr.write(`[termux-plugin] ${msg}\n`),
  nowFn = () => Date.now(),
}) {
  const mediaUrls = extractMediaUrls(payload);
  const text = String(payload?.text ?? "").trim();
  const failures = [];
  let sentCount = 0;

  if (text) {
    logEntry({ type: "outbound", text, timestamp: new Date(nowFn()).toISOString() }, runtime);
    try {
      await sendSmsFn(replyTo, text, tag ? { tag, smsCfg } : { smsCfg });
      sentCount++;
    } catch (err) {
      const saved = recordFailedOutboundReply({
        dir: failureDir,
        replyTo,
        kind: "sms",
        text,
        tag,
        context,
        error: err,
        nowFn,
      });
      failures.push(saved);
      logEntry(
        { type: "outbound_failed", kind: "sms", id: saved.id, error: saved.record.error, timestamp: saved.record.failedAt },
        runtime
      );
      onError(`outbound SMS delivery failed (${saved.record.error}); saved for retry/inspection at ${saved.filePath}`);
    }
  }

  for (const mediaUrl of mediaUrls) {
    logEntry({ type: "outbound", kind: "mms", mediaUrl, timestamp: new Date(nowFn()).toISOString() }, runtime);
    try {
      const localPath = resolveLocalMediaPath(mediaUrl);
      await sendMmsFn(replyTo, localPath, { tag: tag || "mms-reply", smsCfg, pluginCfg });
      sentCount++;
    } catch (err) {
      const saved = recordFailedOutboundReply({
        dir: failureDir,
        replyTo,
        kind: "mms",
        mediaUrl,
        tag: tag || "mms-reply",
        context,
        error: err,
        nowFn,
      });
      failures.push(saved);
      logEntry(
        { type: "outbound_failed", kind: "mms", id: saved.id, error: saved.record.error, timestamp: saved.record.failedAt },
        runtime
      );
      onError(`outbound MMS delivery failed (${saved.record.error}); saved for retry/inspection at ${saved.filePath}`);
    }
  }

  return { sentCount, failedCount: failures.length, failures };
}

export async function retryFailedOutboundReplies({
  dir = resolveOutboundFailureDir(),
  smsCfg = {},
  pluginCfg = {},
  sendSmsFn,
  sendMmsFn,
  onError = (msg) => process.stderr.write(`[termux-plugin] ${msg}\n`),
  nowFn = () => Date.now(),
}) {
  if (!fs.existsSync(dir)) return { retried: 0, sent: 0, failed: 0 };
  const files = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".json") && !n.includes(".tmp."))
    .sort();
  let retried = 0;
  let sent = 0;
  let failed = 0;

  for (const name of files) {
    const full = path.join(dir, name);
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(full, "utf8"));
    } catch (err) {
      failed++;
      onError(`cannot parse failed outbound record ${full}: ${err?.message ?? String(err)}`);
      continue;
    }
    retried++;
    try {
      if (rec.kind === "mms" && rec.mediaUrl) {
        const localPath = resolveLocalMediaPath(rec.mediaUrl);
        await sendMmsFn(rec.replyTo, localPath, { tag: rec.tag || "mms-retry", smsCfg, pluginCfg });
      } else if (rec.text) {
        await sendSmsFn(rec.replyTo, rec.text, rec.tag ? { tag: rec.tag, smsCfg } : { smsCfg });
      } else {
        throw new Error("empty failed outbound payload");
      }
      fs.unlinkSync(full);
      sent++;
    } catch (err) {
      failed++;
      const msg = String(err?.message ?? err ?? "unknown error");
      try {
        writeJsonAtomic(full, {
          ...rec,
          attempts: Number(rec.attempts || 1) + 1,
          lastAttemptAt: new Date(nowFn()).toISOString(),
          error: msg,
        });
      } catch {}
      onError(`retry failed for ${full}: ${msg}`);
    }
  }
  return { retried, sent, failed };
}
