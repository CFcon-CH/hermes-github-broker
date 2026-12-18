// Fail-closed edges of each module, reached directly: malformed provider answers,
// malformed requests and policies, and settled receipts without their target IDs.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { jwt, authenticateRepository } from './auth.mts';
import { parseRequest, payload } from './contract.mts';
import { canonicalRoot, validatePolicy } from './config.mts';
import type { Identity } from './config.mts';
import { checkRange } from './commit-range.mts';
import { credential } from './credential.mts';
import { cleanRepo, helperScript, pushHandler } from './git-push.mts';
import { issueHandler } from './issues.mts';
import { pullHandler } from './pulls.mts';
import { runHandler } from './runs.mts';
import { readyHandler } from './ready.mts';
import type { Context } from './operations.mts';
import type { Receipt } from './receipt.mts';
import { ReceiptStore } from './receipt.mts';
import { ABSENT, transport } from './transport.mts';
import { protectedDirectory, readProtectedSync } from './key-access.mts';
import { brokerRoot, stubWindowsAcl } from './flow.fixture.mts';
stubWindowsAcl();
const rsa = generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}) as string;
const identity = {appId:1,clientId:'Iv.edge',botId:2,botLogin:'edge[bot]',installationId:3,keyRef:'edge.pem',operations:['issue.create'],repositories:[{slug:'example/project',id:4}]} as Identity;
const repo = {slug:'example/project',id:4};
type Answer = Record<string,unknown>|(()=>never);
/** An Http that answers by endpoint; unknown endpoints fail the test. */
function fakeHttp(answers:Record<string,Answer>) {
  return async (method:string, endpoint:string) => {
    const answer = answers[`${method} ${endpoint}`] ?? answers[endpoint];
    assert.ok(answer, `${method} ${endpoint}`);
    return typeof answer === 'function' ? answer() : answer;
  };
}
const happyAuth = (overrides:Record<string,Answer>={}) => fakeHttp({
  '/app':{id:1,client_id:'Iv.edge',slug:'edge',permissions:{issues:'write'}},
  '/repos/example/project/installation':{id:3,app_id:1,suspended_at:null,permissions:{issues:'write'}},
  '/app/installations/3/access_tokens':{token:'synthetic',expires_at:new Date(Date.now()+3600_000).toISOString()},
  '/users/edge%5Bbot%5D':{id:2,login:'edge[bot]',type:'Bot'},
  '/repos/example/project':{id:4,full_name:'example/project',private:false},
  ...overrides,
});
const authenticate = (http:ReturnType<typeof fakeHttp>, entry:typeof repo & {private?:true}=repo) => authenticateRepository(http,Buffer.from(rsa),identity,entry,Date.now(),{issues:'write'});

test('jwt refuses a non-RSA, a short RSA and an unreadable key',()=>{
  const ec = generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({type:'pkcs8',format:'pem'});
  const short = generateKeyPairSync('rsa',{modulusLength:1024}).privateKey.export({type:'pkcs8',format:'pem'});
  for (const key of [ec,short,'not a key']) assert.throws(()=>jwt(Buffer.from(key),'Iv.edge',Date.now()),{message:'key-access-denied'});
});
test('authentication refuses a broad token, a wrong repository list, a failed bot lookup and a private target',async()=>{
  assert.equal((await authenticate(happyAuth())).token,'synthetic');
  const token = {token:'synthetic',expires_at:new Date(Date.now()+3600_000).toISOString()};
  await assert.rejects(authenticate(happyAuth({'/app/installations/3/access_tokens':{...token,repository_selection:'all'}})),{message:'auth-refused'});
  for (const repositories of ['x',[],[null],[{id:5,full_name:'example/project',private:false}]])
    await assert.rejects(authenticate(happyAuth({'/app/installations/3/access_tokens':{...token,repositories}})),{message:'auth-refused'});
  await assert.rejects(authenticate(happyAuth({'/users/edge%5Bbot%5D':()=>{throw new Error('network');}})),{message:'auth-refused'});
  for (const target of [{id:4,full_name:'example/project',private:true},{id:4,full_name:'example/project',private:false,visibility:'internal'}])
    await assert.rejects(authenticate(happyAuth({'/repos/example/project':target})),{message:'target-refused'});
});

