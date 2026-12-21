import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { execute } from './broker.mts';
import { credential } from './credential.mts';
import { BOTS, TOKEN, brokerRoot, email, fakeGithub, stubWindowsAcl } from './flow.fixture.mts';
import { isolateProcess, repos } from './git-push.fixture.mts';
import { READ_PERMISSIONS } from './read-token.mts';
import { permissionsFor } from './operations.mts';
import type { Dependencies } from './operations.mts';
import type { Operation } from './contract.mts';

stubWindowsAcl();
isolateProcess();
const repository = 'example/hermes-project', branch = 'feat/private', sha = 'a'.repeat(64);
const contents = {contents:'write'}, pulls = {pull_requests:'write'}, issues = {issues:'write'}, actions = {actions:'write'};
const merge = {...contents,pull_requests:'read'}, create = {...pulls,contents:'read',...issues};
const privateFlow = (t:TestContext, refs?: (branch:string)=>string|undefined) => {
  const api = fakeGithub('codex',refs,repository);
  api.control.privateRepo = true;
  const root = brokerRoot(t,'codex',p=>{
    const runtime = p.runtimes.codex;
    runtime.operations.push('issue.comment','issue.update','token.read');
    Object.assign(runtime.repositories[0],{slug:repository,private:true,merge:{method:'squash'}});
  });
  const send = (request:Record<string,unknown>, deps:Partial<Dependencies>={}) =>
    execute('codex',JSON.stringify({repository,...request}),{root,fetch:api.fetch,...deps});
  const minted = () => api.calls.filter(c=>c.url.endsWith('/access_tokens')).map(c=>c.body.permissions);
  return {api,root,send,minted};
};
type Flow = ReturnType<typeof privateFlow>;
async function writeAndVerify(f:Flow, operation:Operation, fields:Record<string,unknown>, wanted:object[], deps?:Partial<Dependencies>) {
  const operationId = randomUUID(), start = f.minted().length;
  const response = await f.send({operation,operationId,...fields},deps);
  assert.equal(response.status,'verified',`${operation} write: ${JSON.stringify(response)}`);
  const writes = f.api.mutations().length;
  const observed = await f.send({operation:'verify',operationId});
  assert.equal(observed.status,'verified',`${operation} verify: ${JSON.stringify(observed)}`);
  assert.equal(f.api.mutations().length,writes);
  assert.deepEqual(f.minted().slice(start),wanted);
  return response;
}
const seedPull = (f:Flow, state:'closed'|'open') => f.api.pulls.set(80,{
  id:8000,number:80,state,merged:false,draft:false,mergeable:true,
  base:{ref:'main',repo:{full_name:repository}},head:{ref:branch,sha,repo:{full_name:repository}},
  user:{...BOTS[1],type:'Bot'},
});

test('private pr.merge admits and reads back with pull request access, including explicit verify',async t=>{
  const f = privateFlow(t);
  seedPull(f,'open');
  f.api.control.mergeSha = 'b'.repeat(64);
  await writeAndVerify(f,'pr.merge',{prNumber:80,sha},[merge,merge]);
});

test('private pr.merge reaches the closed-target refusal without sending a merge',async t=>{
  const f = privateFlow(t);
  seedPull(f,'closed');
  const response = await f.send({operation:'pr.merge',operationId:randomUUID(),prNumber:80,sha});
  assert.equal(response.error,'target-refused');
  assert.deepEqual(f.api.mutations(),[]);
});

function useCredential(f:Flow, onPush:()=>void):NonNullable<Dependencies['push']> {
  return {url:`https://push.invalid/${repository}.git`,git:async (_dir,args,env)=>{
    const config = args.find(arg=>arg.startsWith('credential.helper=!'));
    assert(config);
    const operationId = config.split(' ').at(-1)!;
    const credentialReply = await credential('codex',[operationId,'get'],`protocol=https\nhost=github.com\npath=${repository}.git\n`,{root:f.root,fetch:f.api.fetch,env});
    assert.equal(credentialReply,`username=x-access-token\npassword=${TOKEN}-${f.minted().length-1}\n`);
    assert.deepEqual(f.minted().at(-1),contents);
    onPush();
    return {ok:true,out:''};
  }};
}

