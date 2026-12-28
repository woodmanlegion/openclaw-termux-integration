import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { describeDeliveryError, describeMediaRef, transportError } from "../dist/delivery-errors.js";
import { sendMms, sendSms } from "../dist/outbound.js";
import {
  deliverOutboundReply,
  retryFailedOutboundReplies,
  sendMediaWithCaption,
} from "../dist/reply-delivery.js";

const TO = "+15550000000";
const smsCfg = { allowFrom: TO };

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-outbound-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("a failure record that cannot be saved does not stop the remaining parts", async (t) => {
  const root = tempRoot(t);
  // A regular file where the directory should be makes every save fail, even when run as root.
  const failureDir = path.join(root, "blocked");
  fs.writeFileSync(failureDir, "");
  const tried = [];
  const events = [];
  const errors = [];
  const result = await deliverOutboundReply({
    replyTo: TO,
    payload: { text: "private words", mediaUrls: ["/tmp/one.jpg", "/tmp/two.jpg"] },
    smsCfg,
    sendSmsFn: async () => {
      throw new Error("no signal");
    },
    sendMmsFn: async (to, file) => {
      tried.push(file);
      if (file.endsWith("one.jpg")) throw new Error("no signal");
    },
    logEntry: (e) => events.push(e),
    onError: (m) => errors.push(m),
    failureDir,
  });
  assert.deepEqual(tried, ["/tmp/one.jpg", "/tmp/two.jpg"]);
  assert.equal(result.sentCount, 1);
  assert.equal(result.failedCount, 2);
  assert.deepEqual(result.failures.map((f) => f.filePath), [null, null]);
  assert.equal(events.filter((e) => e.type === "outbound_failed").length, 2);
  assert.equal(errors.length, 2);
  for (const message of errors) assert.match(message, /could not be saved .* this part is lost/);
  assert.doesNotMatch(errors.join("\n"), /private words/);
});

test("a failed caption is saved and does not report the sent attachment as failed", async (t) => {
  const failureDir = path.join(tempRoot(t), "failed");
  const errors = [];
  const mms = [];
  const options = {
    to: TO,
    mediaUrl: "/tmp/photo.jpg",
    caption: "  private caption ",
    smsCfg,
    sendMmsFn: async (to, file) => mms.push(file),
    sendSmsFn: async () => {
      throw new Error("no signal");
    },
    failureDir,
    onError: (m) => errors.push(m),
  };
  const { captionFailure } = await sendMediaWithCaption(options);
  assert.deepEqual(mms, ["/tmp/photo.jpg"]);
  const record = JSON.parse(fs.readFileSync(captionFailure.filePath, "utf8"));
  assert.equal(record.kind, "sms");
  assert.equal(record.text, "private caption");
  assert.equal(record.mediaUrl, null);
  assert.doesNotMatch(errors.join("\n"), /private caption/);

  // Still resolves when the caption cannot be saved either.
  const blocked = path.join(failureDir, "blocked");
  fs.writeFileSync(blocked, "");
  const second = await sendMediaWithCaption({ ...options, failureDir: blocked });
  assert.equal(second.captionFailure.filePath, null);
});

test("a failed attachment still throws, and its caption is not sent", async () => {
  const sms = [];
  await assert.rejects(
    sendMediaWithCaption({
      to: TO,
      mediaUrl: "/tmp/photo.jpg",
      caption: "hello",
      sendMmsFn: async () => {
        throw new Error("no signal");
      },
      sendSmsFn: async (to, text) => sms.push(text),
    }),
    /no signal/
  );
  assert.deepEqual(sms, []);
});

