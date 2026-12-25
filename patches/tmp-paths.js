export const name = "tmp-paths";
export const version = "2";
export const description = "Redirect hardcoded /tmp socket and TMPDIR fallbacks to Termux $PREFIX/tmp";

const RE_SOCKET_TMP = /(SocketPath\([^)]+\)\s*\?\s*[^:]+:\s*[A-Za-z0-9_$.]+\()(["'`])\/tmp\2/g;
const RE_TMPDIR_FALLBACK = /(\.TMPDIR\s*=\s*)(["'`])\/tmp\2/g;

export function transform({ files, prefix, readFile, writeFile }) {
  const termuxTmp = `${prefix}/tmp`;
  let changedFiles = 0;
  let sites = 0;
  let alreadyPatched = 0;

  for (const f of files) {
    const orig = readFile(f);
    if (!orig.includes("/tmp")) continue;
    let n = 0;
    let next = orig.replace(RE_SOCKET_TMP, (_m, pre, q) => {
      n++;
      return `${pre}${q}${termuxTmp}${q}`;
    });
    next = next.replace(RE_TMPDIR_FALLBACK, (_m, pre, q) => {
      n++;
      return `${pre}${q}${termuxTmp}${q}`;
    });
    if (n > 0) {
      writeFile(f, next);
      changedFiles++;
      sites += n;
    } else if (orig.includes(`"${termuxTmp}"`) || orig.includes(`\`${termuxTmp}\``) || orig.includes(`'${termuxTmp}'`)) {
      alreadyPatched++;
    }
  }

  return { changedFiles, sites, alreadyPatched };
}
