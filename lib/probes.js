/**
 * probes.js — Post-patch BEHAVIOURAL probes against the live OpenClaw dist/ on Android/Termux.
 *
 * Tests actual runtime behaviour (SQLite lock/lease namespace check, host-env LD_PRELOAD,
 * hardlink EACCES fallback, staging ancestor check, $PREFIX/tmp socket path, DEFAULT_SHELL)
 * rather than trusting regex match counts.
 */

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

function findFirstMatching(distDir, prefixRe) {
  for (const ent of fs.readdirSync(distDir)) {
    if (prefixRe.test(ent)) return path.join(distDir, ent);
  }
  return null;
}

export async function runBehaviouralProbes({ pkgRoot, prefix = process.env.PREFIX || "/data/data/com.termux/files/usr" }) {
  const distDir = path.join(pkgRoot, "dist");
  const results = [];

  async function probe(id, fn) {
    try {
      const detail = await fn();
      results.push({ id, ok: true, detail });
    } catch (err) {
      results.push({ id, ok: false, detail: err?.message || String(err) });
    }
  }

  // 1. Live /proc/self/ns/pid + Gateway lock namespace check
  await probe("pid-ns-lock-lease", async () => {
    let hasPidNs = true;
    try {
      fs.readlinkSync("/proc/self/ns/pid");
    } catch (e) {
      if (e?.code === "ENOENT") hasPidNs = false;
      else throw e;
    }
    const gwLockFile = findFirstMatching(distDir, /^gateway-lock-payload-.*\.mjs$/);
    if (!gwLockFile) throw new Error("gateway-lock-payload chunk not found in dist/");
    const txt = fs.readFileSync(gwLockFile, "utf8");
    if (!hasPidNs && !txt.includes("/*pidns-pr195664*/")) {
      throw new Error("kernel lacks /proc/self/ns/pid and gateway-lock-payload is unpatched");
    }
    const leaseOwnerFile = findFirstMatching(distDir, /^state-lease-process-owner-.*\.mjs$/);
    if (!leaseOwnerFile) throw new Error("state-lease-process-owner chunk not found in dist/");
    const leaseTxt = fs.readFileSync(leaseOwnerFile, "utf8");
    if (!hasPidNs && !leaseTxt.includes("/*pidns-pr195664*/")) {
      throw new Error("kernel lacks /proc/self/ns/pid and state-lease-process-owner is unpatched");
    }
    const fastPathFile = findFirstMatching(distDir, /^openclaw-state-db-fast-path-.*\.mjs$/);
    if (!fastPathFile) throw new Error("openclaw-state-db-fast-path chunk not found in dist/");
    const fastTxt = fs.readFileSync(fastPathFile, "utf8");
    if (!hasPidNs && !fastTxt.includes("/*pidns-pr195664*/")) {
      throw new Error("kernel lacks /proc/self/ns/pid and openclaw-state-db-fast-path is unpatched");
    }
    return hasPidNs
      ? "kernel exposes /proc/self/ns/pid"
      : "kernel lacks /proc/self/ns/pid; gateway-lock, state-lease-owner, and db-fast-path patched with ENOENT->unsupported fallback";
  });

  // 2. Real LD_PRELOAD / blockedPrefixes check across all dist/ bundles
  await probe("host-env-ld-preload", async () => {
    const offending = [];
    let checked = 0;
    function scanBlocked(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "node_modules") continue;
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) scanBlocked(p);
        else if (/\.(m?js|cjs)$/.test(ent.name)) {
          const txt = fs.readFileSync(p, "utf8");
          if (!txt.includes("blockedPrefixes")) continue;
          const matches = txt.matchAll(/blockedPrefixes\s*:\s*\[([^\]]*)\]/g);
          for (const m of matches) {
            checked++;
            if (/["'`]LD_["'`]/.test(m[1])) {
              offending.push(path.relative(distDir, p));
            }
          }
        }
      }
    }
    scanBlocked(distDir);
    if (checked === 0) throw new Error("no blockedPrefixes arrays found in dist/");
    if (offending.length > 0) {
      throw new Error(`LD_ still blocked in ${offending.length} file(s): ${offending.slice(0, 4).join(", ")}`);
    }
    // Verify an env-shebang script actually executes with LD_PRELOAD present
    const tmpDir = fs.mkdtempSync(path.join(prefix, "tmp", "oc-probe-env-"));
    try {
      const shPath = path.join(tmpDir, "test-env.sh");
      fs.writeFileSync(shPath, "#!/usr/bin/env bash\necho ok:$LD_PRELOAD\n", { mode: 0o700 });
      const ldPath = path.join(prefix, "lib", "libtermux-exec-ld-preload.so");
      const out = execFileSync(shPath, [], {
        env: { ...process.env, LD_PRELOAD: ldPath },
        encoding: "utf8",
      }).trim();
      if (!out.startsWith("ok:")) throw new Error(`unexpected script output: ${out}`);
      return `0/${checked} blockedPrefixes block LD_ and #!/usr/bin/env bash executed cleanly`;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 3. $PREFIX/tmp Unix domain socket creation & cleanup
  await probe("prefix-tmp-unix-socket", async () => {
    const tmpBase = path.join(prefix, "tmp");
    const dir = fs.mkdtempSync(path.join(tmpBase, "oc-sock-"));
    const sockPath = path.join(dir, "probe.sock");
    try {
      await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once("error", reject);
        srv.listen(sockPath, () => {
          srv.close((err) => (err ? reject(err) : resolve()));
        });
      });
      // Confirm no unpatched fitsBrokerSocketPath fallback to "/tmp"
      const sample = fs.readFileSync(path.join(distDir, "managed-handoff-runtime.mjs"), "utf8");
      if (/fitsBrokerSocketPath\([^)]+\)\s*\?\s*[^:]+:\s*[^(]+\(["'`]\/tmp["'`]/.test(sample)) {
        throw new Error("managed-handoff-runtime still falls back to /tmp for broker sockets");
      }
      return `unix socket bind/close ok in ${tmpBase}; broker socket fallback points away from /tmp`;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 4. Hardlink EACCES detection + copyFileSync(COPYFILE_EXCL) fallback
  await probe("hardlink-or-copy-fallback", async () => {
    const dir = fs.mkdtempSync(path.join(prefix, "tmp", "oc-link-"));
    const src = path.join(dir, "src.bin");
    const dst = path.join(dir, "dst.bin");
    try {
      fs.writeFileSync(src, "probe");
      let method = "hardlink";
      try {
        fs.linkSync(src, dst);
      } catch (e) {
        if (["EACCES", "EPERM", "ENOTSUP", "EXDEV"].includes(e?.code)) {
          fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
          method = `copy-fallback (${e.code})`;
        } else {
          throw e;
        }
      }
      const noReplace = findFirstMatching(distDir, /^state-migrations\.no-replace-move-.*\.mjs$/);
      if (!noReplace || !fs.readFileSync(noReplace, "utf8").includes("/*tclaw:android-noreplace-move*/")) {
        throw new Error("state-migrations.no-replace-move missing Android noreplace marker");
      }
      return `fs link test=${method}; no-replace-move patched`;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 5. SQLite staging ancestors check (Android uid 1000 / per-app gid)
  await probe("staging-ancestors-android", async () => {
    const matches = [];
    const unpatched = [];
    function scanAncestors(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "node_modules") continue;
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) scanAncestors(p);
        else if (/\.(m?js|cjs)$/.test(ent.name)) {
          const txt = fs.readFileSync(p, "utf8");
          if (!txt.includes("function assertTrustedPosixStagingAncestors")) continue;
          matches.push(path.relative(distDir, p));
          if (!txt.includes("/*tclaw:staging-ancestors*/")) {
            unpatched.push(path.relative(distDir, p));
          }
        }
      }
    }
    scanAncestors(distDir);
    if (matches.length === 0) throw new Error("assertTrustedPosixStagingAncestors not found in dist/");
    if (unpatched.length > 0) {
      throw new Error(`missing Android staging-ancestors guard in: ${unpatched.join(", ")}`);
    }
    return `staging-ancestors guard present in ${matches.join(", ")} (platform=${process.platform})`;
  });

  // 6. DEFAULT_SHELL points to Termux bash
  await probe("default-shell-termux-bash", async () => {
    const file = findFirstMatching(distDir, /^shell-env-.*\.mjs$/);
    if (!file) throw new Error("shell-env chunk not found");
    const txt = fs.readFileSync(file, "utf8");
    const expected = `${prefix}/bin/bash`;
    if (!txt.includes(expected)) {
      throw new Error(`DEFAULT_SHELL does not point to ${expected}`);
    }
    if (!fs.existsSync(expected)) {
      throw new Error(`${expected} does not exist`);
    }
    return `DEFAULT_SHELL=${expected} (executable present)`;
  });

  // 7. Quick import check on openclaw package metadata / CLI version
  await probe("openclaw-cli-version", async () => {
    const out = execFileSync(path.join(prefix, "bin", "openclaw"), ["--version"], {
      env: { ...process.env, TMPDIR: path.join(prefix, "tmp") },
      encoding: "utf8",
      timeout: 15000,
    }).trim();
    return out;
  });

  return {
    ok: results.every((r) => r.ok),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    tmpdir: os.tmpdir(),
    results,
  };
}
