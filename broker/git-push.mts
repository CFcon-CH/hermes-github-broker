import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fail, objectFormat, pickIds, refName, sameObjectFormat } from './contract.mts';
import type { Runtime } from './contract.mts';
import { ABSENT } from './transport.mts';
import type { Context, Handler } from './operations.mts';
import { canonicalRoot } from './config.mts';
import { protectedDirectory } from './key-access.mts';
import { checkRange } from './commit-range.mts';
import type { Git, Read } from './commit-range.mts';
// Dropped from every git child: tracing, injected configuration, askpass programs,
// alternative repositories, helper program locations, ambient tokens and the search
// path. Prompts are switched off.
const DROPPED = /^(?:PATH|GIT_EXEC_PATH|GIT_TRACE.*|GIT_CURL_VERBOSE|GIT_REDACT_COOKIES|GIT_CONFIG.*|GIT_ASKPASS|SSH_ASKPASS|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_SSH.*|GIT_PROXY_COMMAND|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GCM_TRACE.*)$/i;
// Git and the programs it starts come from fixed system locations, never from the caller's PATH.
const GIT_CANDIDATES = {win32:['C:\\Program Files\\Git\\cmd\\git.exe','C:\\Program Files\\Git\\bin\\git.exe'], posix:['/usr/bin/git','/usr/local/bin/git']};
const GIT_PATH = {win32:'C:\\Program Files\\Git\\cmd;C:\\Windows\\System32;C:\\Windows', posix:'/usr/bin:/bin'};
export function gitEnv(env:NodeJS.ProcessEnv=process.env, platform:NodeJS.Platform=process.platform):NodeJS.ProcessEnv {
  const out:NodeJS.ProcessEnv={};
  for (const [k,v] of Object.entries(env)) if (v!==undefined && !DROPPED.test(k)) out[k]=v;
  return {...out, PATH:platform==='win32'?GIT_PATH.win32:GIT_PATH.posix, GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'never', GIT_NO_REPLACE_OBJECTS:'1'};
}
const WINDOWS='C:\\Windows';
/**
 * The environment of every git child in a clean repository, constructed, never filtered: nothing
 * comes from the broker's environment, so no proxy, TLS or CA setting, trace, toolchain or Node
 * option reaches git or the programs it starts. HOME is the clean repository, so ~/.gitconfig,
 * ~/.config/git and ~/.netrc do not apply; system and global configuration are off. Windows
 * programs, Node's networking among them, need SystemRoot.
 */
export function cleanEnv(dir:string, platform:NodeJS.Platform=process.platform):NodeJS.ProcessEnv {
  const win=platform==='win32';
  return {PATH:win?GIT_PATH.win32:GIT_PATH.posix, HOME:dir, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:path.join(dir,'gitconfig'), GIT_ATTR_NOSYSTEM:'1',
    GIT_NO_REPLACE_OBJECTS:'1', GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'never', ...(win?{SystemRoot:WINDOWS,WINDIR:WINDOWS}:{})};
}
// POSIX: owned by root and writable by nobody else.
const rootOnly = (s:fs.Stats) => s.uid===0 && (s.mode & 0o022)===0;
let defaultGit:string|undefined;
/** The first fixed candidate that is a regular file (on POSIX root-owned, in a root-owned directory); none fails `git-unavailable`. */
export function trustedGit(platform:NodeJS.Platform=process.platform, stat:typeof fs.statSync=fs.statSync):string {
  const isDefault=platform===process.platform && stat===fs.statSync;
  if (isDefault && defaultGit) return defaultGit;
  const win=platform==='win32';
  for (const file of win?GIT_CANDIDATES.win32:GIT_CANDIDATES.posix) {
    try {
      const s=stat(file);
      if (!s.isFile()) continue;
      if (!win && !(rootOnly(s) && rootOnly(stat(path.posix.dirname(file))))) continue;
      if (isDefault) defaultGit=file;
      return file;
    } catch { /* Absent candidate: try the next one. */ }
  }
  return fail('git-unavailable');
}
function git(cwd:string, args:string[], env:NodeJS.ProcessEnv=gitEnv()):string|undefined {
  // Outside the try: a missing trusted git must fail `git-unavailable`, not read as an empty answer.
  const exe=trustedGit();
  try { return execFileSync(exe,args,{cwd,env,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:16*1024*1024,stdio:['ignore','pipe','ignore']}).trim(); }
  catch { return undefined; }
}
export type CleanRepo = {dir:string; toplevel:string; git:Git; read:Read; types:(shas:string[])=>string[]|undefined; dispose:()=>void};
// Commit-graph files of an alternate object store would be trusted for parents during
// traversal, so a crafted one could hide a foreign ancestor; bitmaps likewise describe
// reachability. Both are off. Git still does not verify object hashes on read, so the
// preflight decides from bytes it hashed itself (commit-range.mts).
function cleanConfig(format:ReturnType<typeof objectFormat>):string {
  const sha256=format==='sha256';
  return `[core]\n\trepositoryformatversion = ${sha256?1:0}\n\tbare = true\n\tcommitGraph = false\n[pack]\n\tuseBitmaps = false\n`
    + (sha256?'[extensions]\n\tobjectFormat = sha256\n':'');
}
const STALE_MS = 10*60000;
/**
 * A broker-owned bare repository that borrows only the session's objects through
 * objects/info/alternates: no repository configuration, hooks, refs (so no replace refs),
 * shallow file or grafts. It lives under the broker's private root, checked first (on Windows
 * the new directory is safe by inheriting that root's ACL), from mkdtemp (unpredictable, never
 * pre-created; on POSIX owned and private, else refused); the caller disposes of it in `finally`,
 * and clean repositories a crashed broker left there are removed after ten minutes. Discovery is
 * the only git call in the session repository, and it has no credential capability.
 */
