import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BOTS, TOKEN, brokerRoot, fakeGithub, stubWindowsAcl } from './flow.fixture.mts';
import { permissionsFor } from './operations.mts';
import { ReceiptStore } from './receipt.mts';
import { run as claude } from './github-claude.mts';
import { run as codex } from './github-codex.mts';
stubWindowsAcl();
type T = {after:(fn:()=>void)=>void};
const repository = 'example/project';
function setup(t:T, runtime:'claude'|'codex'='claude', edit?:(p:Record<string,any>)=>void, slug=repository) {
  const root=brokerRoot(t,runtime,edit),api=fakeGithub(runtime,undefined,slug),run=runtime==='claude'?claude:codex;
  const call=(request:Record<string,unknown>)=>run(JSON.stringify({operationId:randomUUID(),repository:slug,...request}),{root,fetch:api.fetch});
  return {root,api,run,call,deps:{root,fetch:api.fetch}};
}
const tokenScope = (api:ReturnType<typeof fakeGithub>) => api.calls.filter(c=>c.url.endsWith('/access_tokens')).map(c=>c.body.permissions);
test('PR validation returns a fixed receipt cause and does not replay the mutation', async t => {
  const s = setup(t), operationId = randomUUID();
  const request = JSON.stringify({operationId,repository,operation:'pr.create',head:'feat/x',base:'main',title:'Synthetic'});
  let attempts = 0;
  const fetch: typeof globalThis.fetch = (url, init) => {
    if (init?.method !== 'POST' || !String(url).endsWith('/pulls')) return s.api.fetch(url, init);
    attempts++;
    return Promise.resolve(Response.json({message:'private canary',errors:[{code:'invalid'}]}, {status:422}));
  };
  const deps = {root:s.root, fetch};
  const result = await s.run(request, deps);
  assert.deepEqual(result, {ok:false,error:'outcome-unknown',cause:'http-422-invalid',operationId,runtime:'claude',repository,operation:'pr.create'});
  assert.equal((await s.run(request, deps)).error, 'outcome-unknown');
  assert.equal((await s.run(JSON.stringify({operationId,repository,operation:'verify'}), deps)).error, 'outcome-unknown');
  assert.equal(attempts, 1);
});
for (const labels of [undefined, ['test']]) test(`private PR creation reads refs (${labels ? 'with' : 'without'} labels)`, async t => {
  const repository = 'example/hermes-project';
  const s = setup(t,'claude',p=>Object.assign(p.runtimes.claude.repositories[0],{slug:repository,private:true}),repository);
  s.api.control.privateRepo = true;
  const operationId = randomUUID();
  const fetch: typeof globalThis.fetch = (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/pulls') && tokenScope(s.api).at(-1)?.contents !== 'read') {
      return Promise.resolve(Response.json({errors:[{code:'custom',message:'not all refs are readable'}]}, {status:422}));
    }
    return s.api.fetch(url, init);
  };
  const deps = {root:s.root, fetch};
  const result = await s.run(JSON.stringify({operationId,repository,operation:'pr.create',head:'feat/x',base:'main',title:'Synthetic',labels}), deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  const labelScope = labels ? {issues:'write'} : {};
  assert.deepEqual(tokenScope(s.api), [{pull_requests:'write', contents:'read', ...labelScope}]);
  assert.equal((await s.run(JSON.stringify({operationId,repository,operation:'verify'}), deps)).ok, true);
  assert.deepEqual(tokenScope(s.api).at(-1), {pull_requests:'write', ...labelScope});
});
test('permission map requests exactly one scope set per operation',()=>{
  assert.deepEqual(permissionsFor('issue.comment',false),{issues:'write'});
  assert.deepEqual(permissionsFor('branch.push',false),{contents:'write'});
  assert.deepEqual(permissionsFor('pr.create',false),{pull_requests:'write'});
  assert.deepEqual(permissionsFor('pr.create',true),{pull_requests:'write',issues:'write'});
  for (const op of ['pr.update','pr.comment'] as const) assert.deepEqual(permissionsFor(op,true),{pull_requests:'write'});
  for (const op of ['run.rerun','run.cancel'] as const) assert.deepEqual(permissionsFor(op,false),{actions:'write'});
  assert.deepEqual(permissionsFor('branch.delete',false),{contents:'write'});
});
for (const runtime of ['claude','codex'] as const) test(`${runtime} identity returns the bot commit identity without key or network`,async t=>{
  const s=setup(t,runtime);fs.rmSync(path.join(s.root,'keys'),{recursive:true});
  const result=await s.call({operation:'identity'});const bot=BOTS[runtime==='claude'?0:1];
  assert.equal(result.ok,true);assert.equal(result.name,bot.login);assert.equal(result.email,`${bot.id}+${bot.login}@users.noreply.github.com`);
  assert.equal(s.api.calls.length,0);assert.deepEqual(fs.readdirSync(path.join(s.root,'receipts')),[]);
});
test('pr.create opens a bot-authored PR, labels it, verifies and never replays',async t=>{
  const s=setup(t),operationId=randomUUID(),request={operationId,repository,operation:'pr.create',head:'feat/x',base:'main',title:'Synthetic',body:'Body',draft:true,labels:['b','a']};
  const result=await s.run(JSON.stringify(request),s.deps);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.operation,'pr.create');assert.equal(result.prNumber,70);assert.equal(result.attribution,'bot-author');
  assert.deepEqual(tokenScope(s.api),[{pull_requests:'write',issues:'write'}]);
  assert.deepEqual(s.api.mutations().map(c=>[c.method,c.url]),[['POST','/repos/example/project/pulls'],['PATCH','/repos/example/project/issues/70']]);
  assert.deepEqual(s.api.mutations()[0].body,{title:'Synthetic',head:'feat/x',base:'main',body:'Body',draft:true});
  assert.equal((await s.run(JSON.stringify(request),s.deps)).ok,true);assert.equal(s.api.mutations().length,2);
  assert.equal((await s.run(JSON.stringify({operationId,repository,operation:'verify'}),s.deps)).ok,true);assert.equal(s.api.mutations().length,2);
  assert.equal((await s.run(JSON.stringify({...request,title:'Other'}),s.deps)).error,'operation-conflict');
  const disk=fs.readdirSync(path.join(s.root,'receipts')).map(n=>fs.readFileSync(path.join(s.root,'receipts',n),'utf8')).join('');
  for (const secret of [TOKEN,'Synthetic','Body']) assert.equal(disk.includes(secret),false);
});
test('pr.create without labels needs only pull_requests and refuses a foreign author or dropped labels',async t=>{
  const s=setup(t);
  assert.equal((await s.call({operation:'pr.create',head:'feat/x',base:'main',title:'T'})).ok,true);assert.deepEqual(tokenScope(s.api),[{pull_requests:'write'}]);
  s.api.control.wrongAuthor=true;const foreign=await s.call({operation:'pr.create',head:'feat/y',base:'main',title:'T'});
  assert.equal(foreign.error,'verification-failed');assert.equal(foreign.prNumber,71);
  s.api.control.wrongAuthor=false;s.api.control.dropLabels=true;assert.equal((await s.call({operation:'pr.create',head:'feat/z',base:'main',title:'T',labels:['a']})).error,'verification-failed');
});
test('pr.update and pr.comment act on an existing PR of the repository only',async t=>{
  const s=setup(t);await s.call({operation:'pr.create',head:'feat/x',base:'main',title:'T'});
  const updated=await s.call({operation:'pr.update',prNumber:70,title:'Changed',state:'closed'});
  assert.equal(updated.ok,true,JSON.stringify(updated));assert.equal(updated.attribution,'authenticated-installation');assert.equal(s.api.pulls.get(70).state,'closed');
  const comment=await s.call({operation:'pr.comment',prNumber:70,body:'Hello'});
  assert.equal(comment.ok,true);assert.equal(comment.targetId,8100);assert.equal(comment.attribution,'bot-author');
  const before=s.api.mutations().length;
  for (const request of [{operation:'pr.update',prNumber:99,title:'x'},{operation:'pr.comment',prNumber:99,body:'x'}]) {
    const r=await s.call(request);assert.equal(r.ok,false);
  }
  assert.equal(s.api.mutations().length,before);
  assert.ok(tokenScope(s.api).every(p=>JSON.stringify(p)==='{"pull_requests":"write"}'));
});
test('a labeled PR with an incomplete create response retains the pending receipt and never sends a second write', async t => {
  for (const omitted of ['number', 'id'] as const) await t.test(omitted, async t => {
    const s = setup(t), operationId = randomUUID();
    const request = { operationId, repository, operation: 'pr.create', head: 'feat/x', base: 'main', title: 'Synthetic', labels: ['test'] };
    const text = JSON.stringify(request);
    const receiptFile = new ReceiptStore(s.root, 'claude', 11, repository, operationId).file;
    let beforeResponse: Buffer | undefined;
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const response = await s.api.fetch(url, init);
      if (init?.method !== 'POST' || new URL(String(url)).pathname !== '/repos/example/project/pulls') return response;
      beforeResponse = fs.readFileSync(receiptFile);
      const created = await response.json() as { number?: number; id?: number };
      delete created[omitted];
      return Response.json(created, { status: response.status });
    };
    const deps = { root: s.root, fetch };

    const result = await s.run(text, deps);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'outcome-unknown');
    assert.deepEqual([...s.api.pulls.keys()], [70]);
    assert.deepEqual(s.api.pulls.get(70).labels, []);
    assert.ok(beforeResponse);
    const pending = JSON.parse(beforeResponse.toString('utf8'));
    assert.equal(pending.status, 'pending');
    assert.equal(pending.operation, 'pr.create');
    assert.equal(pending.prNumber, undefined);
    assert.equal(pending.targetId, undefined);
    assert.deepEqual(fs.readFileSync(receiptFile), beforeResponse);

    assert.equal((await s.run(text, deps)).error, 'outcome-unknown');
    assert.equal((await s.run(JSON.stringify({ operationId, repository, operation: 'verify' }), deps)).error, 'outcome-unknown');
    assert.deepEqual(fs.readFileSync(receiptFile), beforeResponse);
    assert.deepEqual(s.api.mutations().map(({ method, url }) => [method, url]), [['POST', '/repos/example/project/pulls']]);
  });
});

