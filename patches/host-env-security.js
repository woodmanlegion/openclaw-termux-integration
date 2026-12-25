export const name = "host-env-security";
export const version = "2";
export const description =
  "Remove LD_ from blockedPrefixes across dist/ and worker bundles so Termux libtermux-exec LD_PRELOAD survives child exec (verified live in 2026.12.20)";

const RE_BLOCKED_LD = /(blockedPrefixes\s*:\s*\[[\s\S]{0,60}?)\s*(["'`])LD_\2\s*,?/g;

export function transform({ files, readFile, writeFile }) {
  let changedFiles = 0;
  let sites = 0;
  let alreadyPatched = 0;

  for (const f of files) {
    const orig = readFile(f);
    if (!orig.includes("blockedPrefixes")) continue;
    let n = 0;
    const next = orig.replace(RE_BLOCKED_LD, (_m, pre) => {
      n++;
      return pre;
    });
    if (n > 0) {
      if (!next.includes("blockedPrefixes")) {
        return { error: `blockedPrefixes corrupted while patching ${f}` };
      }
      writeFile(f, next);
      changedFiles++;
      sites += n;
    } else if (/blockedPrefixes\s*:\s*\[/.test(orig)) {
      alreadyPatched++;
    }
  }

  if (changedFiles === 0 && alreadyPatched === 0) {
    return { error: "blockedPrefixes anchor not found in dist/" };
  }
  return { changedFiles, sites, alreadyPatched };
}
