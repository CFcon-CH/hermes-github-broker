import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { cleanEnv, cleanRepo, gitEnv, helperCommand, pushArgs, trustedGit } from './git-push.mts';
import { checkRange } from './commit-range.mts';
import { gitServer } from './git-http.fixture.mts';
import { BOTS, TOKEN, brokerRoot, email, fakeGithub, stubWindowsAcl } from './flow.fixture.mts';
import { g, isolateProcess, pushSetup, repos, setEnv } from './git-push.fixture.mts';
import type { T } from './git-push.fixture.mts';
import { run as claude } from './github-claude.mts';
import { run as codex } from './github-codex.mts';
stubWindowsAcl();
isolateProcess();
test('helper command single-quotes forward-slash paths and refuses a quote',()=>{
  const id=randomUUID();
  assert.equal(helperCommand('/usr/bin/node','/opt/k tools/github-claude-credential.mts',id),`!'/usr/bin/node' '/opt/k tools/github-claude-credential.mts' ${id}`);
  assert.throws(()=>helperCommand("/o'neil/node",'/x.mts',id),{message:'target-refused'});
  const args=pushArgs('!helper','https://github.com/example/project.git',`${'a'.repeat(40)}:refs/heads/feat/x`);
  assert.deepEqual(args.slice(0,4),['-c','credential.helper=','-c','credential.helper=!helper']);
  for (const setting of ['credential.useHttpPath=true','http.extraHeader=','core.askPass=','protocol.ssh.allow=never','protocol.git.allow=never','protocol.file.allow=never']) assert.ok(args.includes(setting),setting);
  assert.deepEqual(args.slice(-4),['push','--porcelain','https://github.com/example/project.git',`${'a'.repeat(40)}:refs/heads/feat/x`]);
  assert.equal(args.some(a=>/force|delete|tags|mirror|^\+/.test(a)),false);
});
test('git child environment drops ambient tokens, tracing and injected configuration',()=>{
  const input={PATH:'p',Path:'evil',GH_TOKEN:'x',GITHUB_TOKEN:'x',GIT_TRACE:'1',GIT_TRACE_CURL:'1',GIT_CURL_VERBOSE:'1',GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'http.extraHeader',GIT_CONFIG_PARAMETERS:'x',GIT_ASKPASS:'x',SSH_ASKPASS:'x',GIT_DIR:'x',GIT_EXEC_PATH:'evil',GIT_TERMINAL_PROMPT:'1',LANG:'C'};
  assert.deepEqual(gitEnv(input,'win32'),{LANG:'C',PATH:'C:\\Program Files\\Git\\cmd;C:\\Windows\\System32;C:\\Windows',GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never',GIT_NO_REPLACE_OBJECTS:'1'});
  assert.deepEqual(gitEnv(input,'linux'),{LANG:'C',PATH:'/usr/bin:/bin',GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never',GIT_NO_REPLACE_OBJECTS:'1'});
});
test('git child environment is constructed, not inherited',t=>{
  // The broker's own environment carries proxy, TLS, toolchain and Node settings; none may reach a git child.
  setEnv(t,{HTTPS_PROXY:'http://127.0.0.1:9',GIT_SSL_NO_VERIFY:'1',DEVELOPER_DIR:'/attacker',NODE_OPTIONS:'--require=/attacker.js',SSL_CERT_FILE:'/attacker.pem'});
  const dir=path.resolve('clean'), common={HOME:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(dir,'gitconfig'),GIT_ATTR_NOSYSTEM:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'};
  assert.deepEqual(cleanEnv(dir,'win32'),{PATH:'C:\\Program Files\\Git\\cmd;C:\\Windows\\System32;C:\\Windows',...common,SystemRoot:'C:\\Windows',WINDIR:'C:\\Windows'});
  for (const platform of ['linux','darwin'] as const) assert.deepEqual(cleanEnv(dir,platform),{PATH:'/usr/bin:/bin',...common},platform);
});
test('trusted git comes from fixed system paths only, never from PATH',()=>{
  type Entry={file?:boolean; uid?:number; mode?:number};
  const stat=(entries:Record<string,Entry>)=>{
    const seen:string[]=[];
    const fn=((p:string)=>{seen.push(p);const e=entries[p];if (!e) throw new Error('ENOENT');return {isFile:()=>e.file ?? true,uid:e.uid ?? 0,mode:e.mode ?? 0o755};}) as unknown as typeof fs.statSync;
    return {fn,seen};
  };
  const cmd='C:\\Program Files\\Git\\cmd\\git.exe';
  const bin='C:\\Program Files\\Git\\bin\\git.exe';
  const saved=process.env.PATH;process.env.PATH='/attacker/bin';
  try {
    assert.equal(trustedGit('win32',stat({[cmd]:{},[bin]:{}}).fn),cmd);
    assert.equal(trustedGit('win32',stat({[cmd]:{file:false},[bin]:{}}).fn),bin);
    assert.throws(()=>trustedGit('win32',stat({}).fn),{message:'git-unavailable'});
    const posix=stat({'/usr/bin/git':{},'/usr/bin':{},'/usr/local/bin/git':{},'/usr/local/bin':{}});
    assert.equal(trustedGit('linux',posix.fn),'/usr/bin/git');
    assert.equal(posix.seen.some(p=>p.startsWith('/attacker')),false);
    // Non-root owner, group/other-writable file or directory: refused, next candidate.
    assert.equal(trustedGit('darwin',stat({'/usr/bin/git':{uid:501},'/usr/bin':{},'/usr/local/bin/git':{},'/usr/local/bin':{}}).fn),'/usr/local/bin/git');
    assert.throws(()=>trustedGit('linux',stat({'/usr/bin/git':{mode:0o775},'/usr/bin':{},'/usr/local/bin/git':{},'/usr/local/bin':{mode:0o777}}).fn),{message:'git-unavailable'});
    assert.throws(()=>trustedGit('linux',stat({'/usr/bin/git':{},'/usr/bin':{uid:1000},'/usr/local/bin/git':{mode:0o757},'/usr/local/bin':{}}).fn),{message:'git-unavailable'});
  } finally {if (saved===undefined) delete process.env.PATH; else process.env.PATH=saved;}
});
test('author preflight admits own-bot commits and refuses foreign authors, committers and workflow paths',t=>{
  const r=repos(t),own=[email(0).toLowerCase()],repo=cleanRepo(r.work,brokerRoot(t,'claude'),r.main);t.after(repo.dispose);
  const checkCommits=(sha:string,base:string,emails:string[])=>checkRange(repo.git,repo.read,{sha,base,emails});
  const good=r.commit('src/a.txt');assert.doesNotThrow(()=>checkCommits(good,r.main,own));
  const workflow=r.commit('.github/workflows/ci.yml');assert.throws(()=>checkCommits(workflow,r.main,own),{message:'target-refused'});
  g(r.work,'reset','-q','--hard',good);
  const other=r.commit('src/b.txt',email(1));assert.throws(()=>checkCommits(other,r.main,own),{message:'target-refused'});
  assert.doesNotThrow(()=>checkCommits(other,r.main,[...own,email(1).toLowerCase()]));
  g(r.work,'reset','-q','--hard',good);
  const operator=r.commit('src/c.txt',email(0),'operator@example.com');assert.throws(()=>checkCommits(operator,r.main,own),{message:'target-refused'});
});
test('Windows-safe helper quoting reaches a credential helper, and no configured personal helper answers',async t=>{
  const r=repos(t),sha=r.commit('src/a.txt'),id=randomUUID(),log=path.join(r.base,'helper.log'),personal=path.join(r.base,'personal.log');
  const dir=path.join(r.base,'helper dir');fs.mkdirSync(dir);
  const fake=path.join(dir,'fake helper.mjs');
  fs.writeFileSync(fake,`import fs from 'node:fs';let input='';for await (const c of process.stdin) input+=c;
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({argv:process.argv.slice(2),input,env:Object.values(process.env).some(v=>v&&v.includes(${JSON.stringify(TOKEN)}))})+'\\n');
if(process.argv[3]==='get') process.stdout.write('username=x-access-token\\npassword=${TOKEN}\\n');`);
  fs.writeFileSync(path.join(r.base,'personal.mjs'),`import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(personal)},'called\\n');process.stdout.write('username=me\\npassword=${TOKEN}\\n');`);
  g(r.work,'config','credential.helper',helperCommand(process.execPath,path.join(r.base,'personal.mjs'),id));
  const server=await gitServer(r.projects,TOKEN);t.after(()=>server.close());
  // A URL-scoped helper is more specific than the plain reset; it must not answer either.
  g(r.work,'config',`credential.${new URL(server.url('example/project')).origin}.helper`,helperCommand(process.execPath,path.join(r.base,'personal.mjs'),id));
  const args=pushArgs(helperCommand(process.execPath,fake,id),server.url('example/project'),`${sha}:refs/heads/feat/x`);
  assert.equal(args.join(' ').includes(TOKEN),false);
  // Asynchronous: the loopback server runs in this process.
  // System and global configuration stay out, so even a regression cannot reach a real credential manager.
  await promisify(execFile)(trustedGit(),args,{cwd:r.work,env:{...gitEnv(),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(r.base,'global.gitconfig')},windowsHide:true,timeout:60000});
  assert.equal(r.remote('feat/x'),sha);assert.ok(server.authorized.length>0);assert.ok(server.authorized.every(u=>u==='x-access-token'));
  const calls=fs.readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.deepEqual(calls[0].argv,[id,'get']);assert.match(calls[0].input,/path=example\/project\.git/);
  assert.equal(calls.some(c=>c.env),false);assert.equal(fs.existsSync(personal),false);
});
for (const [runtime,run,index] of [['claude',claude,0],['codex',codex,1]] as const) test(`${runtime} branch.push pushes own-bot commits through the helper and reads the ref back`,async t=>{
  const r=repos(t),root=brokerRoot(t,runtime),api=fakeGithub(runtime,b=>r.remote(b));
  r.commit('src/one.txt',email(index));const sha=r.commit('src/two.txt',email(index));
  const helperLog=path.join(r.base,'helper.log'),fake=path.join(r.base,'helper.mjs');
  fs.writeFileSync(fake,`import fs from 'node:fs';for await (const c of process.stdin);fs.appendFileSync(${JSON.stringify(helperLog)},process.argv.slice(2).join(' ')+'\\n');if(process.argv[3]==='get')process.stdout.write('username=x-access-token\\npassword=${TOKEN}\\n');`);
  const server=await gitServer(r.projects,TOKEN);t.after(()=>server.close());
  const deps={root,fetch:api.fetch,cwd:r.work,push:{url:server.url('example/project'),helperScript:fake}};
  const request={operationId:randomUUID(),repository:'example/project',operation:'branch.push',branch:'feat/x',sha};
  const result=await run(JSON.stringify(request),deps);
  assert.deepEqual(result,{ok:true,operationId:request.operationId,runtime,repository:'example/project',operation:'branch.push',branch:'feat/x',sha,status:'verified',attribution:'authenticated-installation',bot:BOTS[index].login});
  assert.equal(r.remote('feat/x'),sha);assert.match(fs.readFileSync(helperLog,'utf8'),new RegExp(`^${request.operationId} get`));
  assert.deepEqual(api.calls.find(c=>c.url.endsWith('/access_tokens'))?.body.permissions,{contents:'write'});
  assert.equal(JSON.stringify(result).includes(TOKEN),false);
  const disk=fs.readdirSync(path.join(root,'receipts')).map(n=>fs.readFileSync(path.join(root,'receipts',n),'utf8')).join('');
  assert.equal(disk.includes(TOKEN),false);assert.match(disk,/"version":2,"kind":"push"/);
  assert.equal((await run(JSON.stringify(request),deps)).ok,true);
  assert.equal((await run(JSON.stringify({...request,branch:'feat/y'}),deps)).error,'operation-conflict');
});
test('branch.push refusals happen before any push',async t=>{
  const r=repos(t),root=brokerRoot(t,'claude'),api=fakeGithub('claude',b=>r.remote(b));
  const good=r.commit('src/a.txt');
  const server=await gitServer(r.projects,TOKEN);t.after(()=>server.close());
  const deps={root,fetch:api.fetch,cwd:r.work,push:{url:server.url('example/project'),helperScript:path.join(r.base,'absent.mjs')}};
  const push=(extra:Record<string,unknown>)=>claude(JSON.stringify({operationId:randomUUID(),repository:'example/project',operation:'branch.push',branch:'feat/x',sha:good,...extra}),deps);
  for (const branch of ['main','v1.2.0']) assert.equal((await push({branch})).error,'target-refused',branch);
  assert.equal((await push({sha:'0'.repeat(40)})).error,'target-refused');
  const foreign=r.commit('src/b.txt',email(1));assert.equal((await push({sha:foreign})).error,'target-refused');
  g(r.work,'reset','-q','--hard',good);const workflow=r.commit('.github/workflows/x.yml');assert.equal((await push({sha:workflow})).error,'target-refused');
  // The remote branch moved to a commit that sha does not contain: not a fast-forward.
  g(r.work,'reset','-q','--hard',good);const side=r.commit('src/side.txt');g(r.work,'push','-q',r.bare,`${side}:refs/heads/feat/x`);
  g(r.work,'reset','-q','--hard',good);const diverged=r.commit('src/c.txt');assert.equal((await push({sha:diverged})).error,'target-refused');
  for (const workflows of [true]) assert.equal((await push({workflows})).error,'invalid-request');
  assert.equal(server.refused+server.authorized.length,0);assert.equal(r.remote('feat/x'),side);
});
const sh=(p:string)=>p.split(path.sep).join('/');
/** A pre-push hook in the work clone that logs each run; returns the log path. */
function installHook(r:ReturnType<typeof repos>):string {
  const hooks=path.join(r.base,'hooks'), runs=path.join(r.base,'hook-runs.log');
  fs.mkdirSync(hooks,{recursive:true});
  fs.writeFileSync(path.join(hooks,'pre-push'),`#!/bin/sh\necho run >> '${sh(runs)}'\nexit 0\n`,{mode:0o755});
  g(r.work,'config','core.hooksPath',hooks);
  return runs;
}
test('a verified broker push runs no repository hook, and a replay returns the same receipt',async t=>{
  const p=await pushSetup(t,'claude'), hookLog=installHook(p.r);
  const runs=()=>fs.existsSync(hookLog)?fs.readFileSync(hookLog,'utf8').split('\n').filter(Boolean).length:0;
  // Control: a plain push from the work clone runs the hook where the platform can start it.
  execFileSync(trustedGit(),['push','-q',p.r.bare,`${p.r.main}:refs/heads/control`],{cwd:p.r.work,windowsHide:true,
    env:{...gitEnv(),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(p.r.base,'global.gitconfig')}});
  const before=runs();
  if (process.platform!=='win32') assert.equal(before,1,'the control push runs the hook');
  const result=await p.push();
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.status,'verified');assert.equal(Object.hasOwn(result,'attributionRecorded'),false);
  assert.equal(p.r.remote('feat/x'),p.sha);
  assert.equal(runs(),before,'the broker push ran no hook');
  const replay=await p.push();
  assert.equal(replay.ok,true);assert.deepEqual(replay,result);
});
test('a rejected push and a failed verification leave the branch unverified',async t=>{
  for (const options of [{password:'wrong-synthetic'},{lie:true}]) {
    const p=await pushSetup(t,'claude',options);
    assert.equal((await p.push()).error,options.lie?'verification-failed':'outcome-unknown');
  }
});
test('a Codex broker push verifies with its own identity',async t=>{
  const p=await pushSetup(t,'codex');
  const result=await p.push();
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.runtime,'codex');assert.equal(p.r.remote('feat/x'),p.sha);
});