for (const entry of [repo,{...repo,private:true as const}]) {
  const expected = 'private' in entry, visibility = expected ? 'private' : 'public';
  const target = {id:repo.id,full_name:repo.slug,private:expected,visibility};
  const mint = '/app/installations/3/access_tokens', endpoint = '/repos/example/project';
  const answers = (listed:{private:boolean}, readback:Answer) => happyAuth({
    [mint]:{token:'synthetic',expires_at:new Date(Date.now()+3600_000).toISOString(),repositories:[{id:repo.id,full_name:repo.slug,...listed}]},
    [endpoint]:readback,
  });
  test(`${visibility} policy checks a repository named in the minted token`,async()=>{
    assert.equal((await authenticate(answers({private:expected},target),entry)).token,'synthetic');
    await assert.rejects(authenticate(answers({private:!expected},target),entry),{message:'auth-refused'});
  });
  test(`${visibility} policy checks private and visibility on the target readback`,async()=>{
    for (const reported of [visibility,undefined]) {
      const readback = {...target,visibility:reported};
      assert.deepEqual((await authenticate(answers({private:expected},readback),entry)).target,readback);
    }
    for (const readback of [{...target,private:!expected},{...target,visibility:expected?'public':'private'},{...target,visibility:'internal'}]) {
      await assert.rejects(authenticate(answers({private:expected},readback),entry),{message:'target-refused'});
    }
  });
}

test('parseRequest refuses oversized, malformed, unknown and empty update requests',()=>{
  const base = {operationId:randomUUID(),repository:'example/project'};
  for (const text of ['x'.repeat(65537),'{',JSON.stringify({...base,operation:'repo.create'}),JSON.stringify({...base,operation:'issue.update',issueNumber:1}),
    JSON.stringify({...base,operation:'issue.update',issueNumber:1,state:'merged'}),JSON.stringify({...base,operation:'issue.update',issueNumber:1,stateReason:'duplicate'})])
    assert.throws(()=>parseRequest(text),{message:'invalid-request'});
  assert.deepEqual(payload(parseRequest(JSON.stringify({...base,operation:'issue.update',issueNumber:1,stateReason:'completed'}))),{state_reason:'completed'});
});

test('policy validation refuses an unknown version, a malformed identity and an empty repository list',()=>{
  const request = parseRequest(JSON.stringify({operationId:randomUUID(),repository:'example/project',operation:'issue.create',title:'x'}));
  const runtime = (i:Record<string,unknown>={}) => ({appId:1,clientId:'Iv.a',botId:2,botLogin:'a[bot]',installationId:3,keyRef:'a.pem',operations:['issue.create'],repositories:[{slug:'example/project',id:4}],...i});
  const policy = (version:number,claude:Record<string,unknown>) => ({version,enabled:true,runtimes:{claude}});
  assert.equal(validatePolicy(policy(1,runtime()),'claude',request).botId,2);
  assert.throws(()=>validatePolicy(policy(3,runtime()),'claude',request),{message:'policy-invalid'});
  for (const bad of [{appId:0},{clientId:'bad id'},{botLogin:'not-a-bot'},{keyRef:'../x.pem'},{repositories:[]},{repositories:'x'}])
    assert.throws(()=>validatePolicy(policy(1,runtime(bad)),'claude',request),{message:'policy-invalid'},JSON.stringify(bad));
});
test('an unreadable OS account disables the broker',t=>{
  t.mock.method(os,'userInfo',()=>{throw new Error('no account');});
  assert.throws(()=>canonicalRoot(),{message:'policy-disabled'});
});

test('a credential get without an injected root reads the OS account root',async t=>{
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'github-broker-home-')));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  t.mock.method(os,'userInfo',()=>({homedir:home}));
  await assert.rejects(credential('claude',[randomUUID(),'get'],'protocol=https\nhost=github.com\npath=example/project.git\n',{env:{}}),{message:'policy-disabled'});
});

