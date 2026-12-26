import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CHANNEL_TO_TAG,
  compareVersions,
  newestVersion,
  resolveChannelTag,
  npmInstallScriptFlags,
} from "../lib/version.js";
import { findInstaller } from "../dist/runit.js";
import { resolveSafeOutboundFile } from "../dist/outbound.js";
import { runHardenAudit } from "../lib/harden.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin", "openclaw-termux");

test("unified lib/version.js exports all version/channel/npm APIs and works as CLI", () => {
  assert.equal(CHANNEL_TO_TAG.stable, "latest");
  assert.equal(resolveChannelTag("beta"), "beta");
  assert.deepEqual(npmInstallScriptFlags("12.2.3"), ["--allow-scripts=openclaw"]);
  assert.equal(compareVersions("2026.12.20", "2026.12.21-beta.1"), -1);
  assert.equal(newestVersion("2026.12.19", "2026.12.20"), "2026.12.20");
  const out = execFileSync(process.execPath, [path.join(ROOT, "lib", "version.js"), "newest", "1.0.0", "1.2.0"], {
    encoding: "utf8",
  });
  assert.equal(out.trim(), "1.2.0");
});

test("unified bin/openclaw-termux dispatches version, help, and harden --help", () => {
  const ver = execFileSync(process.execPath, [CLI, "version"], { encoding: "utf8" });
  assert.match(ver.trim(), /^openclaw-termux \d+\.\d+\.\d+$/);
  const help = execFileSync(process.execPath, [CLI, "help"], { encoding: "utf8" });
  assert.match(help, /openclaw-termux prep/);
  assert.match(help, /openclaw-termux harden/);
  const hHelp = execFileSync(process.execPath, [CLI, "harden", "--help"], { encoding: "utf8" });
  assert.match(hHelp, /--check/);
  const fakePkg = fs.mkdtempSync(path.join(os.tmpdir(), "oc-int-dry-"));
  try {
    fs.mkdirSync(path.join(fakePkg, "dist"));
    fs.writeFileSync(path.join(fakePkg, "package.json"), JSON.stringify({ version: "2026.12.20" }));
    const iHelp = execFileSync(process.execPath, [CLI, "install", "--help"], { encoding: "utf8" });
    assert.match(iHelp, /Usage: openclaw-termux-install/);
    const pDry = execFileSync(
      process.execPath,
      [CLI, "patch", "--dry-run", "--pkg-root", fakePkg, "pid-ns-unsupported"],
      { encoding: "utf8" }
    );
    assert.match(pDry, /pid-ns-unsupported \(dry-run\)/);
  } finally {
    fs.rmSync(fakePkg, { recursive: true, force: true });
  }
});

test("findInstaller prefers integrated bin/openclaw-termux-install when env unset", () => {
  const found = findInstaller({}, path.join(os.tmpdir(), "nonexistent-home-oc"));
  assert.equal(found, path.join(ROOT, "bin", "openclaw-termux-install"));
});

test("openclaw.plugin.json matches package.json entrypoint and tool/channel contracts", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "openclaw.plugin.json"), "utf8"));
  assert.equal(pkg.main, "./dist/index.js");
  assert.deepEqual(pkg.openclaw.extensions, ["./dist/index.js"]);
  assert.ok(manifest.channels.includes("termux-sms-channel"));
  assert.ok(manifest.contracts.tools.includes("termux_mms_send"));
});

test("harden validates secondaryFrom E.164 format when configured", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-int-sec-"));
  try {
    const stateDir = path.join(home, ".openclaw");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(stateDir, "openclaw.json"),
      JSON.stringify({
        gateway: { mode: "local", bind: "loopback", auth: { mode: "token", token: "x".repeat(32) } },
        channels: {
          "termux-sms-channel": {
            enabled: true,
            inboundSecret: "s".repeat(32),
            allowFrom: "+15551234567",
            secondaryFrom: "not-e164",
          },
        },
      }),
      { mode: 0o600 }
    );
    const r = runHardenAudit({ home, stateDir, checkLiveDaemons: false, checkRootAndroid: false });
    assert.ok(r.checks.some((c) => c.id === "sms-secondary-from" && c.status === "fail"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("resolveSafeOutboundFile allows staged inbound-termux-sms dir and rejects outside paths", () => {
  const prevState = process.env.OPENCLAW_TERMUX_STATE_DIR;
  const prevOcState = process.env.OPENCLAW_STATE_DIR;
  const prevHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-int-send-"));
  try {
    const stateDir = path.join(home, ".openclaw");
    const stagedDir = path.join(stateDir, "media", "inbound-termux-sms");
    fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
    const good = path.join(stagedDir, "sample.png");
    fs.writeFileSync(good, "png");
    const bad = path.join(home, "outside.png");
    fs.writeFileSync(bad, "png");
    process.env.HOME = home;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.OPENCLAW_TERMUX_STATE_DIR = stateDir;

    assert.equal(resolveSafeOutboundFile(good, {}), fs.realpathSync(good));
    assert.throws(() => resolveSafeOutboundFile(bad, {}), /outside permitted sendRoots/);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevOcState === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prevOcState;
    if (prevState === undefined) delete process.env.OPENCLAW_TERMUX_STATE_DIR;
    else process.env.OPENCLAW_TERMUX_STATE_DIR = prevState;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