test("media credentials and raw errors stay out of viewer events and stderr", async (t) => {
  const failureDir = path.join(tempRoot(t), "failed");
  const url = "https://user:pw-secret@media.example.com/private/x.jpg?sig=sig-secret";
  const output = [];
  const result = await deliverOutboundReply({
    replyTo: TO,
    payload: { mediaUrl: url },
    smsCfg,
    sendSmsFn: async () => {},
    sendMmsFn: async () => {},
    logEntry: (e) => output.push(JSON.stringify(e)),
    onError: (m) => output.push(m),
    failureDir,
  });
  const shown = output.join("\n");
  assert.doesNotMatch(shown, /secret|private\/x/);
  assert.match(shown, /media\.example\.com/);
  assert.match(shown, /remote media URLs are not supported/);
  // The private record keeps the reference, so the part can still be inspected.
  assert.equal(JSON.parse(fs.readFileSync(result.failures[0].filePath, "utf8")).mediaUrl, url);
});

test("a failed send command does not put the recipient, body or target in the error", async (t) => {
  const bin = tempRoot(t);
  fs.writeFileSync(path.join(bin, "ssh"), '#!/bin/sh\necho "stderr: $*" >&2\nexit 7\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const sshCfg = { ...smsCfg, transport: "ssh", sshTarget: "u0_a000@phone.example" };
  const failureDir = path.join(bin, "failed");
  const output = [];

  await assert.rejects(sendSms(TO, "private words", { smsCfg: sshCfg }), (err) => {
    assert.equal(err.message, "termux-sms-channel: ssh exited with code 7");
    // Loggers may serialize the whole error, not just its message.
    const serialized = inspect(err, { depth: null, showHidden: true }) + JSON.stringify(err);
    assert.doesNotMatch(serialized, /private words|15550000000|phone\.example/);
    return true;
  });
  const options = {
    smsCfg: sshCfg,
    sendSmsFn: sendSms,
    sendMmsFn: sendMms,
    onError: (m) => output.push(m),
  };
  const result = await deliverOutboundReply({
    ...options,
    replyTo: TO,
    payload: { text: "private words" },
    logEntry: (e) => output.push(JSON.stringify(e)),
    failureDir,
  });
  await retryFailedOutboundReplies({ ...options, dir: failureDir });
  fs.writeFileSync(path.join(failureDir, "bad.json"), "private words");
  await retryFailedOutboundReplies({ ...options, dir: failureDir });

  const shown = output.join("\n");
  assert.match(shown, /ssh exited with code 7/);
  assert.match(shown, /\[SMS not delivered: ssh exited with code 7\]/);
  assert.match(shown, /not valid JSON/);
  assert.doesNotMatch(shown, /private words|15550000000|phone\.example/);
  // Command stderr is kept for debugging, in the private record only.
  assert.match(JSON.parse(fs.readFileSync(result.failures[0].filePath, "utf8")).error, /stderr:/);
});

test("a sent reply still shows its text in the viewer", async () => {
  const events = [];
  await deliverOutboundReply({
    replyTo: TO,
    payload: { text: "hello" },
    sendSmsFn: async () => {},
    sendMmsFn: async () => {},
    logEntry: (e) => events.push(e),
  });
  assert.deepEqual(events.map((e) => [e.type, e.text]), [["outbound", "hello"]]);
});

test("delivery error and media descriptions are safe for unknown input", () => {
  assert.equal(describeDeliveryError(new Error("to +15550000000")), "unexpected error");
  assert.equal(describeDeliveryError(null), "unexpected error");
  assert.equal(describeDeliveryError(Object.assign(new Error("x"), { code: "ENOSPC" })), "system error ENOSPC");
  assert.equal(transportError("/a/b/tsms-send", { killed: true, code: null }).publicReason, "tsms-send timed out");
  assert.equal(
    transportError("/a/b/tsms-send", { code: "ENOENT" }).publicReason,
    "tsms-send could not run (ENOENT)"
  );
  assert.equal(describeMediaRef("file:///data/private/photo.jpg"), "photo.jpg");
  assert.equal(describeMediaRef("file:///tmp/photo.jpg?token=private#detail"), "photo.jpg");
  assert.equal(describeMediaRef("file://remote-host/x?token=private"), "[invalid file URL]");
  assert.equal(describeMediaRef("data:image/png;base64,AAAA"), "data:[redacted]");
  assert.equal(describeMediaRef("https://"), "[invalid remote URL]");
});
