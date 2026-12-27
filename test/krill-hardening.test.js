import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { assertOutboundRecipientAllowed, sendSms, sendMms } from "../dist/outbound.js";
import { createInboundQueue, isValidInboundEvent, buildInboundQueueKey } from "../dist/inbound-queue.js";

const execFileP = promisify(execFile);

const HANDLER_BIN = path.resolve(import.meta.dirname, "..", "bin", "termux-sms-channel-handler");

test("#1 assertOutboundRecipientAllowed and sendSms fail closed on empty allowlist and enforce allowFrom/secondaryFrom", async () => {
  // Empty allowlist fails closed for both assert and sendSms/sendMms.
  assert.throws(() => assertOutboundRecipientAllowed("+15551234567", {}), /both empty/i);
  await assert.rejects(() => sendSms("+15551234567", "hi", { smsCfg: {} }), /both empty/i);
  await assert.rejects(() => sendMms("+15551234567", "/tmp/no.jpg", { smsCfg: {} }), /both empty/i);

  const smsCfg = { allowFrom: "+15551110001", secondaryFrom: "+15551110002" };
  assert.equal(assertOutboundRecipientAllowed("+15551110001", smsCfg), "+15551110001");
  assert.equal(assertOutboundRecipientAllowed("+15551110002", smsCfg), "+15551110002");
  assert.throws(() => assertOutboundRecipientAllowed("+15559999999", smsCfg), /not in allowFrom\/secondaryFrom/i);
  await assert.rejects(() => sendSms("+15559999999", "hi", { smsCfg }), /not in allowFrom\/secondaryFrom/i);

  // Explicit opt-out still validates phone syntax.
  await assert.rejects(
    () => sendSms("not-a-number", "hi", { smsCfg, allowUnlisted: true }),
    /invalid E\.164/i
  );
  // Paused still blocks even with allowUnlisted.
  await assert.rejects(
    () => sendSms("+15559999999", "hi", { smsCfg: { ...smsCfg, paused: true }, allowUnlisted: true }),
    /is off/i
  );
});

test("#2 inbound queue persists atomically (0700/0600), dedupes kind:id, drains single-flight, and deletes only on success", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-iq-"));
  const queueDir = path.join(dir, "pending");
  try {
    assert.equal(isValidInboundEvent("sms", { id: 1 }), true);
    assert.equal(isValidInboundEvent("mms", { id: 2 }), true);
    assert.equal(isValidInboundEvent("email", { id: 3 }), false);
    assert.equal(isValidInboundEvent("sms", null), false);
    assert.equal(buildInboundQueueKey("sms", { id: 42 }), "sms-42");

    const seen = [];
    let shouldFail = true;
    const q = createInboundQueue({
      queueDir,
      maxAttempts: 2,
      backoffMs: [0],
      onError: () => {},
      processItem: async (kind, msg) => {
        seen.push(`${kind}:${msg.id}`);
        if (shouldFail) throw new Error("boom");
      },
    });

    const first = q.enqueue("sms", { id: 10, body: "hello" });
    assert.equal(first.duplicate, false);
    assert.equal(q.enqueue("sms", { id: 10, body: "hello" }).duplicate, true);
    assert.equal(fs.statSync(queueDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(first.path).mode & 0o777, 0o600);

    // Failed processing keeps item on disk (attempt 1/2).
    const r1 = await q.drain();
    assert.equal(r1.deferred, 1);
    assert.equal(fs.existsSync(first.path), true);

    // Recovery succeeds and deletes item.
    shouldFail = false;
    const r2 = await q.drain();
    assert.equal(r2.processed, 1);
    assert.equal(fs.existsSync(first.path), false);
    assert.deepEqual(seen, ["sms:10", "sms:10"]);

    // Poisoned item is quarantined as *.dead.json after maxAttempts.
    shouldFail = true;
    const bad = q.enqueue("mms", { id: 77, parts: [] });
    await q.drain();
    const r3 = await q.drain();
    assert.equal(r3.quarantined, 1);
    assert.equal(fs.existsSync(bad.path), false);
    assert.equal(fs.existsSync(path.join(queueDir, "mms-77.dead.json")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#3 termux-sms-channel-handler spools on outage and replays on next delivery/replay", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-hdl-"));
  const queueDir = path.join(dir, "queue");
  const secret = "test-secret-0123456789abcdef";
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.headers["x-termux-sms-secret"] !== secret) {
        res.writeHead(401);
        res.end();
        return;
      }
      received.push(JSON.parse(body));
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));
    });
  });

  try {
    // 1. Bind an unused port and close it to simulate Gateway down.
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    await new Promise((r) => server.close(r));

    const env = {
      ...process.env,
      TERMUX_SMS_INBOUND_URL: `http://127.0.0.1:${port}/termux-sms-channel/inbound`,
      TERMUX_SMS_INBOUND_SECRET: secret,
      TERMUX_SMS_HANDLER_QUEUE_DIR: queueDir,
      TERMUX_SMS_HANDLER_MAX_RUNTIME_SEC: "5",
    };

    let failed = false;
    try {
      execFileSync("sh", [HANDLER_BIN, "sms"], {
        input: JSON.stringify({ id: 901, body: "offline-msg" }),
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      failed = true;
    }
    assert.equal(failed, true);
    const spooled = path.join(queueDir, "sms-901.json");
    assert.equal(fs.existsSync(spooled), true);
    assert.equal(fs.statSync(queueDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(spooled).mode & 0o777, 0o600);

    // 2. Bring a real server up on that port and run --replay.
    const server2 = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.headers["x-termux-sms-secret"] !== secret) {
          res.writeHead(401);
          res.end();
          return;
        }
        received.push(JSON.parse(body));
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true }));
      });
    });
    await new Promise((r) => server2.listen(port, "127.0.0.1", r));
    try {
      await execFileP("sh", [HANDLER_BIN, "--replay"], { env });
    } finally {
      await new Promise((r) => server2.close(r));
    }

    assert.equal(fs.existsSync(spooled), false);
    assert.equal(received.length, 1);
    assert.equal(received[0].kind, "sms");
    assert.equal(received[0].message.id, 901);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
