import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  extractMediaUrls,
  resolveLocalMediaPath,
  deliverOutboundReply,
  retryFailedOutboundReplies,
} from "../dist/reply-delivery.js";

const UPGRADE_BIN = path.resolve(import.meta.dirname, "..", "bin", "openclaw-termux-upgrade");

test("2e restore_backup prints a friendly error naming a corrupt SQLite DB without raw stack traces", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-2e-"));
  const home = path.join(root, "home");
  const prefix = path.join(root, "usr");
  const stateDir = path.join(home, ".openclaw");
  const svdir = path.join(prefix, "var", "service");
  const pkgRoot = path.join(prefix, "lib", "node_modules", "openclaw");
  const stage = path.join(root, "stage");
  const replaced = path.join(stateDir, "backups", "replaced-20261201-000000");

  try {
    fs.mkdirSync(path.join(stateDir, "state"), { recursive: true });
    fs.mkdirSync(replaced, { recursive: true });
    fs.mkdirSync(svdir, { recursive: true });
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify({ gateway: { port: 1 } }));
    fs.writeFileSync(path.join(stateDir, "state", "openclaw.sqlite"), "LIVE-DB-KEEP");

    // Create a fake backup tarball with a corrupt SQLite file.
    fs.mkdirSync(path.join(stage, "openclaw-state", "state"), { recursive: true });
    fs.writeFileSync(path.join(stage, "openclaw-state", "state", "openclaw.sqlite"), "not a valid sqlite file!!!");
    fs.writeFileSync(
      path.join(stage, "BACKUP-INFO"),
      `openclaw-termux pre-upgrade backup\nOpenClaw version: 2026.12.20\nProfile: default\nState folder: ${stateDir}\n`
    );
    const archive = path.join(root, "bad-backup.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", stage, "."]);

    fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
    const res = spawnSync("bash", [UPGRADE_BIN, "restore", archive], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        PREFIX: prefix,
        SVDIR: svdir,
        TMPDIR: path.join(root, "tmp"),
        OPENCLAW_PKG: pkgRoot,
        OPENCLAW_TERMUX_STATE_DIR: stateDir,
        OPENCLAW_TERMUX_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
        OPENCLAW_TERMUX_SERVICE: "openclaw-nonexistent-test",
      },
    });
    assert.notEqual(res.status, 0);
    const out = `${res.stdout}\n${res.stderr}`;
    assert.match(out, /damaged SQLite database in backup: state\/openclaw\.sqlite/i);
    assert.match(out, /Nothing in .* was changed/i);
    assert.match(out, /replaced-20261201-000000/);
    assert.doesNotMatch(out, /at DatabaseSync|ERR_SQLITE_ERROR/);
    assert.equal(fs.readFileSync(path.join(stateDir, "state", "openclaw.sqlite"), "utf8"), "LIVE-DB-KEEP");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("3f deliverOutboundReply persists failed SMS without throwing and retryFailedOutboundReplies clears on recovery", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-3f-"));
  const failureDir = path.join(root, "failed");
  const events = [];
  const errors = [];
  try {
    let fail = true;
    const sent = [];
    const sendSmsFn = async (to, text, opts) => {
      if (fail) throw new Error("carrier timeout");
      sent.push({ to, text, opts });
    };
    const sendMmsFn = async () => {
      throw new Error("should not be called");
    };

    const r1 = await deliverOutboundReply({
      replyTo: "+15551110001",
      payload: { text: "reply text" },
      smsCfg: { allowFrom: "+15551110001" },
      context: "sms",
      sendSmsFn,
      sendMmsFn,
      logEntry: (e) => events.push(e),
      failureDir,
      onError: (m) => errors.push(m),
      nowFn: () => 1700000000000,
    });
    assert.equal(r1.sentCount, 0);
    assert.equal(r1.failedCount, 1);
    assert.equal(fs.statSync(failureDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(r1.failures[0].filePath).mode & 0o777, 0o600);
    assert.ok(events.some((e) => e.type === "outbound_failed" && e.kind === "sms"));
    assert.match(errors[0], /saved for retry\/inspection/);

    // Still fails -> increments attempts, keeps record.
    const ret1 = await retryFailedOutboundReplies({ dir: failureDir, sendSmsFn, sendMmsFn, onError: () => {} });
    assert.deepEqual(ret1, { retried: 1, sent: 0, failed: 1 });
    assert.equal(JSON.parse(fs.readFileSync(r1.failures[0].filePath, "utf8")).attempts, 2);

    // Recovers -> sends once and deletes record.
    fail = false;
    const ret2 = await retryFailedOutboundReplies({ dir: failureDir, sendSmsFn, sendMmsFn, onError: () => {} });
    assert.deepEqual(ret2, { retried: 1, sent: 1, failed: 0 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, "reply text");
    assert.equal(fs.existsSync(r1.failures[0].filePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Krill #5 media reply helpers extract/dedupe mediaUrl+mediaUrls, reject remote URLs, and route partial failures cleanly", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-k5-"));
  const failureDir = path.join(root, "failed");
  try {
    assert.deepEqual(
      extractMediaUrls({
        mediaUrl: "file:///tmp/a.jpg",
        mediaUrls: ["file:///tmp/a.jpg", "/tmp/b.png", "  "],
      }),
      ["file:///tmp/a.jpg", "/tmp/b.png"]
    );
    assert.equal(resolveLocalMediaPath("file:///tmp/a.jpg"), "/tmp/a.jpg");
    assert.equal(resolveLocalMediaPath("/tmp/b.png"), "/tmp/b.png");
    assert.throws(() => resolveLocalMediaPath("https://example.com/x.jpg"), /remote media URLs are not supported/i);

    const smsSent = [];
    const mmsSent = [];
    const r = await deliverOutboundReply({
      replyTo: "+15551110001",
      payload: {
        text: "caption",
        mediaUrl: "file:///tmp/ok.jpg",
        mediaUrls: ["https://example.com/nope.jpg"],
      },
      smsCfg: { allowFrom: "+15551110001" },
      pluginCfg: { sendRoots: "/tmp" },
      context: "mms",
      sendSmsFn: async (to, text) => smsSent.push({ to, text }),
      sendMmsFn: async (to, filePath, opts) => mmsSent.push({ to, filePath, opts }),
      logEntry: () => {},
      failureDir,
      onError: () => {},
      nowFn: () => 1700000001000,
    });
    assert.equal(smsSent.length, 1);
    assert.equal(mmsSent.length, 1);
    assert.equal(mmsSent[0].filePath, "/tmp/ok.jpg");
    assert.equal(mmsSent[0].opts.pluginCfg.sendRoots, "/tmp");
    assert.equal(r.sentCount, 2);
    assert.equal(r.failedCount, 1);
    const saved = JSON.parse(fs.readFileSync(r.failures[0].filePath, "utf8"));
    assert.equal(saved.kind, "mms");
    assert.equal(saved.mediaUrl, "https://example.com/nope.jpg");
    assert.equal(saved.text, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