test('the production credential helper lives beside the broker entrypoints',()=>{
  for (const runtime of ['claude','codex','qwen'] as const) {
    const script = helperScript(runtime);
    assert.equal(path.basename(script),`github-${runtime}-credential.mts`);assert.ok(fs.existsSync(script));
  }
});

/** A git object as `cat-file --batch` prints it, named by its real SHA-1. */
const object = (type:string, body:string|Buffer) => {
  const bytes = Buffer.from(body), sha = createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
  return {sha, out:Buffer.concat([Buffer.from(`${sha} ${type} ${bytes.length}\n`),bytes,Buffer.from('\n')])};
};
const ident = (role:string) => `${role} Bot <33+bot[bot]@users.noreply.github.com> 1 +0000`;
const EMAILS = ['33+bot[bot]@users.noreply.github.com'];
const emptyTree = object('tree','');
/** checkRange over a fixed object set: rev-list lists `listed`, cat-file answers from `objects`. */
function range(objects:{sha:string;out:Buffer}[], listed:string[], sha:string, base:string, current?:string) {
  const bySha = new Map(objects.map(o=>[o.sha,o.out]));
  return () => checkRange(()=>listed.join('\n'),shas=>Buffer.concat(shas.map(s=>bySha.get(s) ?? Buffer.from(`${s} missing\n`))),{sha,base,current,emails:EMAILS});
}
test('commit parsing refuses a missing tree, a missing committer and a later author header',()=>{
  const base = object('commit',`tree ${emptyTree.sha}\n${ident('author')}\n${ident('committer')}\n\nbase\n`);
  for (const body of [`${ident('author')}\n${ident('committer')}\n\nno tree\n`,`tree ${emptyTree.sha}\nparent ${base.sha}\n${ident('author')}\n\nno committer\n`,
    `tree ${emptyTree.sha}\nparent ${base.sha}\n${ident('author')}\n${ident('committer')}\n${ident('author')}\n\nlater author\n`]) {
    const tip = object('commit',body);
    assert.throws(range([base,tip,emptyTree],[tip.sha,base.sha],tip.sha,base.sha),{message:'target-refused'},body);
  }
});
test('a commit without a line break refuses, and a parentless commit outside the base passes',()=>{
  const base = object('commit',`tree ${emptyTree.sha}\n${ident('author')}\n${ident('committer')}\n\nbase\n`);
  const bare = object('commit',`tree ${emptyTree.sha}`);
  assert.throws(range([base,bare,emptyTree],[bare.sha,base.sha],bare.sha,base.sha),{message:'target-refused'});
  const orphan = object('commit',`tree ${emptyTree.sha}\n${ident('author')}\n${ident('committer')}\n\norphan\n`);
  range([base,orphan,emptyTree],[orphan.sha,base.sha],orphan.sha,base.sha)();
});
test('a diamond history is walked once, and a malformed tree entry or a changed workflow refuses',()=>{
  const base = object('commit',`tree ${emptyTree.sha}\n${ident('author')}\n${ident('committer')}\n\nbase\n`);
  const commit = (tree:string, parents:string[], message:string) => object('commit',`tree ${tree}\n${parents.map(p=>`parent ${p}\n`).join('')}${ident('author')}\n${ident('committer')}\n\n${message}\n`);
  const left = commit(emptyTree.sha,[base.sha],'left'), right = commit(emptyTree.sha,[base.sha],'right'), merge = commit(emptyTree.sha,[left.sha,right.sha],'merge');
  const tip = commit(emptyTree.sha,[merge.sha,left.sha],'tip');
  const all = [base,left,right,merge,tip,emptyTree];
  range(all,[tip.sha,merge.sha,left.sha,right.sha,base.sha],tip.sha,base.sha)();
  const broken = object('tree',Buffer.from('100644'));
  const bad = commit(broken.sha,[base.sha],'bad tree');
  assert.throws(range([base,bad,emptyTree,broken],[bad.sha,base.sha],bad.sha,base.sha),{message:'target-refused'});
  // Workflows added beside an existing non-tree `.github` entry change the signature.
  const blob = Buffer.from('0123456789abcdef0123','latin1'), workflow = object('tree',Buffer.concat([Buffer.from('100644 ci.yml\0'),blob]));
  const github = object('tree',Buffer.concat([Buffer.from('40000 workflows\0'),Buffer.from(workflow.sha,'hex')]));
  const root = object('tree',Buffer.concat([Buffer.from('40000 .github\0'),Buffer.from(github.sha,'hex'),Buffer.from('100644 b.txt\0'),blob,Buffer.from('100644 a.txt\0'),blob]));
  const plain = object('tree',Buffer.concat([Buffer.from('100644 .github\0'),blob]));
  const parent = commit(plain.sha,[base.sha],'plain'), child = commit(root.sha,[parent.sha],'workflow');
  assert.throws(range([base,parent,child,emptyTree,plain,root,github,workflow],[child.sha,parent.sha,base.sha],child.sha,base.sha),{message:'target-refused'});
});

