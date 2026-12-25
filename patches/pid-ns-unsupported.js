export const name = "pid-ns-unsupported";
export const version = "2";
export const description =
  "Handle Linux/Android kernels without CONFIG_PID_NS by returning 'unsupported' when /proc/self/ns/pid is ENOENT and /proc/self/ns exists (covers gateway-lock, bootFingerprint, and sqlite-maintenance lease owner)";

const MARKER = "/*pidns-pr195664*/";
const LEGACY_MARKER = "/*tclaw:pidns*/";

// Shape A: <mod>.readlinkSync("/proc/self/ns/pid").match(/^pid:\[(\d+)\]$/u)?.[1]
const RE_SHAPE_A =
  /([A-Za-z0-9_$]+)\.readlinkSync\((["'`])\/proc\/self\/ns\/pid\2\)\.match\(\/\^pid:\\\[\(\\d\+\)\\\]\$\/u\)\?\.\[1\]/g;

// Shape B: <cond> ? <mod>.readlinkSync("/proc/self/ns/pid") : <alt>   (bootFingerprint)
const RE_SHAPE_B =
  /([A-Za-z0-9_$]+)\.readlinkSync\((["'`])\/proc\/self\/ns\/pid\2\)(?!\.match)/g;

// Shape C: bare readlinkSync("/proc/self/ns/pid") (state-lease-process-owner & handoff bundles)
const RE_SHAPE_C =
  /(?<![A-Za-z0-9_$.])readlinkSync\((["'`])\/proc\/self\/ns\/pid\1\)(?!\.match)/g;

// Match bare import { ... readlinkSync ... } from "node:fs" without statSync
const RE_IMPORT_READLINK =
  /(import\s*\{)([^}]*\breadlinkSync\b[^}]*)(\}\s*from\s*["'`]node:fs["'`])/;

function buildFallback(readExpr, statExpr, q) {
  return `${MARKER}(()=>{try{return ${readExpr}}catch(e){if(e?.code!==${q}ENOENT${q}||!${statExpr}(${q}/proc/self/ns${q}).isDirectory())throw e;return ${q}unsupported${q}}})()`;
}

function isKnownSafeFile(filePath, content) {
  // temp-artifact-cleanup workers use async readlink(...).catch(() => null)
  if (/temp-artifact-cleanup/.test(filePath)) return true;
  if (/await\s+[A-Za-z0-9_$]+\.readlink\([^)]*\/proc\/self\/ns\/pid[^)]*\)\.catch\(\(\)=>null\)/.test(content)) {
    return true;
  }
  // crabbox-staging reads inside a try/catch returning null
  if (/crabbox-staging/.test(filePath) && /catch\{cachedProvenance=null\}/.test(content)) {
    return true;
  }
  return false;
}

export function transform({ files, readFile, writeFile }) {
  let changedFiles = 0;
  let sites = 0;
  let alreadyPatched = 0;
  let skippedSafe = 0;
  const unrecognizedDetails = [];

  for (const f of files) {
    const orig = readFile(f);
    if (!orig.includes("/proc/self/ns/pid")) continue;

    if (orig.includes(LEGACY_MARKER)) {
      return {
        error: `${f} carries legacy pid-ns-android patch; reinstall a clean OpenClaw package before applying pid-ns-unsupported`,
      };
    }

    let next = orig;
    let fileSites = 0;

    // Protect already-patched regions from double-matching by replacing only outside MARKER blocks
    if (next.includes(MARKER)) {
      // Check whether any UNPATCHED synchronous readlinkSync('/proc/self/ns/pid') remains
      const stripped = next.replace(/\/\*pidns-pr195664\*\/\(\(\)=>\{try\{return[\s\S]*?"unsupported"\}\}\)\(\)|\/\*pidns-pr195664\*\/\(\(\)=>\{try\{return[\s\S]*?`unsupported`\}\}\)\(\)|\/\*pidns-pr195664\*\/\(\(\)=>\{try\{return[\s\S]*?'unsupported'\}\}\)\(\)/g, "");
      if (!/readlinkSync\((["'`])\/proc\/self\/ns\/pid\1\)/.test(stripped)) {
        alreadyPatched++;
        continue;
      }
      // Patch remaining unpatched occurrences safely by scanning only unpatched segments
      const parts = next.split(MARKER);
      next = parts
        .map((part, idx) => {
          if (idx > 0) {
            const endMarker = "unsupported";
            const closeIdx = part.indexOf(`${endMarker}\`}})()`);
            const closeIdx2 = part.indexOf(`${endMarker}"}})()`);
            const closeIdx3 = part.indexOf(`${endMarker}'}})()`);
            const cuts = [closeIdx, closeIdx2, closeIdx3].filter((v) => v >= 0);
            if (cuts.length > 0) {
              const cut = Math.min(...cuts) + endMarker.length + 6;
              const head = part.slice(0, cut);
              const tail = patchSegment(part.slice(cut));
              fileSites += tail.n;
              return head + tail.text;
            }
          }
          const res = patchSegment(part);
          fileSites += res.n;
          return res.text;
        })
        .join(MARKER);
    } else {
      const res = patchSegment(next);
      next = res.text;
      fileSites = res.n;
    }

    function patchSegment(seg) {
      let n = 0;
      let s = seg.replace(RE_SHAPE_A, (m, mod, q) => {
        n++;
        return buildFallback(m, `${mod}.statSync`, q);
      });
      s = s.replace(RE_SHAPE_B, (m, mod, q) => {
        n++;
        return buildFallback(m, `${mod}.statSync`, q);
      });
      let needsStatSync = false;
      s = s.replace(RE_SHAPE_C, (m, q) => {
        n++;
        needsStatSync = true;
        return buildFallback(m, "statSync", q);
      });
      if (needsStatSync && !/\bstatSync\b/.test(orig.split("/proc/self/ns/pid")[0].slice(0, 2000))) {
        // Handled globally below once per file
      }
      return { text: s, n };
    }

    // Ensure bare statSync is available when Shape C was patched
    if (fileSites > 0 && /!\s*statSync\(/.test(next)) {
      const hasImportStat = /import\s*\{[^}]*\bstatSync\b[^}]*\}\s*from\s*["'`]node:fs["'`]/.test(next) ||
        /\bfunction\s+statSync\b|\bconst\s+statSync\b|\bvar\s+statSync\b/.test(next);
      if (!hasImportStat) {
        if (RE_IMPORT_READLINK.test(next)) {
          next = next.replace(RE_IMPORT_READLINK, "$1$2,statSync$3");
        } else {
          // Fallback: use Node's built-in module getter (Node >= 22) without touching imports
          next = next.replace(/!statSync\(/g, '!process.getBuiltinModule("node:fs").statSync(');
        }
      }
    }

    if (fileSites > 0) {
      writeFile(f, next);
      changedFiles++;
      sites += fileSites;
    } else if (/readlinkSync\((["'`])\/proc\/self\/ns\/pid\1\)/.test(orig)) {
      if (isKnownSafeFile(f, orig)) {
        skippedSafe++;
      } else {
        unrecognizedDetails.push(f);
      }
    } else {
      skippedSafe++;
    }
  }

  return {
    changedFiles,
    sites,
    alreadyPatched,
    skippedSafe,
    unrecognized: unrecognizedDetails.length,
    unrecognizedDetails,
  };
}