test('private branch.delete checks both pull lists, keeps the helper contents-only and verifies the ref',async t=>{
  let current:string|undefined = sha;
  const f = privateFlow(t,b=>b===branch?current:undefined);
  seedPull(f,'closed');
  await writeAndVerify(f,'branch.delete',{branch,sha,prNumber:80},[merge,contents,contents],{push:useCredential(f,()=>{current=undefined;})});
  assert.deepEqual(f.api.calls.filter(c=>c.url.endsWith('/pulls')).map(c=>new URLSearchParams(c.query).get('state')),['all','open']);
});

test('private branch.push uses only contents for admission, helper and verify',async t=>{
  const git = repos(t,'sha256'), head = git.commit('feature.txt',email(1));
  let current:string|undefined;
  const f = privateFlow(t,b=>b==='main'?git.main:current);
  await writeAndVerify(f,'branch.push',{branch,sha:head},[contents,contents,contents],{cwd:git.work,push:useCredential(f,()=>{current=head;})});
});

test('private issue writes and verify work with only issues access',async t=>{
  const f = privateFlow(t);
  const {issueNumber} = await writeAndVerify(f,'issue.create',{title:'Private issue',body:'fixture'},[issues,issues]);
  await writeAndVerify(f,'issue.comment',{issueNumber,body:'note'},[issues,issues]);
  await writeAndVerify(f,'issue.update',{issueNumber,title:'Renamed'},[issues,issues]);
});

test('private PR creation, labels, comments, updates and verify use exactly their existing scopes',async t=>{
  const f = privateFlow(t);
  const fields = {title:'Private PR',head:branch,base:'main',draft:true};
  await writeAndVerify(f,'pr.create',fields,[{...pulls,contents:'read'},pulls]);
  const {prNumber} = await writeAndVerify(f,'pr.create',{...fields,labels:['test']},[create,{...pulls,...issues}]);
  await writeAndVerify(f,'pr.comment',{prNumber,body:'note'},[pulls,pulls]);
  await writeAndVerify(f,'pr.update',{prNumber,state:'closed'},[pulls,pulls]);
});

for (const [operation,fields] of [
  ['run.rerun',{}],['run.rerun',{failedOnly:true}],['run.cancel',{}],
] as const) test(`private ${operation} ${'failedOnly' in fields?'failed jobs':'default'} verifies with only actions access`,async t=>{
  const f = privateFlow(t);
  if (operation==='run.cancel') f.api.control.runStatus = 'in_progress';
  await writeAndVerify(f,operation,{runId:9001,...fields},[actions,actions]);
});

test('private identity calls no API; token.read is accepted for reads and refused for writes',async t=>{
  const f = privateFlow(t);
  assert.equal((await f.send({operation:'identity',operationId:randomUUID()})).ok,true);
  assert.deepEqual(f.api.calls,[]);
  const result = await execute('codex',JSON.stringify({operation:'token.read',operationId:randomUUID()}),{root:f.root,fetch:f.api.fetch});
  assert.equal(result.ok,true);
  assert.deepEqual(f.minted(),[READ_PERMISSIONS]);
  seedPull(f,'closed');
  const endpoint = `https://api.github.com/repos/${repository}/pulls/80`, headers = {Authorization:`Bearer ${result.token}`};
  assert.equal((await f.api.fetch(endpoint,{headers})).status,200);
  assert.equal((await f.api.fetch(endpoint,{headers,method:'PATCH',body:'{"title":"denied"}'})).status,403);
  assert.deepEqual(f.api.mutations(),[]);
});

test('public installation permission payloads remain byte-identical for writes and verify',()=>{
  const baseline:Record<Exclude<Operation,'tag.create'>,object> = {
    'issue.create':issues,'issue.comment':issues,'issue.update':issues,'branch.push':contents,
    'pr.create':pulls,'pr.update':pulls,'pr.comment':pulls,'pr.merge':contents,'branch.delete':contents,
    'run.cancel':actions,'run.rerun':actions,
    'pr.ready':{...pulls,...contents,actions:'read',checks:'read',statuses:'read'},
  };
  for (const [operation,value] of Object.entries(baseline)) {
    for (const verify of [false,true]) {
      assert.equal(JSON.stringify(permissionsFor(operation as Operation,false,false,verify)),JSON.stringify(value),operation);
    }
  }
  for (const verify of [false,true]) {
    assert.equal(JSON.stringify(permissionsFor('pr.create',true,false,verify)),JSON.stringify({...pulls,...issues}));
  }
});