const receipt = (r:Partial<Receipt>) => ({version:2,digest:'0'.repeat(64),status:'known',fieldHashes:{},...r}) as Receipt;
const context = (http:ReturnType<typeof fakeHttp>, extra:Partial<Context>={}) => ({http,token:'synthetic',target:{},identity,repo,runtime:'claude',now:Date.now(),deps:{},permit:()=>({nonce:'',revoke:()=>{}}),...extra}) as unknown as Context;
test('readback without the receipt target IDs stays outcome-unknown',async()=>{
  const c = context(fakeHttp({}));
  await assert.rejects(issueHandler.readback(c,receipt({version:1,operation:'issue.create'})),{message:'outcome-unknown'});
  await assert.rejects(pullHandler.readback(c,receipt({operation:'pr.update',prNumber:1})),{message:'outcome-unknown'});
  await assert.rejects(runHandler.readback(c,receipt({operation:'run.rerun',runId:1})),{message:'outcome-unknown'});
  await assert.rejects(readyHandler.mutate(c,receipt({operation:'pr.ready'}),()=>{}),{message:'outcome-unknown'});
  await assert.rejects(readyHandler.readback(c,receipt({operation:'pr.ready'})),{message:'outcome-unknown'});
});
test('mutations without a provider ID learn nothing, and a comment on another issue fails verification',async()=>{
  const request = (r:Record<string,unknown>) => ({operationId:randomUUID(),repository:'example/project',...r});
  const empty = fakeHttp({'POST /repos/example/project/issues':{},'POST /repos/example/project/issues/1/comments':{},'PATCH /repos/example/project/pulls/1':{}});
  assert.deepEqual(await issueHandler.mutate(context(empty,{request:request({operation:'issue.create',title:'x'})} as Partial<Context>),receipt({}),()=>{}),{});
  assert.deepEqual(await pullHandler.mutate(context(empty,{request:request({operation:'pr.comment',prNumber:1,body:'x'})} as Partial<Context>),receipt({}),()=>{}),{});
  assert.deepEqual(await pullHandler.mutate(context(empty,{request:request({operation:'pr.update',prNumber:1,title:'x'})} as Partial<Context>),receipt({}),()=>{}),{});
  const comment = fakeHttp({'/repos/example/project/issues/comments/9':{id:9,issue_url:'https://api.github.com/repos/example/project/issues/2'}});
  await assert.rejects(issueHandler.readback(context(comment),receipt({version:1,operation:'issue.comment',issueNumber:1,targetId:9})),{message:'verification-failed'});
});
test('a run of another repository is refused',async()=>{
  const c = context(fakeHttp({'/repos/example/project/actions/runs/5':{id:5,run_attempt:1,status:'completed',repository:{id:99,full_name:'example/project'}}}),
    {request:{operationId:randomUUID(),repository:'example/project',operation:'run.rerun',runId:5}} as Partial<Context>);
  await assert.rejects(runHandler.preflight(c),{message:'target-refused'});
});
test('pr.ready without the repository opt-in refuses before any provider call',async()=>{
  const c = context(fakeHttp({}),{request:{operationId:randomUUID(),repository:'example/project',operation:'pr.ready',prNumber:1,sha:'a'.repeat(40)}} as Partial<Context>);
  await assert.rejects(readyHandler.preflight(c),{message:'policy-invalid'});
});
test('branch.push preflight refuses a missing default branch on GitHub',async t=>{
  const root = brokerRoot(t,'claude'), work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'github-broker-work-')));t.after(()=>fs.rmSync(work,{recursive:true,force:true}));
  execFileSync('git',['init','-q','-b','main',work]);
  const c = context((async()=>ABSENT) as never,{target:{default_branch:'main'},request:{operationId:randomUUID(),repository:'example/project',operation:'branch.push',branch:'feat/x',sha:'a'.repeat(40)},deps:{cwd:work,root}} as Partial<Context>);
  await assert.rejects(pushHandler.preflight(c),{message:'target-refused'});
});