export function cleanRepo(cwd:string, root:string, sha:string):CleanRepo {
  const [toplevel,objects,storage,extra]=git(cwd,['rev-parse','--path-format=absolute','--show-toplevel','--git-path','objects','--show-object-format'])?.split('\n') ?? [];
  // An alternates line starting with # or a quote is special; an absolute path starts with neither.
  /* c8 ignore next */ // Git only names an existing object directory.
  if (!toplevel || !objects || extra!==undefined || /[\r\n]/.test(objects) || !path.isAbsolute(objects) || !fs.statSync(objects,{throwIfNoEntry:false})?.isDirectory()) fail('target-refused');
  const format=objectFormat(sha);
  if (storage!==format) fail('target-refused');
  const {dir,dispose}=privateRepo(root,format,objects);
  const read:Read=shas=>{
    const exe=trustedGit();
    try { return execFileSync(exe,['--git-dir',dir,'cat-file','--batch'],{cwd:dir,env:cleanEnv(dir),input:`${shas.join('\n')}\n`,windowsHide:true,timeout:30000,maxBuffer:256*1024*1024,stdio:['pipe','pipe','ignore']}); }
    /* c8 ignore next */ // cat-file --batch reports missing objects inline; only a crashed git throws.
    catch { return undefined; }
  };
  // One line per requested object, each ended by a newline: its type, or `<sha> missing`. Git answers `missing` with
  // exit status 0 for a loose object it holds but cannot parse, and says so only on stderr, which is read here and never
  // returned or logged. Any failure of the git child, any stderr output or any other output form is no answer, never an
  // absent object.
  const types:CleanRepo['types']=shas=>{
    const exe=trustedGit();
    const r=spawnSync(exe,['--git-dir',dir,'cat-file','--batch-check=%(objecttype)'],{cwd:dir,env:cleanEnv(dir),input:`${shas.join('\n')}\n`,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:1024*1024,stdio:['pipe','pipe','pipe']});
    if (r.error || r.status!==0 || r.stderr!=='' || !r.stdout.endsWith('\n') || r.stdout.includes('\r') || r.stdout.split('\n').length!==shas.length+1) return undefined;
    return r.stdout.slice(0,-1).split('\n');
  };
  return {dir,toplevel,dispose,read,types,git:args=>git(dir,['--git-dir',dir,...args],cleanEnv(dir))};
}
/**
 * The broker-owned bare repository of cleanRepo, without objects of its own; `objects` (an absolute
 * object directory) becomes its only alternate. A branch deletion needs no objects and borrows none.
 */
