import assert from 'node:assert/strict';
import { test } from 'node:test';
import { association, baseChange, fixture, gqlPull, OTHER, PERMS, policy, pr, REPO, request, rollup, run, RUN_CREATED_AT, RUN_SINCE, SHA, timeline } from './ready.fixture.mts';
import { READY_CHECK_QUERY, READY_MUTATION, transport } from './transport.mts';

for (const runtime of ['codex','claude'] as const) {
  test(`${runtime} marks the exact draft ready, verifies independently and never repeats the mutation`, async t => {
    const f = fixture(t,runtime);
    assert.deepEqual(await f.send(),{ok:true,runtime,repository:REPO.full_name,operation:'pr.ready',operationId:request.operationId,
      prNumber:7,targetId:74,sha:SHA,status:'verified',attribution:'authenticated-installation',bot:`ready-${runtime==='codex'?1:2}[bot]`});
    assert.deepEqual(f.state.tokenRequest,{repository_ids:[42],permissions:PERMS});
    assert.equal(f.state.pulls,2);
    assert.equal(f.state.reads,2);
    assert.deepEqual(f.state.checkVariables,[{pullRequestId:'PR_demo',since:RUN_SINCE},{pullRequestId:'PR_demo',since:RUN_SINCE}]);
    assert.equal(f.state.writes,1);
    assert.equal((await f.verify()).ok,true);
    assert.equal(f.state.pulls,3);
    assert.equal((await f.send()).ok,true);
    assert.equal((await f.send({...request,sha:OTHER})).error,'operation-conflict');
    assert.equal(f.state.writes,1);
    assert.equal(f.receipts()[0].version,2);
    assert.equal(f.receipts()[0].runCreatedAt,RUN_CREATED_AT);
    assert.equal(f.receipts()[0].status,'verified');
  });
}

test('request does not accept caller-supplied workflow, GraphQL, branch or draft controls', async t => {
  const f = fixture(t);
  for (const input of [{...request, workflowId:12},{...request, query:'mutation {}'},{...request, draft:false},
    {...request, base:'main'},{...request, prNumber:0},{...request, sha:'short'}]) {
    assert.equal((await f.send(input)).error,'invalid-request');
  }
  assert.equal(f.state.auths,0);
});

test('operation needs both runtime and repository policy opt-in', async t => {
  const configured=policy();
  configured.runtimes.codex.operations=['pr.update'];
  const noRuntime=fixture(t,'codex',configured);
  assert.equal((await noRuntime.send()).error,'policy-invalid');
  assert.equal(noRuntime.state.auths,0);
  const noRepoPolicy=policy();
  Reflect.deleteProperty(noRepoPolicy.runtimes.codex.repositories[0],'ready');
  const noRepo=fixture(t,'codex',noRepoPolicy);
  assert.equal((await noRepo.send()).error,'policy-invalid');
  assert.equal(noRepo.state.auths,0);
  const duplicatePolicy=policy();
  duplicatePolicy.runtimes.codex.repositories.push({...duplicatePolicy.runtimes.codex.repositories[0]});
  const duplicateRepo=fixture(t,'codex',duplicatePolicy);
  assert.equal((await duplicateRepo.send()).error,'policy-invalid');
  assert.equal(duplicateRepo.state.auths,0);
});

for (const value of [{workflowId:0},{workflowId:'12'},{workflowId:12,workflowName:'build'},{}]) {
  test(`malformed Ready policy fails before authentication: ${JSON.stringify(value)}`, async t => {
    const configured=policy();
    Object.assign(configured.runtimes.codex.repositories[0],{ready:value});
    const f=fixture(t,'codex',configured);
    assert.equal((await f.send()).error,'policy-invalid');
    assert.equal(f.state.auths,0);
  });
}

test('a previously closed PR’s green run cannot authorize a new draft reusing the same branch and SHA', async t => {
  const f=fixture(t);
  f.state.initial={...pr,created_at:'2026-11-01T14:00:00Z'};
  f.state.runs=()=>({total_count:1,workflow_runs:[{...run,pull_requests:[],created_at:'2026-11-01T12:00:00Z'}]});
  const result=await f.send();
  assert.equal(result.error,'target-refused');
  assert.equal(result.reason,'workflow-unbound');
  assert.equal(f.state.writes,0);
  assert.equal(f.receipts().length,0);
});

