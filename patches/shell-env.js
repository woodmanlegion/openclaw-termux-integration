export const name = "shell-env";
export const version = "2";
export const description = "Point DEFAULT_SHELL to Termux $PREFIX/bin/bash instead of /bin/sh";

const RE_DEFAULT_SHELL = /(DEFAULT_SHELL\s*=\s*)(["'`])\/bin\/sh\2/g;

export function transform({ files, prefix, readFile, writeFile }) {
  const targetShell = `${prefix}/bin/bash`;
  let changedFiles = 0;
  let sites = 0;
  let alreadyPatched = 0;

  for (const f of files) {
    const orig = readFile(f);
    if (!orig.includes("DEFAULT_SHELL")) continue;
    if (orig.includes(targetShell)) {
      alreadyPatched++;
      continue;
    }
    let n = 0;
    const next = orig.replace(RE_DEFAULT_SHELL, (_m, pre, q) => {
      n++;
      return `${pre}${q}${targetShell}${q}`;
    });
    if (n > 0) {
      writeFile(f, next);
      changedFiles++;
      sites += n;
    }
  }

  if (changedFiles === 0 && alreadyPatched === 0) {
    return { error: "DEFAULT_SHELL anchor not found in dist/" };
  }
  return { changedFiles, sites, alreadyPatched };
}
