/**
 * patch-engine.js — Audited OpenClaw dist/ patch runner with true non-mutating --dry-run,
 * strict unrecognized-site reporting, atomic writes, and explicit patch receipt generation.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clearDistWalkCache, walkDistFiles } from "./dist-walk.js";

export const RECEIPT_FILENAME = ".openclaw-termux-patches.json";

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function readPackageVersion(pkgRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
    return pkg.version || "unknown";
  } catch {
    return "unknown";
  }
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

export function readReceipt(pkgRoot) {
  const p = path.join(pkgRoot, RECEIPT_FILENAME);
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function isReceiptFresh(pkgRoot, expectedPatchNames = []) {
  const receipt = readReceipt(pkgRoot);
  if (!receipt) return { ok: false, reason: "receipt-missing" };
  const currentVersion = readPackageVersion(pkgRoot);
  if (receipt.openclawVersion !== currentVersion) {
    return { ok: false, reason: `version-mismatch (${receipt.openclawVersion} vs ${currentVersion})` };
  }
  let pkgMtimeMs = 0;
  try {
    pkgMtimeMs = fs.statSync(path.join(pkgRoot, "package.json")).mtimeMs;
  } catch {}
  if (pkgMtimeMs > (receipt.appliedAtMs || 0) + 1000) {
    return { ok: false, reason: "package-json-newer-than-receipt" };
  }
  const appliedSet = new Set((receipt.patches || []).map((p) => p.name));
  const missing = expectedPatchNames.filter((n) => !appliedSet.has(n));
  if (missing.length > 0) {
    return { ok: false, reason: `missing-patches: ${missing.join(",")}` };
  }
  return { ok: true, receipt };
}

export async function loadPatchModules(patchesDir, { onlyNames = [], includeOptional = false } = {}) {
  const entries = fs
    .readdirSync(patchesDir)
    .filter((f) => f.endsWith(".js"))
    .sort();
  const mods = [];
  for (const file of entries) {
    const modPath = path.resolve(patchesDir, file);
    const mod = await import(pathToFileURL(modPath).href);
    const patch = mod.default || mod;
    const name = patch.name || path.basename(file, ".js");
    if (onlyNames.length > 0) {
      if (!onlyNames.includes(name) && !onlyNames.includes(path.basename(file, ".js"))) continue;
    } else if (patch.optional && !includeOptional) {
      continue;
    }
    mods.push({ name, file, patch });
  }
  if (onlyNames.length > 0) {
    const foundNames = new Set(mods.flatMap((m) => [m.name, path.basename(m.file, ".js")]));
    const unknown = onlyNames.filter((n) => !foundNames.has(n));
    if (unknown.length > 0) {
      throw new Error(`Unknown patch module(s): ${unknown.join(", ")}`);
    }
  }
  return mods;
}

export async function runPatches({
  distDir,
  patchesDir,
  onlyNames = [],
  includeOptional = false,
  dryRun = false,
  strict = true,
  log = (msg) => console.log(msg),
}) {
  const absDist = path.resolve(distDir);
  const pkgRoot = path.dirname(absDist);
  const prefix = process.env.PREFIX || "/data/data/com.termux/files/usr";
  clearDistWalkCache();
  const files = walkDistFiles(absDist);
  const mods = await loadPatchModules(patchesDir, { onlyNames, includeOptional });

  if (mods.length === 0) {
    throw new Error(`No patch modules selected from ${patchesDir}`);
  }

  const results = [];
  let hasError = false;

  for (const { name, patch } of mods) {
    log(`[patch-engine] ${name}${dryRun ? " (dry-run)" : ""}: ${patch.description || ""}`);
    if (typeof patch.transform !== "function") {
      hasError = true;
      results.push({ name, ok: false, error: "missing transform() export" });
      log(`  ERROR: ${name} missing transform()`);
      continue;
    }

    const r = await patch.transform({
      distDir: absDist,
      pkgRoot,
      files,
      prefix,
      dryRun,
      strict,
      readFile: (p) => fs.readFileSync(p, "utf8"),
      writeFile: (p, nextContent) => {
        if (!dryRun) writeAtomic(p, nextContent);
      },
    });

    const ok = !r.error && (!strict || (r.unrecognized ?? 0) === 0);
    if (!ok) hasError = true;

    const summary =
      `sites=${r.sites ?? 0} changedFiles=${r.changedFiles ?? 0} alreadyPatched=${r.alreadyPatched ?? 0}` +
      ((r.unrecognized ?? 0) > 0 ? ` unrecognized=${r.unrecognized}` : "") +
      ((r.skippedSafe ?? 0) > 0 ? ` skippedSafe=${r.skippedSafe}` : "");

    if (r.error) {
      log(`  FAIL: ${r.error}`);
    } else if (strict && (r.unrecognized ?? 0) > 0) {
      log(`  FAIL (strict): ${summary}`);
      for (const detail of r.unrecognizedDetails || []) {
        log(`    unrecognized: ${detail}`);
      }
    } else if ((r.changedFiles ?? 0) > 0) {
      log(`  ${dryRun ? "WOULD PATCH" : "PATCHED"}: ${summary}`);
    } else if ((r.alreadyPatched ?? 0) > 0) {
      log(`  OK (already patched): ${summary}`);
    } else {
      log(`  NOTE (0 changes): ${summary}`);
    }

    results.push({
      name,
      ok,
      changedFiles: r.changedFiles ?? 0,
      sites: r.sites ?? 0,
      alreadyPatched: r.alreadyPatched ?? 0,
      unrecognized: r.unrecognized ?? 0,
      unrecognizedDetails: r.unrecognizedDetails || [],
      error: r.error || null,
      digest: sha256(String(patch.version || "1") + ":" + name),
    });
  }

  let receiptPath = null;
  if (!dryRun && !hasError) {
    const receipt = {
      schema: 1,
      tool: "openclaw-termux-2-install",
      openclawVersion: readPackageVersion(pkgRoot),
      appliedAt: new Date().toISOString(),
      appliedAtMs: Date.now(),
      distFileCount: files.length,
      patches: results.map(({ name, changedFiles, sites, alreadyPatched, digest }) => ({
        name,
        changedFiles,
        sites,
        alreadyPatched,
        digest,
      })),
    };
    receiptPath = path.join(pkgRoot, RECEIPT_FILENAME);
    writeAtomic(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
    log(`[patch-engine] receipt written: ${receiptPath}`);
  }

  return {
    ok: !hasError,
    dryRun,
    distFileCount: files.length,
    openclawVersion: readPackageVersion(pkgRoot),
    results,
    receiptPath,
  };
}
