/**
 * version.js — Compare OpenClaw package versions, resolve channels, and detect npm >= 12 flags.
 * Unified canonical copy shared by installer, upgrader, plugin CLI, and tests.
 */
import { pathToFileURL } from "node:url";

export const CHANNEL_TO_TAG = Object.freeze({
  stable: "latest",
  latest: "latest",
  beta: "beta",
  "extended-stable": "extended-stable",
});

export function parseVersion(value) {
  const m = String(value ?? "").trim().match(/^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return { nums: m[1].split(".").map(Number), pre: m[2] ? m[2].split(".") : null };
}

function comparePre(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const an = /^\d+$/.test(a[i]);
    const bn = /^\d+$/.test(b[i]);
    if (an && bn) {
      const d = Number(a[i]) - Number(b[i]);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (an !== bn) {
      return an ? -1 : 1;
    } else if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
}

export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return comparePre(pa.pre, pb.pre);
}

export function newestVersion(a, b) {
  const c = compareVersions(a, b);
  if (c === null) return parseVersion(a) ? a : parseVersion(b) ? b : "";
  return c >= 0 ? a : b;
}

export function resolveChannelTag(channel = "stable") {
  const key = String(channel).trim().toLowerCase();
  const tag = CHANNEL_TO_TAG[key];
  if (!tag) {
    throw new Error(`Unsupported channel '${channel}' (expected: stable, beta, extended-stable)`);
  }
  return tag;
}

export function npmInstallScriptFlags(npmVersion) {
  const parsed = parseVersion(npmVersion);
  if (parsed && parsed.nums[0] >= 12) {
    return ["--allow-scripts=openclaw"];
  }
  return [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === "compare") {
    const c = compareVersions(a, b);
    process.stdout.write((c === null ? "unknown" : String(c)) + "\n");
  } else if (cmd === "newest") {
    process.stdout.write(newestVersion(a, b) + "\n");
  } else {
    process.stderr.write("usage: version.js compare <a> <b> | newest <a> <b>\n");
    process.exit(2);
  }
}