function privateRepo(root:string, format:ReturnType<typeof objectFormat>, objects?:string):{dir:string; dispose:()=>void} {
  protectedDirectory(root);
  // A live push's repository is younger than its timeouts; an older one is a crash leftover.
  try {
    for (const name of fs.readdirSync(root).filter(n=>n.startsWith('hermes-github-broker-'))) {
      const stale=path.join(root,name), s=fs.lstatSync(stale);
      if (s.isDirectory() && Date.now()-s.mtimeMs>STALE_MS) fs.rmSync(stale,{recursive:true,force:true});
    }
  /* c8 ignore next */ // Only an unreadable private root makes the cleanup throw.
  } catch { /* Best effort: a leftover holds no secret. */ }
  const dir=fs.mkdtempSync(path.join(root,'hermes-github-broker-'));
  /* c8 ignore next */ // Only a concurrent removal makes rmSync throw.
  const dispose=()=>{try {fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});} catch { /* Best effort: the directory holds no secret. */ }};
  try {
    const s=fs.lstatSync(dir);
    if (process.platform!=='win32' && (!s.isDirectory() || s.uid!==process.getuid?.() || s.mode & 0o077)) fail('target-refused');
    fs.mkdirSync(path.join(dir,'refs'));fs.mkdirSync(path.join(dir,'objects','info'),{recursive:true});
    fs.writeFileSync(path.join(dir,'HEAD'),'ref: refs/heads/broker\n');
    if (objects) fs.writeFileSync(path.join(dir,'objects','info','alternates'),`${objects.split(path.sep).join('/')}\n`);
    fs.writeFileSync(path.join(dir,'config'),cleanConfig(format));
    fs.writeFileSync(path.join(dir,'gitconfig'),'');
  } catch (e) { dispose();throw e; }
  return {dir,dispose};
}
/** One `!` helper command: single-quoted paths with forward slashes, then the operation ID. */
export function helperCommand(node:string, script:string, operationId:string):string {
  const quote=(value:string)=>{const p=value.split(path.sep).join('/');if (p.includes("'")) fail('target-refused');return `'${p}'`;};
  return `!${quote(node)} ${quote(script)} ${operationId}`;
}
/**
 * The fixed push. The empty helper first resets every configured helper (manager,
 * keychain, store), so only the broker's own helper can answer; no extra header,
 * askpass or non-HTTP transport. One refspec, no `+`, no tag. The lease binds an update to
 * the exact branch tip checked at admission (empty means absent). Git sends that expected
 * old value in the update, and the server enforces it in the ref transaction. For branch.push,
 * preflight independently proves fast-forward before granting the lease.
 */
export function pushArgs(helper:string, url:string, refspec:string, lease?:string):string[] {
  return ['-c','credential.helper=','-c',`credential.helper=${helper}`,'-c','credential.useHttpPath=true','-c','http.extraHeader=','-c','core.askPass=',
    '-c','protocol.ssh.allow=never','-c','protocol.git.allow=never','-c','protocol.file.allow=never','push','--porcelain',...(lease?[`--force-with-lease=${lease}`]:[]),url,refspec];
}
export function helperScript(runtime:Runtime):string {
  return fileURLToPath(new URL(`./github-${runtime}-credential.mts`,import.meta.url));
}
export async function remoteSha(c:Context, branch:string, sha:string, code:'target-refused'|'verification-failed'):Promise<string|undefined> {
  const ref=await c.http('GET',`/repos/${c.repo.slug}/git/ref/heads/${branch}`,c.token,undefined,true);
  if (ref===ABSENT) return undefined;
  const object=ref.object as Record<string,unknown>|null;
  if (ref.ref!==`refs/heads/${branch}` || object?.type!=='commit' || !sameObjectFormat(object.sha,sha)) fail(code);
  return object.sha;
}
/** git's exit status and its porcelain report (stdout). */
export type PushResult = {ok:boolean; out:string};
function run(dir:string, args:string[], env:NodeJS.ProcessEnv):Promise<PushResult> {
  return new Promise(resolve=>{execFile(trustedGit(),args,{cwd:dir,env,timeout:120000,windowsHide:true,maxBuffer:1024*1024,encoding:'utf8'},(error,out)=>resolve({ok:!error,out}));});
}
/**
 * The broker's one git push of an operation, shared by branch.push and branch.delete: in a fresh
 * private repository (with the checkout's objects for a push, empty for a leased deletion), to the repository's
 * fixed URL, with only the broker's credential helper and the constructed environment. The
 * operation's one credential grant exists only for the duration of the git child.
 */
