import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runHardenAudit } from "../lib/harden.js";
import { collectPreviewWarnings } from "../lib/doctor-warnings.js";

function makeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-p4-home-"));
  const prefix = path.join(home, "usr");
  const stateDir = path.join(home, ".openclaw");
  const svdir = path.join(prefix, "var", "service");
  const pkgRoot = path.join(prefix, "lib", "node_modules", "openclaw");
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, ".ssh", "authorized_keys"), "ssh-ed25519 AAAA test\n", { mode: 0o600 });
  fs.mkdirSync(path.join(home, ".termux", "boot"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, ".termux", "boot", "10-start-services"), "#!/bin/sh\n", { mode: 0o700 });
  fs.mkdirSync(path.join(stateDir, "backups", "pre-upgrade"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, "backups", "pre-upgrade", "openclaw-pre-1.tar.gz"), "tgz", { mode: 0o600 });
  fs.mkdirSync(path.join(home, ".local", "state", "openclaw-termux"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(svdir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(pkgRoot, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ version: "2026.12.20" }));
  fs.writeFileSync(
    path.join(pkgRoot, ".openclaw-termux-patches.json"),
    JSON.stringify({ openclawVersion: "2026.12.20", patches: [{ name: "a" }] })
  );
  fs.writeFileSync(
    path.join(stateDir, ".env"),
    "OPENCLAW_SUPERVISOR_MODE=external\nOPENCLAW_SERVICE_REPAIR_POLICY=external\n",
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(stateDir, "openclaw.json"),
    JSON.stringify({
      gateway: { mode: "local", bind: "loopback", port: 18789, auth: { mode: "token", token: "a".repeat(32) } },
    }),
    { mode: 0o600 }
  );
  return { home, prefix, stateDir, svdir, pkgRoot };
}

test("clean hardened fixture passes with 0 findings", () => {
  const f = makeFixture();
  try {
    const r = runHardenAudit({ ...f, checkLiveDaemons: false, checkRootAndroid: false });
    assert.equal(r.ok, true);
    assert.equal(r.summary.fail, 0);
    assert.deepEqual(collectPreviewWarnings({ ...f, checkLiveDaemons: false, checkRootAndroid: false }), []);
  } finally {
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});

test("weak permissions are caught by --check and fixed cleanly by --apply (keeping dir X bits)", () => {
  const f = makeFixture();
  try {
    fs.chmodSync(path.join(f.stateDir, ".env"), 0o644);
    fs.chmodSync(path.join(f.home, ".ssh"), 0o755);
    const bad = runHardenAudit({ ...f, checkLiveDaemons: false, checkRootAndroid: false });
    assert.equal(bad.ok, false);
    assert.ok(bad.checks.some((c) => c.id === "perm-env-file" && c.status === "fail"));
    assert.ok(bad.checks.some((c) => c.id === "perm-ssh-dir" && c.status === "fail"));

    const applied = runHardenAudit({ ...f, apply: true, checkLiveDaemons: false, checkRootAndroid: false });
    assert.equal(applied.ok, true);
    assert.equal(applied.summary.fixed, 2);
    assert.equal(fs.statSync(path.join(f.home, ".ssh")).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(f.stateDir, ".env")).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});

test("flags non-loopback bind, stray boot backups, authinfo, and weak SMS loopback config", () => {
  const f = makeFixture();
  try {
    fs.writeFileSync(path.join(f.home, ".termux", "boot", "20-tailscale.bak-old"), "#old\n");
    fs.writeFileSync(path.join(f.home, ".termux_authinfo"), "hash");
    fs.writeFileSync(
      path.join(f.stateDir, "openclaw.json"),
      JSON.stringify({
        gateway: { mode: "local", bind: "0.0.0.0", auth: { mode: "none" } },
        channels: {
          "termux-sms-channel": { enabled: true, inboundSecret: "short", allowFrom: "", eavesdropToken: "tiny" },
        },
        plugins: { entries: { "openclaw-termux-integration": { config: { sendRoots: "/sdcard" } } } },
      }),
      { mode: 0o600 }
    );
    const r = runHardenAudit({ ...f, checkLiveDaemons: false, checkRootAndroid: false });
    assert.equal(r.ok, false);
    const failedIds = new Set(r.checks.filter((c) => c.status === "fail").map((c) => c.id));
    for (const expected of [
      "gateway-loopback-bind",
      "gateway-auth-token",
      "sms-inbound-secret",
      "sms-allow-from",
      "eavesdrop-token",
      "mms-send-roots",
      "boot-dir-no-backups",
      "ssh-no-password-authinfo",
    ]) {
      assert.ok(failedIds.has(expected), `expected failure ${expected}`);
    }
  } finally {
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});

test("flags fragile termux-sms handler symlinks and loose SMS file/dir modes", () => {
  const f = makeFixture();
  try {
    const cfgDir = path.join(f.home, ".config", "termux-sms");
    const handlersDir = path.join(cfgDir, "handlers.d");
    const dataDir = path.join(f.home, ".termux-sms");
    fs.mkdirSync(handlersDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(cfgDir, "config"), "FROM_NUMBER=+15551234567\n", { mode: 0o644 });
    fs.writeFileSync(path.join(dataDir, "messages.jsonl"), "{}\n", { mode: 0o644 });
    const fakeCap = path.join(f.home, "tmp", "plugin-captures", "handler.sh");
    fs.mkdirSync(path.dirname(fakeCap), { recursive: true });
    fs.writeFileSync(fakeCap, "#!/bin/sh\n", { mode: 0o755 });
    fs.symlinkSync(fakeCap, path.join(handlersDir, "termux-sms-channel-handler"));

    const r = runHardenAudit({ ...f, checkLiveDaemons: false, checkRootAndroid: false });
    assert.equal(r.ok, false);
    const failedIds = new Set(r.checks.filter((c) => c.status === "fail").map((c) => c.id));
    for (const expected of [
      "perm-sms-config-dir",
      "perm-sms-handlers-dir",
      "perm-sms-config-file",
      "perm-sms-data-dir",
      "perm-sms-messages-jsonl",
      "sms-handlers-durable",
    ]) {
      assert.ok(failedIds.has(expected), `expected failure ${expected}`);
    }
  } finally {
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});