test('reads every bounded page and chooses the newest matching workflow even if it is on the last page', async t => {
  const f=fixture(t);
  const history=Array.from({length:74},(_,i)=>({...run,id:1000+i,run_number:1+i,conclusion:'failure'}));
  history.push({...run,run_number:75});
  f.state.runs=page=>({total_count:75,workflow_runs:history.slice((page-1)*25,page*25)});
  assert.equal((await f.send()).ok,true);
  assert.equal(f.state.actions,3);
  assert.equal(f.state.writes,1);
});

test('refuses a last run page that still announces a next page', async t => {
  const f=fixture(t);
  f.state.runs=()=>Response.json({total_count:1,workflow_runs:[run]},{headers:{link:'<https://api.github.com/next>; rel="next"'}});
  const result=await f.send();
  assert.equal(result.error,'target-refused');
  assert.equal(result.reason,'workflow-incomplete');
  assert.equal(f.state.writes,0);
});

for (const [name, rows, count, reason] of [
  ['no runs',[],0,'workflow-incomplete'],
  ['unread runs',[run],2,'workflow-incomplete'],
  ['over the page bound',[run],76,'workflow-incomplete'],
  ['retired workflow',[{...run,workflow_id:11}],1,'workflow-incomplete'],
  ['stale SHA',[{...run,head_sha:OTHER}],1,'workflow-incomplete'],
  ['malformed newer run origin',[{...run,id:457,run_number:9,head_repository:null},run],2,'workflow-incomplete'],
  ['duplicate run number',[run,{...run,id:457}],2,'workflow-incomplete'],
  ['newer pending run',[{...run,id:457,run_number:9,status:'in_progress',conclusion:null},run],2,'workflow-not-green'],
  ['newer failed run',[run,{...run,id:457,run_number:9,conclusion:'failure'}],2,'workflow-not-green'],
  ['newer unassociated run',[{...run,id:457,run_number:9,pull_requests:[]},run],2,'workflow-unbound'],
  ['more than one associated PR',[{...run,pull_requests:[association,{...association,number:8}]}],1,'workflow-unbound'],
  ['other PR',[{...run,pull_requests:[{...association,number:8}]}],1,'workflow-unbound'],
  ['other repository',[{...run,head_repository:{...REPO,id:43}}],1,'workflow-unbound'],
  ['different base',[{...run,pull_requests:[{...association,base:{...association.base,ref:'release'}}]}],1,'workflow-unbound'],
  ['malformed association',[{...run,pull_requests:null}],1,'workflow-unbound'],
] as const) {
  test(`refuses workflow evidence with ${name}`, async t => {
    const f=fixture(t);
    f.state.runs=()=>({total_count:count,workflow_runs:rows});
    const result=await f.send();
    assert.equal(result.error,'target-refused');
    assert.equal(result.reason,reason);
    assert.equal(f.state.writes,0);
    assert.equal(f.receipts().length,0);
  });
}

function checkWithTimeline(timelineItems:unknown) {
  return {data:{node:{...gqlPull,timelineItems,commits:{nodes:[{commit:{oid:SHA,statusCheckRollup:rollup}}]}}}};
}

test('Ready sees a failing StatusContext alongside a green CheckRun using its exact token scope', async t => {
  const f=fixture(t);
  f.state.hasFailingStatus=true;
  const result=await f.send();
  assert.equal(result.error,'target-refused');
  assert.equal(result.reason,'checks-not-green');
  assert.deepEqual(f.state.tokenRequest,{repository_ids:[42],permissions:PERMS});
  assert.equal(f.state.writes,0);
  assert.equal(f.receipts().length,0);
});

test('the same head, PR and base after an away-and-back retarget cannot use the older run', async t => {
  const f=fixture(t);
  f.state.read=checkWithTimeline(timeline([
    baseChange('BRE_away',RUN_CREATED_AT),
    baseChange('ABCS_back','2026-11-01T12:00:01Z','AutomaticBaseChangeSucceededEvent'),
  ]));
  const result=await f.send();
  assert.equal(result.error,'target-refused');
  assert.equal(result.reason,'workflow-unbound');
  assert.equal(f.state.writes,0);
  assert.equal(f.receipts().length,0);
});

