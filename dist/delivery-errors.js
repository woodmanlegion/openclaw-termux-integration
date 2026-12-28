/**
 * delivery-errors.js — Keep message content out of outbound error text.
 *
 * Errors here can reach the /eavesdrop viewer, stderr and OpenClaw's own logs. `publicReason` is
 * the part that is safe to show there. Command stderr is kept off the error object, because loggers
 * serialize error properties, and is only for the 0600 failure record.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const privateDetails = new WeakMap();

export function outboundError(message, publicReason) {
  return Object.assign(new Error(message), { publicReason });
}

/** Command stderr for a failed send. Write it only to the private failure record. */
export function privateErrorDetail(err) {
  return privateDetails.get(err) ?? "";
}

/** A reason that never contains the recipient, message body, media reference or command line. */
export function describeDeliveryError(err) {
  if (typeof err?.publicReason === "string" && err.publicReason) return err.publicReason;
  if (typeof err?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(err.code)) return `system error ${err.code}`;
  return "unexpected error";
}

/** Node's execFile errors repeat the whole command line, so rebuild them without it. */
export function transportError(command, err) {
  const name = String(command).split("/").pop();
  let reason;
  if (err?.killed) reason = `${name} timed out`;
  else if (typeof err?.code === "number") reason = `${name} exited with code ${err.code}`;
  else if (typeof err?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(err.code)) reason = `${name} could not run (${err.code})`;
  else if (err?.signal) reason = `${name} was stopped by ${err.signal}`;
  else reason = `${name} failed`;
  const safe = outboundError(`termux-sms-channel: ${reason}`, reason);
  privateDetails.set(safe, String(err?.stderr ?? "").trim().slice(0, 2000));
  return safe;
}

/** Label a media reference without its directory, query, credentials or inline data. */
export function describeMediaRef(ref) {
  const s = String(ref ?? "").trim();
  if (/^https?:\/\//i.test(s)) {
    try {
      const url = new URL(s);
      return `${url.protocol}//${url.host}/[redacted]`;
    } catch {
      return "[invalid remote URL]";
    }
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s)?.[1]?.toLowerCase();
  if (scheme === "file") {
    try {
      return path.basename(fileURLToPath(s)) || "[empty]";
    } catch {
      return "[invalid file URL]";
    }
  }
  if (scheme) return `${scheme}:[redacted]`;
  return path.basename(s) || "[empty]";
}
