/**
 * doctor-warnings.js — Adapter exposing hardening findings as OpenClaw doctor preview warnings.
 */
import { runHardenAudit } from "./harden.js";

export function collectPreviewWarnings(options = {}) {
  const report = runHardenAudit({ ...options, apply: false });
  return report.checks
    .filter((c) => c.status === "fail" || c.status === "warn")
    .map((c) => `[termux-harden:${c.status}] ${c.id}: ${c.detail}`);
}