test('a PR comment with mismatched readback keeps its known IDs and verifies without writing it again', async t => {
  for (const mismatch of [
    { name: 'stale body', fields: { body: 'Stale synthetic comment' } },
    { name: 'wrong associated PR', fields: { issue_url: 'https://api.github.com/repos/example/project/issues/71' } },
  ]) await t.test(mismatch.name, async t => {
    const s = setup(t), operationId = randomUUID();
    assert.equal((await s.call({ operation: 'pr.create', head: 'feat/x', base: 'main', title: 'Synthetic' })).ok, true);
    const text = JSON.stringify({ operationId, repository, operation: 'pr.comment', prNumber: 70, body: 'Synthetic comment' });
    const receiptFile = new ReceiptStore(s.root, 'claude', 11, repository, operationId).file;
    let stale = true;
    let altered = 0;
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const response = await s.api.fetch(url, init);
      if (!stale || (init?.method ?? 'GET') !== 'GET'
        || new URL(String(url)).pathname !== '/repos/example/project/issues/comments/8100') return response;
      altered += 1;
      const comment = await response.json() as Record<string, unknown>;
      return Response.json({ ...comment, ...mismatch.fields }, { status: response.status });
    };
    const deps = { root: s.root, fetch };

    const failed = await s.run(text, deps);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'verification-failed');
    assert.equal(failed.prNumber, 70);
    assert.equal(failed.targetId, 8100);
    const known = fs.readFileSync(receiptFile);
    const receipt = JSON.parse(known.toString('utf8'));
    assert.equal(receipt.status, 'known');
    assert.equal(receipt.operation, 'pr.comment');
    assert.equal(receipt.prNumber, 70);
    assert.equal(receipt.targetId, 8100);
    assert.equal(altered, 1);
    assert.equal(s.api.comments.get(8100).body, 'Synthetic comment');
    assert.equal((await s.run(text, deps)).error, 'verification-failed');
    assert.equal(altered, 2);

    stale = false;
    const checked = await s.run(JSON.stringify({ operationId, repository, operation: 'verify' }), deps);
    assert.equal(checked.ok, true);
    assert.equal(checked.status, 'verified');
    assert.equal(checked.prNumber, 70);
    assert.equal(checked.targetId, 8100);
    assert.deepEqual(fs.readFileSync(receiptFile), known);
    assert.deepEqual(s.api.mutations().map(({ method, url }) => [method, url]), [
      ['POST', '/repos/example/project/pulls'],
      ['POST', '/repos/example/project/issues/70/comments'],
    ]);
  });
});

