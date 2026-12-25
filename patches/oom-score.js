export const name = "oom-score";
export const version = "2";
export const optional = true;
export const description =
  "Optional: override OOM_SCORE_WRAP_SHELL to Termux $PREFIX/bin/bash (usually unneeded when OPENCLAW_CHILD_OOM_SCORE_ADJ=0 is exported)";

const RE_OOM_SHELL = /(OOM_SCORE_WRAP_SHELL\s*=\s*)(["'`])\/bin\/sh\2/g;

export function transform({ files, prefix, readFile, writeFile }) {
  const targetShell = `${prefix}/bin/bash`;
  let changedFiles = 0;
  let sites = 0;
  let alreadyPatched = 0;

  for (const f of files) {
    const orig = readFile(f);
    if (!orig.includes("OOM_SCORE_WRAP_SHELL")) continue;
    if (orig.includes(targetShell)) {
      alreadyPatched++;
      continue;
    }
    let n = 0;
    const next = orig.replace(RE_OOM_SHELL, (_m, pre, q) => {
      n++;
      return `${pre}${q}${targetShell}${q}`;
    });
    if (n > 0) {
      writeFile(f, next);
      changedFiles++;
      sites += n;
    }
  }

  return { changedFiles, sites, alreadyPatched };
}
