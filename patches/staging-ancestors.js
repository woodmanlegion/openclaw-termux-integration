export const name = "staging-ancestors";
export const version = "2";
export const description =
  "Allow Android system uid 1000 and shared storage gid 9997 in SQLite staging ancestor trust check";

const ANCHOR = "async function assertTrustedPosixStagingAncestors(e,t,n){";
const MARKER = "/*tclaw:staging-ancestors*/";
const ANDROID_GUARD = `${MARKER}if(process.platform==="android"){let r=t,i=path.dirname(e);for(;;){let s;try{s=await fs$1.lstat(i)}catch(err){if(err&&(err.code==="EACCES"||err.code==="EPERM")){const nx=path.dirname(i);if(nx===i)return;i=nx;continue}throw err}assertDirectory(s,i,"SQLite staging ancestor");const o=s.uid===n||s.uid===0||s.uid===1000;const gw=s.uid===n&&s.gid===n||s.uid===1000&&(s.gid===1000||s.gid===9997);const badW=(s.mode&(gw?2:18))!==0&&!((s.mode&512)!==0&&o&&Number(r.uid)===n);if(!o||badW)throw new Error("SQLite staging ancestor must not allow another user to replace its child: "+i);const nx=path.dirname(i);if(nx===i)return;r=s;i=nx}}`;

export function transform({ files, readFile, writeFile }) {
  let changedFiles = 0;
  let sites = 0;
  let alreadyPatched = 0;

  for (const f of files) {
    const orig = readFile(f);
    if (!orig.includes("assertTrustedPosixStagingAncestors")) continue;
    if (orig.includes(MARKER)) {
      alreadyPatched++;
      continue;
    }
    if (!orig.includes(ANCHOR)) {
      if (/function\s+assertTrustedPosixStagingAncestors/.test(orig)) {
        return { error: `assertTrustedPosixStagingAncestors signature changed in ${f}` };
      }
      continue;
    }
    const next = orig.replace(ANCHOR, ANCHOR + ANDROID_GUARD);
    writeFile(f, next);
    changedFiles++;
    sites++;
  }

  return { changedFiles, sites, alreadyPatched };
}