test('run.rerun and run.cancel use actions scope, check state first and verify the effect',async t=>{
  const s=setup(t);
  const rerun=await s.call({operation:'run.rerun',runId:9001,failedOnly:true});
  assert.equal(rerun.ok,true,JSON.stringify(rerun));assert.equal(rerun.attribution,'bot-actor');assert.equal(rerun.attempt,1);
  assert.equal(s.api.mutations()[0].url,'/repos/example/project/actions/runs/9001/rerun-failed-jobs');
  assert.deepEqual(tokenScope(s.api),[{actions:'write'}]);
  s.api.control.runStatus='in_progress';
  assert.equal((await s.call({operation:'run.rerun',runId:9001})).error,'target-refused');
  const cancel=await s.call({operation:'run.cancel',runId:9001});assert.equal(cancel.ok,true,JSON.stringify(cancel));
  s.api.control.conclusion='success';assert.equal((await s.call({operation:'run.cancel',runId:9001})).error,'verification-failed');
  s.api.control.runStatus='completed';assert.equal((await s.call({operation:'run.cancel',runId:9001})).error,'target-refused');
  s.api.control.attemptAfter=3;s.api.control.actorId=999;assert.equal((await s.call({operation:'run.rerun',runId:9001})).error,'verification-failed');
});
test('run.rerun settles a lagging attempt readback as outcome-unknown and a later verify confirms it',async t=>{
  const s=setup(t),operationId=randomUUID(),bot=BOTS[0];
  // GitHub still shows the pre-rerun attempt right after the POST; the actor is not yet the bot either.
  s.api.control.attemptAfter=1;s.api.control.actorId=999;
  const lagging=await s.run(JSON.stringify({operationId,repository,operation:'run.rerun',runId:9001}),s.deps);
  assert.equal(lagging.error,'outcome-unknown',JSON.stringify(lagging));assert.equal(lagging.runId,9001);assert.equal(lagging.attempt,1);
  assert.equal(s.api.mutations().length,1);
  Object.assign(s.api.run,{run_attempt:2,triggering_actor:{id:bot.id,login:bot.login,type:'Bot'}});
  const settled=await s.run(JSON.stringify({operationId,repository,operation:'verify'}),s.deps);
  assert.equal(settled.ok,true,JSON.stringify(settled));assert.equal(settled.status,'verified');assert.equal(settled.attribution,'bot-actor');
  assert.equal(s.api.mutations().length,1);
});
test('a token carrying an extra permission is refused before any mutation',async t=>{
  const s=setup(t);s.api.control.extraScope=true;
  for (const request of [{operation:'pr.create',head:'feat/x',base:'main',title:'T'},{operation:'run.rerun',runId:9001}]) assert.equal((await s.call(request)).error,'auth-refused');
  assert.equal(s.api.mutations().length,0);
});
test('policy v1 keeps issue operations and refuses the new operations; v2 checks allowed author bots',async t=>{
  const v1=setup(t,'claude',p=>{p.version=1;for (const r of Object.values(p.runtimes) as any[]) r.operations=['issue.create'];});
  for (const operation of ['identity','pr.create']) assert.equal((await v1.call({operation,head:'feat/x',base:'main',title:'T'})).ok,false);
  for (const bad of [[999],[33,33],[],'33']) {
    const s=setup(t,'claude',p=>{p.runtimes.claude.allowedAuthorBotIds=bad;});
    assert.equal((await s.call({operation:'identity'})).error,'policy-invalid',JSON.stringify(bad));
  }
  const listed=setup(t,'claude',p=>{p.runtimes.claude.operations=['issue.create'];});
  assert.equal((await listed.call({operation:'pr.comment',prNumber:1,body:'x'})).error,'policy-invalid');
  assert.equal(v1.api.calls.length+listed.api.calls.length,0);
});
test('contract refuses unknown fields and malformed targets of the new operations',async t=>{
  const s=setup(t);
  for (const request of [
    {operation:'branch.push',branch:'feat/x'},{operation:'branch.push',branch:'feat/x',sha:'A'.repeat(40)},{operation:'branch.push',branch:'-x',sha:'a'.repeat(40)},
    {operation:'branch.push',branch:'a..b',sha:'a'.repeat(40)},{operation:'branch.push',branch:'x',sha:'a'.repeat(40),force:true},
    {operation:'pr.create',head:'feat/x',base:'main'},{operation:'pr.create',head:'owner:feat',base:'main',title:'T'},{operation:'pr.create',head:'feat/x',base:'main',title:'T',draft:'yes'},
    {operation:'pr.update',prNumber:1},{operation:'pr.update',prNumber:1,state:'merged'},{operation:'pr.update',prNumber:1,stateReason:'completed'},
    {operation:'pr.comment',prNumber:0,body:'x'},{operation:'run.rerun'},{operation:'run.cancel',runId:1,failedOnly:true},{operation:'pr.merge',prNumber:1},
    {operation:'branch.delete',branch:'feat/x',sha:'a'.repeat(40)},{operation:'branch.delete',branch:'-x',sha:'a'.repeat(40),prNumber:1},{operation:'branch.delete',branch:'feat/x',sha:'A'.repeat(40),prNumber:1},{operation:'branch.delete',branch:'feat/x',sha:'a'.repeat(40),prNumber:0},{operation:'branch.delete',branch:'feat/x',sha:'a'.repeat(40),prNumber:1,force:true},
  ]) assert.equal((await s.call(request)).error,'invalid-request',JSON.stringify(request));
  assert.equal(s.api.calls.length,0);
});
