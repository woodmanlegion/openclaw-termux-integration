export const name = "hardlink-fallback";
export const version = "2";
export const description =
  "Use link-or-copy, COPYFILE_EXCL, Android rename move, and content-verified artifact publication where SELinux blocks link(2) with EACCES";

const RE_LINK_REQ = /(strategy\s*:\s*(?:[^{};]{0,80}?\?\s*)?)(["'`])link-required\2/g;

const PRESERVE_ORIG = "if(n.isSymbolicLink())fs.symlinkSync(fs.readlinkSync(e),t);else fs.linkSync(e,t)";
const PRESERVE_MARKER = "/*tclaw:preserve-copy*/";
const PRESERVE_FIXED = `${PRESERVE_MARKER}if(n.isSymbolicLink())fs.symlinkSync(fs.readlinkSync(e),t);else{try{fs.linkSync(e,t)}catch(err){if(err&&(err.code==="EACCES"||err.code==="EPERM"||err.code==="ENOTSUP"||err.code==="EXDEV"))fs.copyFileSync(e,t,fs.constants.COPYFILE_EXCL);else throw err}}`;

const ARCHIVE_ORIG = "try{fs.linkSync(r,n)}catch(e){if(!hasErrnoCode(e,`EEXIST`))throw e}";
const ARCHIVE_MARKER = "/*tclaw:archive-copy*/";
const ARCHIVE_FIXED = `${ARCHIVE_MARKER}try{fs.linkSync(r,n)}catch(e){if(e&&(e.code==="EACCES"||e.code==="EPERM"||e.code==="ENOTSUP")){try{fs.copyFileSync(r,n,fs.constants.COPYFILE_EXCL)}catch(e2){if(!hasErrnoCode(e2,"EEXIST"))throw e2}}else if(!hasErrnoCode(e,"EEXIST"))throw e}`;

const NOREPLACE_ANCHOR = "async function moveLegacyMigrationFileNoReplace(e,t,n){";
const NOREPLACE_MARKER = "/*tclaw:android-noreplace-move*/";
const NOREPLACE_FIXED = `${NOREPLACE_ANCHOR}${NOREPLACE_MARKER}if(process.platform==="android"){const r=await pinMoveParent(e,t);try{const a=path.join(r.receipt.realPath,path.basename(t)),o=path.join(r.receipt.realPath,path.basename(n));const st=fs.lstatSync(a,{bigint:true});if(!st.isFile()||st.isSymbolicLink())throw new FsSafeError("invalid-path","legacy migration move requires a regular file");if(fs.lstatSync(o,{throwIfNoEntry:false}))throw new FsSafeError("already-exists","destination already exists");const fd=fs.openSync(a,"r");try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}fs.renameSync(a,o);requireDirectorySync(await r.sync(),"Legacy migration source directory");return}finally{await r.close()}}`;

const ARTIFACT_PUB_ANCHOR = "function assertMigrationArtifactPublication(e,t,n,r){";
const ARTIFACT_PUB_MARKER = "/*tclaw:android-artifact-pub*/";
const ARTIFACT_PUB_FIXED = `${ARTIFACT_PUB_ANCHOR}${ARTIFACT_PUB_MARKER}if(process.platform==="android"){const i=fs.lstatSync(t,{bigint:true}),a=fs.lstatSync(e,{bigint:true});if(!i.isFile()||!a.isFile())throw new Error("publication paths changed or have unexpected aliases");if(i.dev===a.dev&&i.ino===a.ino){if(a.nlink!==2n||!sameMigrationArtifact(readMigrationArtifactIdentity(e,2n,void 0,r),n)||!sameMigrationArtifact(readMigrationArtifactIdentity(t,2n,void 0,r),n))throw new Error("publication paths changed or have unexpected aliases");return}if(a.nlink!==1n||i.nlink!==1n||!sameMigrationArtifact(readMigrationArtifactIdentity(e,1n,void 0,r),n)||!sameSourceContent(readMigrationArtifactIdentity(t,1n,void 0,r),n))throw new Error("publication paths changed or have unexpected aliases");return}`;

const ARTIFACT_END_ORIG =
  "if(!sameMigrationArtifact(readMigrationArtifactIdentity(t,1n,void 0,a),n))throw new Error(`artifact changed during publication`)}";
const ARTIFACT_END_MARKER = "/*tclaw:android-artifact-end*/";
const ARTIFACT_END_FIXED = `${ARTIFACT_END_MARKER}if(!(process.platform==="android"?sameSourceContent(readMigrationArtifactIdentity(t,1n,void 0,a),n):sameMigrationArtifact(readMigrationArtifactIdentity(t,1n,void 0,a),n)))throw new Error("artifact changed during publication")}`;

export function transform({ files, readFile, writeFile }) {
  let changedFiles = 0;
  let sites = 0;
  let alreadyPatched = 0;

  for (const f of files) {
    const orig = readFile(f);
    let next = orig;
    let fileSites = 0;

    if (next.includes("link-required") && !f.includes("state-migrations.no-replace-move")) {
      next = next.replace(RE_LINK_REQ, (_m, pre, q) => {
        fileSites++;
        return `${pre}${q}link-or-copy${q}`;
      });
    }
    for (const [anchor, marker, fixed] of [
      [NOREPLACE_ANCHOR, NOREPLACE_MARKER, NOREPLACE_FIXED],
      [ARTIFACT_PUB_ANCHOR, ARTIFACT_PUB_MARKER, ARTIFACT_PUB_FIXED],
      [ARTIFACT_END_ORIG, ARTIFACT_END_MARKER, ARTIFACT_END_FIXED],
      [PRESERVE_ORIG, PRESERVE_MARKER, PRESERVE_FIXED],
      [ARCHIVE_ORIG, ARCHIVE_MARKER, ARCHIVE_FIXED],
    ]) {
      if (next.includes(marker)) {
        alreadyPatched++;
      } else if (next.includes(anchor)) {
        next = next.replace(anchor, fixed);
        fileSites++;
      }
    }

    if (next !== orig) {
      writeFile(f, next);
      changedFiles++;
      sites += fileSites;
    }
  }

  return { changedFiles, sites, alreadyPatched };
}
