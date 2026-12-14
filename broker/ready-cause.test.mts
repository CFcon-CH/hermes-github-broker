import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fixture, gqlPull, OTHER, request, rollup, RUN_CREATED_AT, SHA, timeline } from './ready.fixture.mts';
import { BrokerError } from './contract.mts';
import { permissionsFor } from './operations.mts';
import { readyHandler } from './ready.mts';
import { ReceiptStore } from './receipt.mts';

// Provider text that must never reach a failure: GraphQL messages, bodies and exception text.
const CANARY = 'private-canary https://example.invalid/path ghs_synthetic';
const clean = (result:Record<string,unknown>) => {
  const text = JSON.stringify(result);
  for (const secret of ['private-canary','https://','ghs_']) assert.equal(text.includes(secret),false,text);
};

/** One failed Ready mutation: outcome-unknown with the cause, pending receipt, no replay, no cause on retry or verify. */
async function failsWith(t:TestContext, reply:(clientMutationId:unknown)=>unknown, cause:string, writes=1) {
  const f = fixture(t);
  f.state.reply = reply;
  const result = await f.send();
  assert.equal(result.ok,false);
  assert.equal(result.error,'outcome-unknown');
  assert.equal(result.cause,cause,JSON.stringify(result));
  assert.equal('reason' in result,false);
  assert.equal(result.prNumber,7);
  clean(result);
  assert.equal(f.receipts()[0].status,'pending');
  for (const again of [await f.send(),await f.verify()]) {
    assert.equal(again.error,'outcome-unknown');
    assert.equal('cause' in again,false,JSON.stringify(again));
  }
  assert.equal(f.state.writes,writes);
}

test('pr.ready requests contents:write with its exact permission set', () => {
  assert.deepEqual(permissionsFor('pr.ready',false),{pull_requests:'write',contents:'write',actions:'read',checks:'read',statuses:'read'});
});

test('a verified Ready carries no cause', async t => {
  const result = await fixture(t).send();
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal('cause' in result,false);
});

for (const [type, cause] of [
  ['FORBIDDEN','graphql-forbidden'],['NOT_FOUND','graphql-not-found'],['UNPROCESSABLE','graphql-unprocessable'],
  ['RATE_LIMITED','graphql-other'],['toString','graphql-other'],[7,'graphql-other'],[undefined,'graphql-other'],
] as const) test(`a GraphQL error of type ${String(type)} names ${cause} and never its message`, async t => {
  await failsWith(t,() => ({data:null,errors:[{type,message:CANARY,path:[CANARY],extensions:{detail:CANARY}}]}),cause);
});

test('GraphQL errors that are not a list of objects name graphql-other', async t => {
  for (const errors of [CANARY,[],[CANARY],{type:'FORBIDDEN'}]) await failsWith(t,() => ({errors}),'graphql-other');
});

test('an acknowledgment that does not confirm this Ready names ready-unconfirmed', async t => {
  const ready = {...gqlPull,isDraft:false};
  for (const reply of [
    () => ({data:{markPullRequestReadyForReview:{clientMutationId:CANARY,pullRequest:ready}}}),
    (id:unknown) => ({data:{markPullRequestReadyForReview:{clientMutationId:id,pullRequest:{...ready,headRefOid:OTHER}}}}),
    () => ({data:null}),
  ]) await failsWith(t,reply,'ready-unconfirmed');
});

test('an HTTP refusal or a lost answer of the mutation names its transport class', async t => {
  await failsWith(t,() => new Response(CANARY,{status:403}),'http-403');
  await failsWith(t,() => new Response(CANARY,{status:502}),'http-5xx');
  await failsWith(t,() => { throw new Error(CANARY); },'network');
});

test('a recheck refusal before the mutation names its refusal reason', async t => {
  const f = fixture(t);
  f.state.beforeMutation = {data:{node:{...gqlPull,headRefOid:OTHER,commits:{nodes:[{commit:{oid:OTHER,statusCheckRollup:rollup}}]}}}};
  const result = await f.send();
  assert.deepEqual([result.error,result.cause,'reason' in result],['outcome-unknown','head-moved',false]);
  assert.equal(f.state.writes,0);
});