test('a clean repository needs a git checkout',t=>{
  const root = brokerRoot(t,'claude'), plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'github-broker-plain-')));t.after(()=>fs.rmSync(plain,{recursive:true,force:true}));
  assert.throws(()=>cleanRepo(plain,root,'a'.repeat(40)),{message:'target-refused'});
});

test('transport refuses a GraphQL body of the wrong shape and accepts an empty list-free answer',async()=>{
  const http = transport(async()=>new Response(null,{status:204}));
  await assert.rejects(http('POST','/graphql','t',{query:'x'}),{message:'transport-failed'});
  assert.deepEqual(await http('PUT','/repos/example/project/pulls/1/merge','t',{}),{});
  const empty = transport(async()=>new Response(new ReadableStream({start(c){c.close();}}),{status:202}));
  assert.deepEqual(await empty('PUT','/repos/example/project/pulls/1/merge','t',{}),{});
});

test('receipts refuse a busy grant, a full directory and an unwritable file',t=>{
  const root = brokerRoot(t,'claude');
  const store = new ReceiptStore(root,'claude',1,'example/project',randomUUID());
  const release = store.acquire();t.after(()=>{try{release();}catch{/* released */}});
  const first = store.permit();
  assert.throws(()=>store.permit(),{message:'operation-busy'});
  first.revoke();first.revoke();
  const r = receipt({version:1,operation:'issue.create',status:'pending'});
  for (let i=0;i<4096;i++) fs.writeFileSync(path.join(store.directory,`filler-${i}`),'');
  assert.throws(()=>store.write(r),{message:'receipt-invalid'});
  for (let i=0;i<4096;i++) fs.unlinkSync(path.join(store.directory,`filler-${i}`));
  fs.mkdirSync(store.file);
  assert.throws(()=>store.write(r),{message:'receipt-invalid'});
  assert.deepEqual(fs.readdirSync(store.directory).filter(n=>n.endsWith('.tmp')),[]);
});

test('protected reads refuse a foreign-owned ancestor, a group-writable ancestor and a changed file',t=>{
  const root = brokerRoot(t,'claude');
  if (process.platform==='win32') return;
  const parent = path.dirname(root);
  fs.chmodSync(parent,0o777);
  assert.throws(()=>protectedDirectory(root),{message:'key-access-denied'});
  fs.chmodSync(parent,0o700);
  t.mock.method(fs,'lstatSync',((original:typeof fs.lstatSync)=>(p:fs.PathLike,o?:fs.StatSyncOptions)=>{const s=original(p,o as never) as fs.Stats;return p===parent?{...s,uid:s.uid+1,isDirectory:()=>true,isSymbolicLink:()=>false}:s;})(fs.lstatSync) as never);
  assert.throws(()=>protectedDirectory(root),{message:'key-access-denied'});
  t.mock.restoreAll();
  assert.throws(()=>readProtectedSync(root,'..',65536),{message:'key-access-denied'});
  const file = path.join(root,'policy.json');
  t.mock.method(fs,'fstatSync',(()=>({isFile:()=>false})) as never);
  assert.throws(()=>readProtectedSync(root,'policy.json',65536),{message:'key-access-denied'});
  assert.ok(fs.existsSync(file));
});
