import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { PUSH_WINDOW_MS } from './credential.mts';
import { ReceiptStore } from './receipt.mts';
import type { Receipt } from './receipt.mts';
import { TOKEN, brokerRoot, coverageEnv, fakeGithub, stubWindowsAcl } from './flow.fixture.mts';
import { run as claude } from './github-claude-credential.mts';
import { run as codex } from './github-codex-credential.mts';
stubWindowsAcl();
type T = {after:(fn:()=>void)=>void};
const input = 'capability[]=authtype\ncapability[]=state\nprotocol=https\nhost=github.com\npath=example/project.git\nwwwauth[]=Basic realm="GitHub"\n';
/** A pending push receipt, its lock held and, as the broker's push does, its one credential grant created; `env` carries the grant's nonce as the push's git child does. */
function pending(t:T, runtime:'claude'|'codex', receipt:Partial<Receipt>={}, lock=true, grant=lock) {
  const root=brokerRoot(t,runtime),id=randomUUID(),now=Date.now();
  const store=new ReceiptStore(root,runtime,runtime==='claude'?11:12,'example/project',id);
  store.write({version:2,kind:'push',digest:'0'.repeat(64),operation:'branch.push',status:'pending',fieldHashes:{},branch:'feat/x',sha:'a'.repeat(40),admittedAt:now,...receipt} as Receipt);
  if (lock) store.acquire();
  const nonce=grant ? store.permit().nonce : undefined;
  return {root,id,now,store,env:{HERMES_BROKER_PUSH_GRANT:nonce}};
}
for (const [runtime,run] of [['claude',claude],['codex',codex]] as const) test(`${runtime} helper answers get only for its locked, fresh, pending push`,async t=>{
  const p=pending(t,runtime),api=fakeGithub(runtime);
  const out=await run([p.id,'get'],input,{root:p.root,fetch:api.fetch,now:()=>p.now+1000,env:p.env});
  assert.equal(out,`username=x-access-token\npassword=${TOKEN}\n`);
  const exchange=api.calls.find(c=>c.url.endsWith('/access_tokens'));
  assert.deepEqual(exchange?.body,{repository_ids:[55],permissions:{contents:'write'}});
  assert.equal(api.calls.length<=10,true);
  for (const action of ['store','erase']) assert.equal(await run([p.id,action],`${input}username=x-access-token\npassword=${TOKEN}\n`,{root:p.root,fetch:api.fetch}),'');
});
test('helper answers the get of a branch.delete known right before its leased push, once',async t=>{
  const deletion={operation:'branch.delete' as const,kind:'branch' as const,status:'known' as const,prNumber:80};
  const p=pending(t,'claude',deletion),api=fakeGithub('claude'),deps={root:p.root,fetch:api.fetch,now:()=>p.now+1000,env:p.env};
  assert.equal(await claude([p.id,'get'],input,deps),`username=x-access-token\npassword=${TOKEN}\n`);
  await assert.rejects(claude([p.id,'get'],input,deps),{message:'auth-refused'},'a second get');
  // Pending (before its target is saved) or settled with a result: no push is in flight.
  for (const receipt of [{...deletion,status:'pending' as const},{...deletion,result:'deleted' as const},{...deletion,status:'verified' as const,result:'absent' as const}]) {
    const q=pending(t,'claude',receipt);
    await assert.rejects(claude([q.id,'get'],input,{root:q.root,fetch:api.fetch,now:()=>q.now,env:q.env}),{message:'auth-refused'},JSON.stringify(receipt));
  }
});
test('helper refuses a push in flight whose operation the policy no longer lists',async t=>{
  const api=fakeGithub('claude');
  for (const [receipt,listed] of [[{},'branch.delete'],[{operation:'branch.delete' as const,kind:'branch' as const,status:'known' as const,prNumber:80},'branch.push']] as const) {
    const p=pending(t,'claude',receipt), file=path.join(p.root,'policy.json'), policy=JSON.parse(fs.readFileSync(file,'utf8'));
    policy.runtimes.claude.operations=[listed];fs.writeFileSync(file,JSON.stringify(policy),{mode:0o600});
    await assert.rejects(claude([p.id,'get'],input,{root:p.root,fetch:api.fetch,now:()=>p.now,env:p.env}),{message:'auth-refused'},listed);
    assert.equal(fs.existsSync(`${p.store.file}.grant`),true,'a refused get never burns the grant');
  }
  assert.equal(api.calls.length,0);
});
test('helper answers one get per push: the first valid get consumes the grant',async t=>{
  const p=pending(t,'claude'),api=fakeGithub('claude'),deps={root:p.root,fetch:api.fetch,now:()=>p.now+1000,env:p.env},grant=`${p.store.file}.grant`;
  // A refused get never burns the grant.
  await assert.rejects(claude([p.id,'get'],input,{...deps,now:()=>p.now+PUSH_WINDOW_MS+1}),{message:'auth-refused'});
  await assert.rejects(claude([p.id,'get'],input.replace('github.com','example.com'),deps),{message:'target-refused'});
  assert.equal(fs.existsSync(grant),true);assert.equal(api.calls.length,0);
  assert.equal(await claude([p.id,'get'],input,deps),`username=x-access-token\npassword=${TOKEN}\n`);
  assert.equal(fs.existsSync(grant),false);const calls=api.calls.length;
  await assert.rejects(claude([p.id,'get'],input,deps),{message:'auth-refused'},'a second get within the window');
  assert.equal(api.calls.length,calls,'the second get reached no provider');
});
test('helper without a grant is refused without a provider call, and a grant needs the held lock',async t=>{
  const p=pending(t,'claude',{},true,false),api=fakeGithub('claude');
  await assert.rejects(claude([p.id,'get'],input,{root:p.root,fetch:api.fetch,now:()=>p.now}),{message:'auth-refused'});
  assert.equal(api.calls.length,0);
  const unlocked=pending(t,'claude',{},false,false);
  assert.throws(()=>unlocked.store.permit(),{message:'operation-busy'});assert.equal(fs.existsSync(`${unlocked.store.file}.grant`),false);
});
const sha256=(value:string)=>createHash('sha256').update(value).digest('hex');
test('a grant without the push nonce is refused without a provider call and stays',async t=>{
  const p=pending(t,'claude',{},true,false),api=fakeGithub('claude'),grant=`${p.store.file}.grant`;
  fs.writeFileSync(grant,'',{mode:0o600});
  for (const env of [{},{HERMES_BROKER_PUSH_GRANT:''}]) await assert.rejects(claude([p.id,'get'],input,{root:p.root,fetch:api.fetch,now:()=>p.now,env}),{message:'auth-refused'},JSON.stringify(env));
  assert.equal(api.calls.length,0);assert.equal(fs.existsSync(grant),true);
});
test('a grant re-created after the push\'s get never answers a second get',async t=>{
  const p=pending(t,'claude'),api=fakeGithub('claude'),deps={root:p.root,fetch:api.fetch,now:()=>p.now+1000,env:p.env},grant=`${p.store.file}.grant`;
  assert.equal(await claude([p.id,'get'],input,deps),`username=x-access-token\npassword=${TOKEN}\n`);
  const calls=api.calls.length;
  for (const content of ['',sha256(randomUUID())]) {
    fs.writeFileSync(grant,content,{mode:0o600});
    await assert.rejects(claude([p.id,'get'],input,deps),{message:'auth-refused'},JSON.stringify(content));
  }
  assert.equal(api.calls.length,calls,'a re-created grant reached the provider');
});
test('a wrong nonce is refused and does not burn the grant; the right one answers once',async t=>{
  const p=pending(t,'claude'),api=fakeGithub('claude'),deps={root:p.root,fetch:api.fetch,now:()=>p.now+1000},grant=`${p.store.file}.grant`;
  const nonce=p.env.HERMES_BROKER_PUSH_GRANT!;
  assert.equal(fs.readFileSync(grant,'utf8'),sha256(nonce),'the grant holds the nonce\'s hash, not the nonce');
  for (const wrong of ['0'.repeat(64),nonce.toUpperCase(),nonce.slice(1),`${nonce}0`,sha256(nonce)]) {
    await assert.rejects(claude([p.id,'get'],input,{...deps,env:{HERMES_BROKER_PUSH_GRANT:wrong}}),{message:'auth-refused'},wrong);
    assert.equal(fs.existsSync(grant),true,wrong);
  }
  assert.equal(api.calls.length,0);
  assert.equal(await claude([p.id,'get'],input,{...deps,env:p.env}),`username=x-access-token\npassword=${TOKEN}\n`);
  await assert.rejects(claude([p.id,'get'],input,{...deps,env:p.env}),{message:'auth-refused'},'the right nonce a second time');
});
test('helper refuses wrong argv, host, protocol, path and repository without a provider call',async t=>{
  const p=pending(t,'claude'),api=fakeGithub('claude'),deps={root:p.root,fetch:api.fetch,now:()=>p.now};
  for (const argv of [[],[p.id],['get'],[p.id,'get','extra'],['not-a-uuid','get'],[p.id,'--get']]) await assert.rejects(claude(argv,input,deps),{message:'invalid-request'},JSON.stringify(argv));
  for (const bad of [input.replace('https','http'),input.replace('github.com','example.com'),input.replace('project.git','project'),input.replace('path=example/project.git\n',''),input.replace('example/project','example/../x')]) await assert.rejects(claude([p.id,'get'],bad,deps),{message:'target-refused'});
  for (const bad of [`${input}username=someone\n`,`${input}protocol=https\n`,'garbage\n','x'.repeat(5000)]) await assert.rejects(claude([p.id,'get'],bad,deps),{message:'invalid-request'});
  await assert.rejects(claude([p.id,'get'],input.replace('example/project','other/project'),deps),{message:'policy-invalid'});
  assert.equal(api.calls.length,0);
});
test('helper refuses a missing, stale, future, unlocked, settled or foreign receipt',async t=>{
  const api=fakeGithub('claude');
  const cases:[string,(t:T)=>{root:string;id:string;now:number},number][]=[
    ['stale',t=>pending(t,'claude'),PUSH_WINDOW_MS+1],
    ['future',t=>pending(t,'claude'),-6000],
    ['unlocked',t=>pending(t,'claude',{},false),0],
    ['known',t=>pending(t,'claude',{status:'known'}),0],
    ['other operation',t=>pending(t,'claude',{operation:'pr.create',kind:'pull',branch:undefined,sha:undefined,admittedAt:undefined}),0],
    ['missing',t=>({...pending(t,'claude'),id:randomUUID()}),0],
  ];
  for (const [name,make,skew] of cases) {
    const p=make(t);
    await assert.rejects(claude([p.id,'get'],input,{root:p.root,fetch:api.fetch,now:()=>p.now+skew}),{message:'auth-refused'},name);
  }
  // The other runtime's helper never answers this runtime's push.
  const p=pending(t,'claude');
  await assert.rejects(codex([p.id,'get'],input,{root:p.root,fetch:fakeGithub('codex').fetch,now:()=>p.now}));
  assert.equal(api.calls.length,0);
});
test('helper entry point is silent with exit 1 on refusal and prints nothing for store',()=>{
  const entry=path.join(import.meta.dirname,'github-claude-credential.mts'),id=randomUUID();
  const call=(args:string[])=>spawnSync(process.execPath,[entry,...args],{input,encoding:'utf8',windowsHide:true,timeout:10000,env:{PATH:process.env.PATH,...coverageEnv()}});
  for (const args of [[],['get'],[id,'get','x'],['bad','get']]) {const r=call(args);assert.equal(r.status,1);assert.equal(r.stdout,'');}
  const stored=call([id,'store']);assert.equal(stored.status,0);assert.equal(stored.stdout,'');
  const oversized=spawnSync(process.execPath,[entry,id,'store'],{input:'x'.repeat(4097),encoding:'utf8',windowsHide:true,timeout:10000,env:{PATH:process.env.PATH,...coverageEnv()}});
  assert.equal(oversized.status,1);assert.equal(oversized.stdout,'');
});