test('an original run newer than a retarget qualifies despite an older run in the same listing', async t => {
  const f=fixture(t);
  f.state.runs=()=>({total_count:2,workflow_runs:[run,{...run,id:457,run_number:9,created_at:'2026-11-01T12:00:02Z'}]});
  f.state.read=checkWithTimeline(timeline([baseChange('BRE_older','2026-11-01T12:00:01Z')]));
  assert.equal((await f.send()).ok,true);
  assert.deepEqual(f.state.checkVariables,[{pullRequestId:'PR_demo',since:'2026-11-01T12:00:01Z'},{pullRequestId:'PR_demo',since:'2026-11-01T12:00:01Z'}]);
  assert.equal(f.state.writes,1);
});

for (const [name, createdAt] of [
  ['missing original run timestamp',undefined],
  ['invalid original run date','2026-02-30T12:00:00Z'],
  ['non-UTC original run timestamp','2026-11-01T12:00:00+00:00'],
] as const) {
  test(`refuses ${name} even with a later run attempt timestamp`, async t => {
    const f=fixture(t);
    f.state.runs=()=>({total_count:1,workflow_runs:[{...run,created_at:createdAt,run_attempt:2,run_started_at:'2026-11-01T12:20:00Z'}]});
    const result=await f.send();
    assert.equal(result.error,'target-refused');
    assert.equal(result.reason,'workflow-incomplete');
    assert.equal(f.state.reads,0);
    assert.equal(f.state.writes,0);
    assert.equal(f.receipts().length,0);
  });
}

for (const [name, timelineItems] of [
  ['missing connection',undefined],
  ['missing page info',{nodes:[]}],
  ['missing nodes',{pageInfo:{hasNextPage:false}}],
  ['another page',{nodes:[],pageInfo:{hasNextPage:true}}],
  ['ambiguous page info',{nodes:[],pageInfo:{hasNextPage:'false'}}],
  ['null event',timeline([null])],
  ['unexpected event',timeline([baseChange('BRE_unknown',RUN_SINCE,'IssueComment')])],
  ['missing event ID',timeline([{__typename:'BaseRefChangedEvent',createdAt:RUN_SINCE}])],
  ['malformed event timestamp',timeline([baseChange('BRE_bad_time','2026-11-01T11:69:59Z')])],
  ['duplicate event ID',timeline([baseChange('BRE_repeat',RUN_SINCE),baseChange('BRE_repeat',RUN_SINCE)])],
  ['more than 25 events',timeline(Array.from({length:26},(_,i)=>baseChange(`BRE_${i}`,RUN_SINCE)))],
] as const) {
  test(`refuses incomplete or ambiguous retarget evidence with ${name}`, async t => {
    const f=fixture(t);
    f.state.read=checkWithTimeline(timelineItems);
    const result=await f.send();
    assert.equal(result.error,'target-refused');
    assert.equal(result.reason,'unexpected-answer');
    assert.equal(f.state.writes,0);
    assert.equal(f.receipts().length,0);
  });
}

test('a same-second retarget alone is stale', async t => {
  const f=fixture(t);
  f.state.read=checkWithTimeline(timeline([baseChange('BRE_equal',RUN_CREATED_AT)]));
  assert.equal((await f.send()).reason,'workflow-unbound');
  assert.equal(f.state.writes,0);
  assert.equal(f.receipts().length,0);
});

test('a retarget visible only after the pending receipt refuses the mutation and cannot replay', async t => {
  const f=fixture(t);
  f.state.beforeMutation=checkWithTimeline(timeline([baseChange('ABCS_raced','2026-11-01T12:00:01Z','AutomaticBaseChangeSucceededEvent')]));
  assert.equal((await f.send()).error,'outcome-unknown');
  assert.equal(f.receipts()[0].status,'pending');
  assert.deepEqual(f.state.checkVariables,[{pullRequestId:'PR_demo',since:RUN_SINCE},{pullRequestId:'PR_demo',since:RUN_SINCE}]);
  assert.equal((await f.send()).error,'outcome-unknown');
  assert.equal(f.state.writes,0);
});

