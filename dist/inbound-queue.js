import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const BACKOFF_MS = [5_000, 15_000, 45_000, 120_000];

export function isValidInboundEvent(kind, message) {
  if (kind !== "sms" && kind !== "mms") return false;
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  return true;
}

export function buildInboundQueueKey(kind, message) {
  const rawId = message?.id !== undefined && message?.id !== null ? String(message.id).trim() : "";
  if (rawId && SAFE_ID_RE.test(rawId)) {
    return `${kind}-${rawId}`;
  }
  const digest = createHash("sha256").update(JSON.stringify(message)).digest("hex").slice(0, 16);
  return `${kind}-hash-${digest}`;
}

function ensureQueueDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
}

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {}
  fs.renameSync(tmp, filePath);
}

/**
 * Durable on-disk inbound webhook queue (0700 dir / 0600 files).
 *
 * - enqueue(kind, message) writes atomically BEFORE HTTP 202 is returned, deduped by kind:id.
 * - drain() runs single-flight, deletes items ONLY after processItem resolves, backs off
 *   failures, and quarantines poisoned items as *.dead.json after maxAttempts.
 */
export function createInboundQueue({
  queueDir,
  processItem,
  onError = (msg) => process.stderr.write(`[termux-plugin] ${msg}\n`),
  maxAttempts = 5,
  backoffMs = BACKOFF_MS,
  nowFn = () => Date.now(),
}) {
  if (!queueDir) throw new Error("inbound-queue: queueDir is required");
  if (typeof processItem !== "function") throw new Error("inbound-queue: processItem must be a function");

  let activeDrain = null;
  let rerunRequested = false;
  let retryTimer = null;

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleNextRetry() {
    clearRetryTimer();
    const now = nowFn();
    let earliest = Infinity;
    for (const f of listPendingFiles()) {
      try {
        const rec = JSON.parse(fs.readFileSync(f.full, "utf8"));
        const due = Number(rec?.nextRetryAt || 0);
        if (due > now && due < earliest) earliest = due;
      } catch {}
    }
    if (Number.isFinite(earliest)) {
      const waitMs = Math.max(10, Math.min(earliest - now, 2_147_483_647));
      retryTimer = setTimeout(() => {
        retryTimer = null;
        drain().catch((err) => onError(`inbound-queue scheduled drain error: ${err?.message ?? String(err)}`));
      }, waitMs);
      if (typeof retryTimer.unref === "function") retryTimer.unref();
    }
  }

  function enqueue(kind, message) {
    if (!isValidInboundEvent(kind, message)) {
      throw new Error("invalid inbound event: kind must be 'sms' or 'mms' and message must be a JSON object");
    }
    ensureQueueDir(queueDir);
    const key = buildInboundQueueKey(kind, message);
    const targetPath = path.join(queueDir, `${key}.json`);
    const deadPath = path.join(queueDir, `${key}.dead.json`);
    if (fs.existsSync(targetPath) || fs.existsSync(deadPath)) {
      return { key, duplicate: true, path: targetPath };
    }
    const record = {
      key,
      kind,
      message,
      enqueuedAt: new Date(nowFn()).toISOString(),
      attempts: 0,
      nextRetryAt: 0,
    };
    writeJsonAtomic(targetPath, record);
    return { key, duplicate: false, path: targetPath };
  }

  function listPendingFiles() {
    if (!fs.existsSync(queueDir)) return [];
    const items = [];
    for (const name of fs.readdirSync(queueDir)) {
      if (!name.endsWith(".json") || name.endsWith(".dead.json") || name.includes(".tmp.")) continue;
      const full = path.join(queueDir, name);
      try {
        const st = fs.lstatSync(full);
        if (!st.isFile()) continue;
        items.push({ name, full, mtimeMs: st.mtimeMs });
      } catch {}
    }
    items.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    return items;
  }

  async function runDrainPass() {
    let processed = 0;
    let deferred = 0;
    let quarantined = 0;
    const files = listPendingFiles();
    for (const f of files) {
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(f.full, "utf8"));
      } catch (err) {
        const deadPath = f.full.replace(/\.json$/, ".dead.json");
        try {
          fs.renameSync(f.full, deadPath);
          fs.chmodSync(deadPath, 0o600);
        } catch {}
        quarantined++;
        onError(`inbound-queue quarantined corrupt file ${f.name}: ${err?.message ?? String(err)}`);
        continue;
      }
      if (!isValidInboundEvent(rec?.kind, rec?.message)) {
        const deadPath = f.full.replace(/\.json$/, ".dead.json");
        try {
          fs.renameSync(f.full, deadPath);
          fs.chmodSync(deadPath, 0o600);
        } catch {}
        quarantined++;
        onError(`inbound-queue quarantined invalid event ${f.name}`);
        continue;
      }
      const now = nowFn();
      if (rec.nextRetryAt && rec.nextRetryAt > now) {
        deferred++;
        continue;
      }
      try {
        await processItem(rec.kind, rec.message);
        try {
          fs.unlinkSync(f.full);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        processed++;
      } catch (err) {
        const attempts = Number(rec.attempts || 0) + 1;
        const msg = err?.message ?? String(err);
        if (attempts >= maxAttempts) {
          const deadPath = f.full.replace(/\.json$/, ".dead.json");
          try {
            writeJsonAtomic(deadPath, { ...rec, attempts, lastError: msg, quarantinedAt: new Date(now).toISOString() });
            fs.unlinkSync(f.full);
          } catch {}
          quarantined++;
          onError(`inbound-queue quarantined ${rec.key || f.name} after ${attempts} attempts: ${msg}`);
        } else {
          const delay = backoffMs[Math.min(attempts - 1, backoffMs.length - 1)] ?? 60_000;
          try {
            writeJsonAtomic(f.full, { ...rec, attempts, lastError: msg, nextRetryAt: now + delay });
          } catch {}
          deferred++;
          onError(`inbound-queue deferred ${rec.key || f.name} (attempt ${attempts}/${maxAttempts}, retry in ${Math.round(delay / 1000)}s): ${msg}`);
        }
      }
    }
    return { processed, deferred, quarantined };
  }

  function drain() {
    if (activeDrain) {
      rerunRequested = true;
      return activeDrain;
    }
    activeDrain = (async () => {
      let totals = { processed: 0, deferred: 0, quarantined: 0 };
      do {
        rerunRequested = false;
        const pass = await runDrainPass();
        totals.processed += pass.processed;
        totals.deferred += pass.deferred;
        totals.quarantined += pass.quarantined;
      } while (rerunRequested);
      scheduleNextRetry();
      return totals;
    })().finally(() => {
      activeDrain = null;
    });
    return activeDrain;
  }

  return { enqueue, drain, listPendingFiles, clearRetryTimer, queueDir };
}