export async function brokerPush(c:Context, sha:string, refspec:string, lease:string):Promise<PushResult> {
  /* c8 ignore next */ // Production default; tests push to a loopback remote.
  const url=c.deps.push?.url ?? `https://github.com/${c.repo.slug}.git`;
  /* c8 ignore next */ // Production default; tests inject a fake helper.
  const helper=helperCommand(process.execPath,c.deps.push?.helperScript ?? helperScript(c.runtime),c.request.operationId);
  /* c8 ignore next */ // Production defaults; tests inject the checkout and the broker root.
  const root=c.deps.root ?? canonicalRoot(), cwd=c.deps.cwd ?? process.cwd();
  const repo=c.request.operation==='branch.delete' ? privateRepo(root,objectFormat(sha)) : cleanRepo(cwd,root,sha);
  try {
    // No repository hook runs here: the clean repository has none and no hooksPath.
    // The grant's nonce exists only in this child's environment, never in argv or a file.
    const {nonce,revoke}=c.permit();
    // Tests may replace the git child (push.git) to prove a refused operation never reaches it.
    try { return await (c.deps.push?.git ?? run)(repo.dir,['--git-dir',repo.dir,...pushArgs(helper,url,refspec,lease)],{...cleanEnv(repo.dir),HERMES_BROKER_PUSH_GRANT:nonce}); }
    finally { revoke(); }
  } finally { repo.dispose(); }
}
export const pushHandler: Handler = {
  kind:'push',
  fields:()=>({}),
  async preflight(c) {
    const {branch,sha}=c.request as {branch:string; sha:string}, main=c.target.default_branch;
    if (typeof main!=='string' || !refName(main) || branch===main || branch.startsWith('v')) fail('target-refused');
    /* c8 ignore next */ // Production defaults; tests inject the checkout and the broker root.
    const repo=cleanRepo(c.deps.cwd ?? process.cwd(),c.deps.root ?? canonicalRoot(),sha);
    try {
      // Both bases come from GitHub's readback, never from a ref of the caller's checkout.
      const current=await remoteSha(c,branch,sha,'target-refused'), base=await remoteSha(c,main,sha,'target-refused');
      if (!base) fail('target-refused');
      // A remote tip whose object the checkout lacks is named, only on git's own silent answer `<sha> missing`: fetching
      // that branch provides it. A failed or timed out probe, one git commented on stderr (a present but unreadable
      // object also reads `missing`), or any other answer proves nothing and refuses without a reason.
      const tips=[base,current].filter(tip=>tip!==undefined), seen=repo.types(tips);
      if (seen?.length!==tips.length || tips.some((tip,i)=>seen[i]!=='commit' && seen[i]!==`${tip} missing`)) fail('target-refused');
      if (seen.some(type=>type!=='commit')) fail('target-refused','base-unavailable');
      // Bot authorship, workflows and fast-forward, enforced here independently of the runtime.
      /* c8 ignore next */ // Defensive: validatePolicy always sets authorEmails.
      checkRange(repo.git,repo.read,{sha,base,current,emails:c.identity.authorEmails ?? []});
      // Only the initial invocation can mutate. Verification does not need a persisted lease.
      c.pushLease=`refs/heads/${branch}:${current ?? ''}`;
    } finally { repo.dispose(); }
    return {branch,sha,admittedAt:c.now};
  },
  async mutate(c, receipt) {
    const lease=c.pushLease ?? fail('target-refused');
    if (!(await brokerPush(c,receipt.sha!,`${receipt.sha}:refs/heads/${receipt.branch}`,lease)).ok) fail('outcome-unknown');
    return {};
  },
  known:receipt=>typeof receipt.branch==='string' && typeof receipt.sha==='string',
  async readback(c, receipt) {
    if (await remoteSha(c,receipt.branch!,receipt.sha!,'verification-failed')!==receipt.sha) fail('verification-failed');
  },
  ids:receipt=>pickIds(receipt,['branch','sha']),
  attribution:()=>'authenticated-installation',
};
