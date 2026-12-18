// Test fixture only: a synthetic broker root and a fake API with one closed, bot-authored
// pull request 80. `setup` adds a loopback git remote whose `feat/old` is at HEAD, which the
// API reads unless a test overrides a branch in `heads`; `refusalSetup` has no remote and a git
// child that fails if called. Nothing reaches the network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { BOTS, TOKEN, brokerRoot, fakeGithub } from './flow.fixture.mts';
import { gitServer } from './git-http.fixture.mts';
import { answering } from './git-push.fixture.mts';
import { run as claude } from './github-claude.mts';
import { run as codex } from './github-codex.mts';
import type { Dependencies } from './operations.mts';
type T = {after:(fn:()=>void|Promise<void>)=>void};
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** A fixed commit object on the empty tree: its sha is known before any repository exists. */
const commit = (message:string, tree=EMPTY_TREE) => `tree ${tree}\nauthor synthetic <synthetic@example.com> 0 +0000\ncommitter synthetic <synthetic@example.com> 0 +0000\n\n${message}\n`;
const sha1 = (body:string) => createHash('sha1').update(`commit ${Buffer.byteLength(body)}\0${body}`).digest('hex');
export const repository = 'example/project', HEAD = sha1(commit('head')), NEWER = sha1(commit('newer')), BRANCH = 'feat/old';
type Pull = Record<string,unknown>;
type Push = {url:string; helperScript:string; git?:NonNullable<Dependencies['push']>['git']};
/** The synthetic root, the fake API with pull 80, and the request senders; `remote` reads a branch the API does not override. */
function broker(t:T, runtime:'claude'|'codex', edit:(p:Record<string,any>)=>void, pr:Pull, remote:(branch:string)=>string|undefined, push:Push, sha=HEAD) {
  const heads=new Map<string,string|undefined>([['main','c'.repeat(sha.length)]]);
  const root=brokerRoot(t,runtime,edit), api=fakeGithub(runtime,b=>heads.has(b)?heads.get(b):remote(b)), run=runtime==='claude'?claude:codex, bot=BOTS[runtime==='claude'?0:1];
  api.pulls.set(80,{id:8000,number:80,state:'closed',merged:false,user:{id:bot.id,login:bot.login,type:'Bot'},
    base:{ref:'main',repo:{full_name:repository}},head:{ref:BRANCH,sha,repo:{full_name:repository}},...pr});
  const deps={root,fetch:api.fetch,push};
  const send=(request:Record<string,unknown>, fetch=api.fetch)=>run(JSON.stringify({repository,...request}),{...deps,fetch});
  const remove=(operationId=randomUUID(),extra:Record<string,unknown>={},fetch=api.fetch)=>send({operationId,operation:'branch.delete',branch:BRANCH,sha,prNumber:80,...extra},fetch);
  const verify=(operationId:string)=>send({operationId,operation:'verify'});
  const receipts=()=>fs.readdirSync(path.join(root,'receipts')).filter(f=>f.endsWith('.json'));
  return {root,api,heads,deps,send,remove,verify,receipts};
}
/**
 * The fake API alone, `feat/old` at HEAD in it, and a git child that fails the test if any push
 * starts: for refusals, which must never reach git. `allowPush` hands the next push to `git`.
 */
export function refusalSetup(t:T, runtime:'claude'|'codex'='claude', edit:(p:Record<string,any>)=>void=()=>{}, pr:Pull={}) {
  const pushes:string[][]=[];
  let git:NonNullable<Push['git']>|undefined;
  const push:Push={url:'https://push.invalid/example/project.git',helperScript:path.join(os.tmpdir(),'no-helper.mjs'),git:async(dir,args,env)=>{
    pushes.push(args);
    if (!git) throw new Error('a refused operation reached git');
    return git(dir,args,env);
  }};
  const s=broker(t,runtime,edit,pr,()=>undefined,push);s.heads.set(BRANCH,HEAD);
  return {...s,pushes,allowPush:(next:NonNullable<Push['git']>)=>{git=next;}};
}
/** The fake API and a loopback git remote: for acceptance, readback and lease tests. */
export async function setup(t:T, runtime:'claude'|'codex'='claude', edit:(p:Record<string,any>)=>void=()=>{}, pr:Pull={}, format:'sha1'|'sha256'='sha1') {
  const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'github-broker-delete-')));t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const projects=path.join(base,'remote'), bare=path.join(projects,'example','project.git');
  const git=(...args:string[])=>execFileSync('git',['--git-dir',bare,...args],{encoding:'utf8',windowsHide:true,input:''}).trim();
  fs.mkdirSync(bare,{recursive:true});git('init','-q','--bare',`--object-format=${format}`,'-b','main');
  const emptyTree=git('hash-object','-t','tree','-w','--stdin');
  const writeCommit=(message:string)=>execFileSync('git',['--git-dir',bare,'hash-object','-t','commit','-w','--no-filters','--stdin'],{encoding:'utf8',input:commit(message,emptyTree),windowsHide:true}).trim();
  const sha=writeCommit('head');writeCommit('newer');
  /** Moves the remote branch (undefined deletes it), as a concurrent push or deletion would. */
  const move=(sha:string|undefined)=>{ if (sha) git('update-ref',`refs/heads/${BRANCH}`,sha); else git('update-ref','-d',`refs/heads/${BRANCH}`); };
  const remote=(branch:string)=>{ try { return git('rev-parse','--verify','-q',`refs/heads/${branch}`); } catch { return undefined; } };
  move(sha);
  const hooks:{beforeUpdate?:()=>void}={}, server=await gitServer(projects,TOKEN,hooks);t.after(()=>server.close());
  const helper=path.join(base,'helper.mjs');fs.writeFileSync(helper,answering());
  // A test override in `heads` wins; otherwise the API reads the loopback remote.
  const s=broker(t,runtime,edit,pr,remote,{url:server.url(repository),helperScript:helper},sha);
  /** Ref updates that reached the remote with the helper's credential. */
  const pushes=()=>server.updates;
  return {...s,server,hooks,helper,pushes,move,remote:()=>remote(BRANCH)};
}