test('preflight names a missing PR separately from an unavailable provider response', async t => {
  const f=fixture(t);
  f.state.initialStatus=404;
  assert.equal((await f.send()).reason,'pull-not-found');
  f.state.initialStatus=503;
  assert.equal((await f.send()).reason,'unexpected-answer');
  assert.equal(f.state.writes,0);
  assert.equal(f.state.actions,0);
});

for (const [name, item, reason] of [
  ['an already-ready PR',{...pr,draft:false},'pull-not-open-draft'],
  ['a closed PR',{...pr,state:'closed'},'pull-not-open-draft'],
  ['a foreign head',{...pr,head:{...pr.head,repo:{...REPO,id:66,full_name:'fork/ready'}}},'foreign-head'],
  ['a moved REST head',{...pr,head:{...pr.head,sha:OTHER}},'head-moved'],
] as const) {
  test(`refuses ${name} before checking workflows`, async t => {
    const f=fixture(t);
    f.state.initial=item;
    assert.equal((await f.send()).reason,reason);
    assert.equal(f.state.writes,0);
    assert.equal(f.state.actions,0);
  });
}

for (const [name, observed, expected] of [
  ['pending',{...rollup,state:'PENDING'},'checks-not-green'],
  ['failing',{...rollup,state:'FAILURE'},'checks-not-green'],
  ['empty',{...rollup,contexts:{totalCount:0}},'checks-not-green'],
  ['malformed',{...rollup,contexts:{totalCount:'27'}},'checks-not-green'],
  ['missing',null,'checks-not-green'],
] as const) {
  test(`refuses ${name} head check evidence`, async t => {
    const f=fixture(t);
    f.state.read={data:{node:{...gqlPull,commits:{nodes:[{commit:{oid:SHA,statusCheckRollup:observed}}]}}}};
    const result=await f.send();
    assert.equal(result.error,'target-refused');
    assert.equal(result.reason,expected);
    assert.equal(f.state.writes,0);
    assert.equal(f.receipts().length,0);
  });
}

test('a preflight move prevents Ready even when the returned check rollup is green', async t => {
  const f=fixture(t);
  f.state.read={data:{node:{...gqlPull,headRefOid:OTHER,commits:{nodes:[{commit:{oid:OTHER,statusCheckRollup:rollup}}]}}}};
  const result=await f.send();
  assert.equal(result.error,'target-refused');
  assert.equal(result.reason,'head-moved');
  assert.equal(f.state.writes,0);
});

test('a race after preflight and the pending receipt emits no mutation', async t => {
  const f=fixture(t);
  f.state.beforeMutation={data:{node:{...gqlPull,headRefOid:OTHER,commits:{nodes:[{commit:{oid:OTHER,statusCheckRollup:rollup}}]}}}};
  assert.equal((await f.send()).error,'outcome-unknown');
  assert.equal(f.receipts()[0].status,'pending');
  assert.equal(f.state.reads,2);
  assert.equal(f.state.writes,0);
});

test('any GraphQL read errors refuse a nominally green partial answer', async t => {
  const f=fixture(t);
  f.state.read={...f.state.read as object,errors:[{message:'synthetic error'}]};
  const result=await f.send();
  assert.equal(result.error,'target-refused');
  assert.equal(result.reason,'unexpected-answer');
  assert.equal(f.state.writes,0);
});

for (const [name, reply] of [
  ['lost response',()=>{throw new Error('socket closed');}],
  ['provider refusal',()=>({errors:[{message:'synthetic denied'}]})],
  ['partial response',()=>({data:{markPullRequestReadyForReview:{clientMutationId:request.operationId,pullRequest:{...gqlPull,isDraft:false}}},errors:[{}]})],
  ['wrong client mutation ID',()=>({data:{markPullRequestReadyForReview:{clientMutationId:'unrelated',pullRequest:{...gqlPull,isDraft:false}}}})],
  ['raced mutation response',()=>({data:{markPullRequestReadyForReview:{clientMutationId:request.operationId,pullRequest:{...gqlPull,isDraft:false,headRefOid:OTHER}}}})],
] as const) {
  test(`a ${name} leaves a pending receipt and cannot be replayed`, async t => {
    const f=fixture(t);
    f.state.reply=reply;
    assert.equal((await f.send()).error,'outcome-unknown');
    assert.equal(f.receipts()[0].status,'pending');
    assert.equal((await f.send()).error,'outcome-unknown');
    assert.equal((await f.verify()).error,'outcome-unknown');
    assert.equal(f.state.writes,1);
  });
}

