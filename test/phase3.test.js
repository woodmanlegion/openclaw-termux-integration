import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildOpenClawRunScript,
  resolveOpenClawProfile,
  waitForServiceStopped,
  readPhase2Receipt,
} from "../dist/runit.js";
import { compareVersions, newestVersion } from "../lib/version.js";

test("profile resolution maps default and named profiles to isolated runit service names", () => {
  const def = resolveOpenClawProfile({}, "/home/tester", ["node", "openclaw.mjs"]);
  assert.equal(def.serviceName, "openclaw");
  assert.equal(def.isDefault, true);
  assert.equal(def.stateDir, "/home/tester/.openclaw");

  const named = resolveOpenClawProfile({}, "/home/tester", ["node", "openclaw.mjs", "--profile", "work"]);
  assert.equal(named.serviceName, "openclaw-work");
  assert.equal(named.isDefault, false);
  assert.equal(named.stateDir, "/home/tester/.openclaw-work");
});

test("buildOpenClawRunScript exports external-supervisor env and includes Phase 2 receipt self-heal", () => {
  const script = buildOpenClawRunScript({
    prefix: "/data/data/com.termux/files/usr",
    home: "/data/data/com.termux/files/home",
    pkgRoot: "/data/data/com.termux/files/usr/lib/node_modules/openclaw",
    stateDir: "/data/data/com.termux/files/home/.openclaw",
    configPath: "/data/data/com.termux/files/home/.openclaw/openclaw.json",
    envPath: "/data/data/com.termux/files/home/.openclaw/.env",
    userBin: "/data/data/com.termux/files/home/.local/bin",
    workspaceBin: "/data/data/com.termux/files/home/.openclaw/workspace/bin",
    profile: null,
    isDefaultProfile: true,
  });
  assert.match(script, /OPENCLAW_SUPERVISOR_MODE=external/);
  assert.match(script, /OPENCLAW_SERVICE_REPAIR_POLICY=external/);
  assert.match(script, /OPENCLAW_CHILD_OOM_SCORE_ADJ=0/);
  assert.match(script, /openclaw-termux-install/);
  assert.match(script, /exec node .*openclaw\.mjs.* gateway run/);
});

test("waitForServiceStopped escalates to sv force-stop when process stays stuck", async () => {
  const calls = [];
  let forced = false;
  const res = await waitForServiceStopped(
    { serviceName: "openclaw", stateDir: "/tmp/fake" },
    {
      timeoutSec: 1,
      pollMs: 50,
      forceAfterTimeout: true,
      svFn: async (action, svc) => {
        calls.push([action, svc]);
        if (action === "force-stop") forced = true;
      },
      statusFn: async () => [{ running: !forced }],
      ownerFn: () => ({ alive: !forced }),
    }
  );
  assert.equal(res.stopped, true);
  assert.equal(res.escalated, true);
  assert.deepEqual(calls, [["force-stop", "openclaw"]]);
});

test("readPhase2Receipt detects fresh vs stale version mismatch", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-p3-rcpt-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "2026.12.20" }));
    assert.equal(readPhase2Receipt({ pkgRoot: dir, pkgVersion: "2026.12.20" }).fresh, false);

    fs.writeFileSync(
      path.join(dir, ".openclaw-termux-patches.json"),
      JSON.stringify({
        openclawVersion: "2026.12.20",
        appliedAt: new Date().toISOString(),
        appliedAtMs: Date.now() + 5000,
        patches: [{ name: "pid-ns-unsupported" }],
      })
    );
    const ok = readPhase2Receipt({ pkgRoot: dir, pkgVersion: "2026.12.20" });
    assert.equal(ok.fresh, true);
    assert.equal(ok.patchCount, 1);

    const stale = readPhase2Receipt({ pkgRoot: dir, pkgVersion: "2026.12.21" });
    assert.equal(stale.fresh, false);
    assert.equal(stale.reason, "version-mismatch");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("version comparison and newest helper handle prereleases", () => {
  assert.equal(compareVersions("2026.12.20", "2026.12.21-beta.3"), -1);
  assert.equal(newestVersion("2026.12.20", "2026.12.21-beta.3"), "2026.12.21-beta.3");
});
