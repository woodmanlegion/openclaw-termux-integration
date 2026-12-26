import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, npmInstallScriptFlags, resolveChannelTag } from "../lib/version.js";
import { isReceiptFresh, runPatches } from "../lib/patch-engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PATCHES_DIR = path.resolve(__dirname, "..", "patches");

test("version comparison and npm >= 12 allow-scripts flag", () => {
  assert.equal(compareVersions("2026.12.20", "2026.12.18"), 1);
  assert.equal(compareVersions("2026.12.21-beta.2", "2026.12.21-beta.3"), -1);
  assert.equal(compareVersions("2026.12.20", "2026.12.20"), 0);
  assert.equal(resolveChannelTag("stable"), "latest");
  assert.equal(resolveChannelTag("beta"), "beta");
  assert.equal(resolveChannelTag("extended-stable"), "extended-stable");
  assert.deepEqual(npmInstallScriptFlags("12.2.3"), ["--allow-scripts=openclaw"]);
  assert.deepEqual(npmInstallScriptFlags("11.12.0"), []);
});

test("pid-ns-unsupported patches Shapes A, B, and C, is non-mutating on --dry-run, and is idempotent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-p2-test-"));
  const dist = path.join(root, "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "2026.12.20" }));

  const shapeA = 'const x=e.platform===`linux`?{pidNsInode:fs.readlinkSync(`/proc/self/ns/pid`).match(/^pid:\\[(\\d+)\\]$/u)?.[1]}:{};';
  const shapeB = 'const t=e.platform===`linux`?wr.readlinkSync(`/proc/self/ns/pid`):e.platform;';
  const shapeC = 'import{readlinkSync}from"node:fs";\nconst n=t.platform===`linux`?readlinkSync(`/proc/self/ns/pid`):null;';
  const safeD = 'async function readPidNamespace(){return process.platform===`linux`?await u.readlink(`/proc/self/ns/pid`).catch(()=>null):null}';

  fs.writeFileSync(path.join(dist, "shape-a.mjs"), shapeA);
  fs.writeFileSync(path.join(dist, "shape-b.mjs"), shapeB);
  fs.writeFileSync(path.join(dist, "shape-c.mjs"), shapeC);
  fs.writeFileSync(path.join(dist, "temp-artifact-cleanup.mjs"), safeD);

  try {
    // 1. dry-run must NOT mutate files or write receipt
    const dry = await runPatches({
      distDir: dist,
      patchesDir: PATCHES_DIR,
      onlyNames: ["pid-ns-unsupported"],
      dryRun: true,
      strict: true,
      log: () => {},
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.results[0].changedFiles, 3);
    assert.equal(dry.results[0].sites, 3);
    assert.equal(dry.results[0].unrecognized, 0);
    assert.equal(fs.readFileSync(path.join(dist, "shape-a.mjs"), "utf8"), shapeA);
    assert.equal(fs.existsSync(path.join(root, ".openclaw-termux-patches.json")), false);

    // 2. real apply patches all 3 files and writes receipt
    const real = await runPatches({
      distDir: dist,
      patchesDir: PATCHES_DIR,
      onlyNames: ["pid-ns-unsupported"],
      dryRun: false,
      strict: true,
      log: () => {},
    });
    assert.equal(real.ok, true);
    assert.equal(real.results[0].changedFiles, 3);
    assert.equal(isReceiptFresh(root, ["pid-ns-unsupported"]).ok, true);
    const patchedC = fs.readFileSync(path.join(dist, "shape-c.mjs"), "utf8");
    assert.match(patchedC, /statSync\}/);
    assert.match(patchedC, /\/\*pidns-pr195664\*\//);

    // 3. re-run is idempotent (0 changes)
    const rerun = await runPatches({
      distDir: dist,
      patchesDir: PATCHES_DIR,
      onlyNames: ["pid-ns-unsupported"],
      dryRun: false,
      strict: true,
      log: () => {},
    });
    assert.equal(rerun.ok, true);
    assert.equal(rerun.results[0].changedFiles, 0);
    assert.equal(rerun.results[0].alreadyPatched, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("host-env-security strips backtick and quoted LD_ cleanly from blockedPrefixes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-p2-env-"));
  const dist = path.join(root, "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "2026.12.20" }));
  fs.writeFileSync(path.join(dist, "env.mjs"), "const p={blockedPrefixes:[`DYLD_`,`LD_`,`BASH_FUNC_`]};");

  try {
    const res = await runPatches({
      distDir: dist,
      patchesDir: PATCHES_DIR,
      onlyNames: ["host-env-security"],
      dryRun: false,
      log: () => {},
    });
    assert.equal(res.ok, true);
    assert.equal(fs.readFileSync(path.join(dist, "env.mjs"), "utf8"), "const p={blockedPrefixes:[`DYLD_`,`BASH_FUNC_`]};");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