test('a positive acknowledgment still requires a separate exact readback, including on retry', async t => {
  const f=fixture(t);
  f.state.after={...pr,draft:false,head:{...pr.head,sha:OTHER}};
  assert.equal((await f.send()).error,'outcome-unknown');
  assert.equal(f.receipts()[0].status,'known');
  assert.equal((await f.verify()).error,'outcome-unknown');
  assert.equal(f.state.writes,1);
});

test('known retry performs readback and recovers when the exact target can be verified', async t => {
  const f=fixture(t);
  // Unusable readback can be retried independently once the provider responds.
  f.state.after={};
  assert.equal((await f.send()).error,'verification-failed');
  assert.equal(f.receipts()[0].status,'known');
  f.state.after=undefined;
  assert.equal((await f.send()).ok,true);
  assert.equal(f.state.pulls,3);
  assert.equal(f.state.writes,1);
});

test('a known or verified receipt without the new timestamp still supports readback without another mutation', async t => {
  const f=fixture(t);
  f.state.after={};
  assert.equal((await f.send()).error,'verification-failed');
  assert.equal(f.receipts()[0].status,'known');
  f.editReceipt(receipt => {delete receipt.runCreatedAt;});
  f.state.after=undefined;
  assert.equal((await f.verify()).ok,true);
  assert.equal(f.receipts()[0].status,'known');
  assert.equal((await f.send()).ok,true);
  assert.equal(f.receipts()[0].status,'verified');
  assert.equal((await f.verify()).ok,true);
  assert.equal(f.state.reads,2);
  assert.equal(f.state.writes,1);
});

test('a legacy pending receipt stays non-replayable without the original run timestamp', async t => {
  const f=fixture(t);
  f.state.reply=()=>{throw new Error('synthetic lost acknowledgment');};
  assert.equal((await f.send()).error,'outcome-unknown');
  f.editReceipt(receipt => {delete receipt.runCreatedAt;});
  assert.equal((await f.send()).error,'outcome-unknown');
  assert.equal((await f.verify()).error,'outcome-unknown');
  assert.equal(f.state.reads,2);
  assert.equal(f.state.writes,1);
});

test('transport rejects arbitrary GraphQL and arbitrary object-list query destinations', async () => {
  let calls=0;
  const http=transport(async () => {calls++;return Response.json({});});
  for (const [method, endpoint, body] of [
    ['POST','/graphql',{query:'mutation { closePullRequest }',variables:{}}],
    ['POST','/graphql/',{query:READY_CHECK_QUERY,variables:{pullRequestId:'PR_demo'}}],
    ['POST','/graphql',{query:READY_CHECK_QUERY,variables:{pullRequestId:'invalid id',since:RUN_SINCE}}],
    ['POST','/graphql',{query:READY_CHECK_QUERY,variables:{pullRequestId:'PR_demo',until:RUN_SINCE}}],
    ['POST','/graphql',{query:READY_CHECK_QUERY,variables:{pullRequestId:'PR_demo'}}],
    ['POST','/graphql',{query:READY_CHECK_QUERY,variables:{pullRequestId:'PR_demo',since:'2026-02-30T12:00:00Z'}}],
    ['POST','/graphql',{query:READY_CHECK_QUERY,variables:{pullRequestId:'PR_demo',since:RUN_SINCE,extra:true}}],
    ['POST','/graphql',{query:READY_MUTATION,variables:{pullRequestId:'PR_demo',clientMutationId:request.operationId,extra:'field'}}],
    ['GET','/graphql',undefined],
    ['GET','/repos/demo/ready/actions/workflows/12/runs?status=success',undefined],
    ['GET','/repos/demo/ready/issues?state=open',undefined],
  ] as const) await assert.rejects(http(method,endpoint,'fake',body),/transport-failed/);
  assert.equal(calls,0);
});
