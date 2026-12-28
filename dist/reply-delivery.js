/**
 * reply-delivery.js — Unified outbound SMS/MMS reply delivery & persistent failure tracking.
 *
 * Pure Node stdlib helper (no openclaw/plugin-sdk imports) so unit tests exercise every branch.
 * - Routes payload.mediaUrl / payload.mediaUrls through sendMms() (preserving allowFrom & sendRoots).
 * - Routes payload.text through sendSms().
 * - Never rethrows outbound delivery failures back into inbound-queue drain() (which would re-run
 *   side-effecting agent turns and risk duplicate replies). Instead, persists each failed part
 *   atomically (0700 dir / 0600 files) in <stateDir>/termux-sms-outbound-failed/.
 * - If a failed part cannot be saved either, reports that and carries on with the remaining parts.
 * - Viewer events and stderr get a safe reason only. Command stderr stays in the private record.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describeDeliveryError, describeMediaRef, outboundError, privateErrorDetail } from "./delivery-errors.js";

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
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {}
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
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
  if (!s) throw outboundError("termux-sms-channel: empty media path", "empty media path");
  if (/^https?:\/\//i.test(s)) {
    throw outboundError(
      "termux-sms-channel: remote media URLs are not supported directly (download locally within sendRoots first)",
      "remote media URLs are not supported"
    );
  }
  if (/^file:\/\//i.test(s)) {
    return fileURLToPath(s);
  }
  if (!path.isAbsolute(s)) {
    return path.resolve(s);
  }
  return s;
}

/** Error text with any command stderr, for the 0600 failure record only. */
function rawErrorText(err) {
  const message = String(err?.message ?? err ?? "unknown error");
  const detail = privateErrorDetail(err);
  return detail ? `${message}: ${detail}` : message;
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
    error: rawErrorText(error),
  };
  writeJsonAtomic(filePath, record);
  return { id, filePath, record };
}

/** Save and report one failed part. Never throws, so the remaining parts still get their turn. */
function handleFailedPart({ part, error, failureDir, logEntry, runtime, onError, nowFn }) {
  const label = part.kind.toUpperCase();
  const reason = describeDeliveryError(error);
  // The viewer renders only an event's text.
  const event = { type: "outbound_failed", kind: part.kind, error: reason, text: `[${label} not delivered: ${reason}]` };
  let saved;
  try {
    saved = recordFailedOutboundReply({ dir: failureDir, ...part, error, nowFn });
  } catch (saveErr) {
    logEntry({ ...event, id: null, timestamp: new Date(nowFn()).toISOString() }, runtime);
    onError(
      `outbound ${label} delivery failed (${reason}) and could not be saved in ${failureDir} (${describeDeliveryError(saveErr)}); this part is lost`
    );
    return { id: null, filePath: null, record: null };
  }
  logEntry({ ...event, id: saved.id, timestamp: saved.record.failedAt }, runtime);
  onError(`outbound ${label} delivery failed (${reason}); saved for retry/inspection at ${saved.filePath}`);
  return saved;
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
  const failPart = (part, error) =>
    failures.push(
      handleFailedPart({ part: { replyTo, context, ...part }, error, failureDir, logEntry, runtime, onError, nowFn })
    );
  let sentCount = 0;

  if (text) {
    let sent = false;
    try {
      await sendSmsFn(replyTo, text, tag ? { tag, smsCfg } : { smsCfg });
      sent = true;
      sentCount++;
    } catch (err) {
      failPart({ kind: "sms", text, tag }, err);
    }
    // Only show a message in the viewer once it has gone out.
    if (sent) logEntry({ type: "outbound", text, timestamp: new Date(nowFn()).toISOString() }, runtime);
  }

  for (const mediaUrl of mediaUrls) {
    logEntry(
      { type: "outbound", kind: "mms", mediaUrl: describeMediaRef(mediaUrl), timestamp: new Date(nowFn()).toISOString() },
      runtime
    );
    try {
      const localPath = resolveLocalMediaPath(mediaUrl);
      await sendMmsFn(replyTo, localPath, { tag: tag || "mms-reply", smsCfg, pluginCfg });
      sentCount++;
    } catch (err) {
      failPart({ kind: "mms", mediaUrl, tag: tag || "mms-reply" }, err);
    }
  }

  return { sentCount, failedCount: failures.length, failures };
}

/**
 * Send an attachment, then its caption as a separate SMS.
 *
 * Throws only if the attachment itself fails. Once the carrier has accepted it, a failed caption is
 * saved like any other failed part instead: rethrowing would invite a retry that sends the
 * attachment twice.
 */
export async function sendMediaWithCaption({
  to,
  mediaUrl,
  caption,
  smsCfg = {},
  pluginCfg = {},
  tag = "message-tool",
  sendSmsFn,
  sendMmsFn,
  failureDir = resolveOutboundFailureDir(),
  onError = (msg) => process.stderr.write(`[termux-plugin] ${msg}\n`),
  nowFn = () => Date.now(),
}) {
  await sendMmsFn(to, resolveLocalMediaPath(mediaUrl), { tag, smsCfg, pluginCfg });
  const text = String(caption ?? "").trim();
  if (!text) return { captionFailure: null };
  try {
    await sendSmsFn(to, text, { tag, smsCfg });
    return { captionFailure: null };
  } catch (error) {
    const part = { replyTo: to, kind: "sms", text, tag, context: "media-caption" };
    return {
      captionFailure: handleFailedPart({ part, error, failureDir, logEntry: () => {}, onError, nowFn }),
    };
  }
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
      // JSON.parse errors quote the file, which holds the message.
      const reason = err instanceof SyntaxError ? "not valid JSON" : describeDeliveryError(err);
      onError(`cannot read failed outbound record ${full}: ${reason}`);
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
        throw outboundError("empty failed outbound payload", "empty failed outbound payload");
      }
      fs.unlinkSync(full);
      sent++;
    } catch (err) {
      failed++;
      try {
        writeJsonAtomic(full, {
          ...rec,
          attempts: Number(rec.attempts || 1) + 1,
          lastAttemptAt: new Date(nowFn()).toISOString(),
          error: rawErrorText(err),
        });
      } catch {}
      onError(`retry failed for ${full}: ${describeDeliveryError(err)}`);
    }
  }
  return { retried, sent, failed };
}