test('a recheck HTTP refusal or GraphQL error before the mutation names its class and never its text', async t => {
  for (const [answer, cause] of [
    [new Response(CANARY,{status:403}),'http-403'],
    [new Response(CANARY,{status:503}),'http-5xx'],
    [{data:null,errors:[{type:'FORBIDDEN',message:CANARY}]},'graphql-forbidden'],
    [{errors:CANARY},'graphql-other'],
  ] as const) {
    const f = fixture(t);
    f.state.beforeMutation = answer;
    const result = await f.send();
    assert.deepEqual([result.error,result.cause,'reason' in result],['outcome-unknown',cause,false],JSON.stringify(result));
    clean(result);
    assert.equal(f.state.writes,0);
    const again = await f.send();
    assert.deepEqual([again.error,'cause' in again],['outcome-unknown',false]);
    assert.equal(f.state.writes,0);
  }
});

test('a receipt write that fails after the mutation names receipt-write and never its exception', async t => {
  const f = fixture(t), write = ReceiptStore.prototype.write;
  let count = 0;
  t.mock.method(ReceiptStore.prototype,'write',function(this:ReceiptStore, receipt:Parameters<typeof write>[0]) {
    if (++count === 2) throw new Error(CANARY);
    return write.call(this,receipt);
  });
  const result = await f.send();
  assert.deepEqual([result.error,result.cause],['outcome-unknown','receipt-write']);
  clean(result);
  assert.equal(f.state.writes,1);
  assert.equal(f.receipts()[0].status,'pending');
  const again = await f.send();
  assert.equal(again.error,'outcome-unknown');
  assert.equal('cause' in again,false);
  assert.equal(f.state.writes,1);
});

test('an exception that is not a broker error after a confirmed Ready reports receipt-invalid without its text', async t => {
  const f = fixture(t), write = ReceiptStore.prototype.write;
  let count = 0;
  t.mock.method(ReceiptStore.prototype,'write',function(this:ReceiptStore, receipt:Parameters<typeof write>[0]) {
    if (++count === 3) throw new Error(CANARY);
    return write.call(this,receipt);
  });
  const result = await f.send();
  assert.deepEqual([result.ok,result.error,'reason' in result,'cause' in result],[false,'receipt-invalid',false,false],JSON.stringify(result));
  clean(result);
  assert.equal(count,3);
  assert.equal(f.state.writes,1);
});

// A direct handler call reaches a recheck failure that is not a broker error: it keeps the bare refusal.
test('a recheck exception that is not a broker error refuses without a detail', async () => {
  const http = async () => { throw new Error(CANARY); };
  const c = {http,token:'t',target:{node_id:'R_demo'},request,repo:{slug:'demo/ready',id:42}} as any;
  const receipt = {operation:'pr.ready',status:'pending',prNumber:7,targetId:74,nodeId:'PR_demo',sha:SHA,branch:gqlPull.headRefName,base:'main',runCreatedAt:RUN_CREATED_AT} as any;
  await assert.rejects(readyHandler.mutate(c,receipt,() => {}),(error:unknown) =>
    error instanceof BrokerError && error.code === 'target-refused' && error.reason === 'unexpected-answer' && error.detail === undefined);
});

// A direct handler call reaches the target-node guard that authentication keeps the CLI path from.
test('the Ready mutation does not confirm a target without a valid node ID', async () => {
  const node = 'R invalid', pull = {...gqlPull,repository:{id:node},headRepository:{id:node}};
  const check = {data:{node:{...pull,timelineItems:timeline(),commits:{nodes:[{commit:{oid:SHA,statusCheckRollup:rollup}}]}}}};
  const http = async (_method:string, _endpoint:string, _token:string, body?:Record<string,unknown>) =>
    String(body?.query).startsWith('query ') ? check
      : {data:{markPullRequestReadyForReview:{clientMutationId:request.operationId,pullRequest:{...pull,isDraft:false}}}};
  const c = {http,token:'t',target:{node_id:node},request,repo:{slug:'demo/ready',id:42}} as any;
  const receipt = {operation:'pr.ready',status:'pending',prNumber:7,targetId:74,nodeId:'PR_demo',sha:SHA,branch:gqlPull.headRefName,base:'main',runCreatedAt:RUN_CREATED_AT} as any;
  await assert.rejects(readyHandler.mutate(c,receipt,() => {}),(error:unknown) =>
    error instanceof BrokerError && error.code === 'outcome-unknown' && error.detail === 'ready-unconfirmed');
});
