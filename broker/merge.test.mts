import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BOTS, MERGED, brokerRoot, fakeGithub, stubWindowsAcl } from './flow.fixture.mts';
import { mergeHandler } from './merge.mts';
import { ReceiptStore } from './receipt.mts';
import { run as claude } from './github-claude.mts';
import { run as codex } from './github-codex.mts';
import { run as qwen } from './github-qwen.mts';
import { validatePolicy } from './config.mts';
stubWindowsAcl();
type T = {after:(fn:()=>void)=>void};
const repository = 'example/project', HEAD = 'a'.repeat(40);
const actor = (i:number) => ({...BOTS[i],type:'Bot'});
const snapshot = (sha:string) => ({checks:{total_count:2,check_runs:[
  {id:1,head_sha:sha,name:'SonarCloud Code Analysis',app:{id:12526},check_suite:{id:11},status:'completed',conclusion:'success'},
  {id:2,head_sha:sha,name:'CI',app:{id:15368},check_suite:{id:12},status:'completed',conclusion:'success'},
] as unknown[]}, files:[{filename:'src/widget.mts',status:'added'}] as unknown[],
reviews:[{user:actor(1),state:'APPROVED',commit_id:sha}] as unknown[]});
const baseSHA = (sha:string) => 'c'.repeat(sha.length);
const withMerge = (method:string) => (p:Record<string,any>) => { for (const r of Object.values(p.runtimes) as any[]) r.repositories[0].merge = {method}; };
const PRIVATE = 'example/hermes-project';
const asPrivate = (edit:(p:Record<string,any>)=>void) => (p:Record<string,any>) => { edit(p); Object.assign(p.runtimes.claude.repositories[0],{slug:PRIVATE,private:true}); };
function setup(t:T, edit:(p:Record<string,any>)=>void=withMerge('rebase'), pr:Record<string,unknown>={}, hidden=false) {
  const slug=hidden?PRIVATE:repository, root=brokerRoot(t,'claude',hidden?asPrivate(edit):edit), api=fakeGithub('claude',undefined,slug);
  api.control.privateRepo=hidden;
  api.pulls.set(80,{id:8000,number:80,state:'open',merged:false,draft:false,mergeable:true,merge_commit_sha:null,merged_by:null,
    changed_files:1,user:actor(0),base:{ref:'main',sha:baseSHA(HEAD),repo:{full_name:slug}},head:{ref:'feat/m',sha:HEAD,repo:{full_name:slug}},...pr});
  const sha=api.pulls.get(80).head?.sha ?? HEAD, evidence=snapshot(sha);
  const base=baseSHA(sha);
  const compare:Record<string,unknown>={base_commit:{sha:base},merge_base_commit:{sha:base},total_commits:1,commits:[{sha}]};
  const details:Record<string,unknown>={sha,parents:[{sha:base}],files:[{filename:'src/widget.mts',status:'added'}]};
  const commits = new Map<string,Record<string,unknown>>([[sha,details]]);
  const responses = {compare, details, commits, afterReviews:()=>{}};
  const fetcher:typeof fetch=(url,init)=>{
    const endpoint=new URL(String(url));
    if (endpoint.pathname.endsWith(`/commits/${sha}/check-runs`) && endpoint.search==='?filter=all&per_page=100') return Promise.resolve(Response.json(evidence.checks));
    if (endpoint.pathname.endsWith(`/compare/${base}...${sha}`) && endpoint.search==='?per_page=10&page=1') return Promise.resolve(Response.json({...compare,files:evidence.files}));
    const commit=commits.get(endpoint.pathname.split('/').at(-1)!);
    if (endpoint.pathname.startsWith(`/repos/${slug}/commits/`) && commit && !endpoint.search) return Promise.resolve(Response.json(commit));
    if (endpoint.pathname.endsWith('/pulls/80/reviews') && endpoint.search==='?per_page=100') {
      responses.afterReviews();
      return Promise.resolve(Response.json(evidence.reviews));
    }
    return api.fetch(url,init);
  };
  const send=(request:Record<string,unknown>)=>claude(JSON.stringify({repository:slug,...request}),{root,fetch:fetcher});
  const merge=(operationId=randomUUID(),sha=HEAD)=>send({operationId,operation:'pr.merge',prNumber:80,sha});
  const verify=(operationId:string)=>send({operationId,operation:'verify'});
  const puts=()=>api.calls.filter(c=>c.method==='PUT');
  const receipts=()=>fs.readdirSync(path.join(root,'receipts'));
  const tokens=()=>api.calls.filter(c=>c.url.endsWith('/access_tokens')).map(c=>c.body.permissions);
  return {root,api,evidence,responses,send,merge,verify,puts,receipts,tokens};
}
test('Claude pr.merge verification requests exactly contents:write on a public repository',async t=>{
  const s=setup(t), operationId=randomUUID();
  assert.equal((await s.merge(operationId)).ok,true);
  assert.equal((await s.verify(operationId)).ok,true);
  assert.deepEqual(s.tokens(),[{contents:'write',pull_requests:'read',checks:'read'},{contents:'write'}]);
});
test('Claude refuses a red exact-head check before sending a merge or writing a receipt',async t=>{
  const s=setup(t);
  (s.evidence.checks.check_runs[1] as {conclusion:string}).conclusion='failure';
  const result=await s.merge();
  assert.equal(result.error,'target-refused');
  assert.equal(s.puts().length,0);
  assert.deepEqual(s.receipts(),[]);
});
const withKanban = (p:Record<string,any>) => { p.runtimes.claude.repositories[0].merge = {method:'rebase',kanban:true}; };
const verdict = (review_outcome?:unknown, sha=HEAD) => JSON.stringify({review_outcome,mergeReview:{repository,prNumber:80,sha}});
type Run = readonly [id:number, card:string, metadata:string|null, extra?:{linked?:boolean,profile?:string,status?:string}];
function kanbanBoard(root:string, {linked=true,reviewStatus='done',profile='codex-engineering-qa',head=HEAD,runStatus='done',outcome='completed',
  metadata=verdict('approved',head),builder='claude-engineering',runs=[] as readonly Run[]}={}) {
  const file=path.resolve(root,'..','kanban.db');
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, assignee TEXT);
    CREATE TABLE task_links (parent_id TEXT, child_id TEXT);
    CREATE TABLE task_runs (id INTEGER PRIMARY KEY, task_id TEXT, status TEXT, outcome TEXT, profile TEXT, metadata TEXT);`);
  const card=db.prepare('INSERT OR IGNORE INTO tasks VALUES (?,?,?)'), link=db.prepare('INSERT INTO task_links VALUES (?,?)');
  const run=db.prepare('INSERT INTO task_runs VALUES (?,?,?,?,?,?)');
  card.run('builder','done',builder);
  card.run('review',reviewStatus,profile);
  if (linked) link.run('builder','review');
  run.run(1,'review',runStatus,outcome,profile,metadata);
  // Further runs, by default finished ones on done review cards by the configured reviewer on a linked card; a status
  // other than 'done' leaves both the new card and the run unfinished.
  for (const [id,task,data,{linked=true,profile='codex-engineering-qa',status='done'}={}] of runs) {
    if (card.run(task,status,profile).changes && linked) link.run('builder',task);
    run.run(id,task,status,status==='done'?'completed':null,profile,data);
  }
  return db;
}
// Hermes writes a finished run either as status 'done' or as status 'completed', both with outcome 'completed'.
for (const runStatus of ['done','completed']) test(`Claude admits a linked done cross-review card whose last run is ${runStatus} on the configured local board without GitHub approval`,async t=>{
  const s=setup(t,withKanban);
  s.evidence.reviews=[];
  const db=kanbanBoard(s.root,{runStatus});
  try { assert.equal((await s.merge()).ok,true); }
  finally { db.close(); }
  assert.equal(s.puts().length,1);
});
async function noMerge(s:ReturnType<typeof setup>, detail:string) {
  const result=await s.merge();
  assert.equal(result.error,'target-refused',`${detail}: ${JSON.stringify(result)}`);
  assert.equal(s.puts().length,0);
  assert.deepEqual(s.receipts(),[]);
}
test('Claude refuses incomplete, duplicate, foreign, pending and untrusted Sonar check inventories',async t=>{
  for (const check of [null,{id:2},{head_sha:'d'.repeat(40)},{status:'in_progress'},{name:'Different check'},{app:{id:1}}]) {
    const s=setup(t);
    s.evidence.checks.check_runs[0]=check===null?null:{...(s.evidence.checks.check_runs[0] as object),...check};
    await noMerge(s,JSON.stringify(check));
  }
  for (const checks of [{total_count:0},{total_count:101},{total_count:3},{check_runs:null}]) {
    const s=setup(t);
    Object.assign(s.evidence.checks,checks);
    await noMerge(s,JSON.stringify(checks));
  }
});
// Further runs next to the green Sonar run (id 1); `ci` is the green CI run (id 2) of the default snapshot.
const ci = {id:2,head_sha:HEAD,name:'CI',app:{id:15368},check_suite:{id:12},status:'completed',conclusion:'success'};
function withRuns(t:T, ...runs:Record<string,unknown>[]) {
  const s=setup(t);
  s.evidence.checks.check_runs.splice(1,1,...runs);
  s.evidence.checks.total_count=1+runs.length;
  return s;
}
test('Claude refuses a check run without a valid app, check suite or name, even a superseded one',async t=>{
  for (const check of [{app:null},{app:{}},{app:{id:0}},{app:{id:'15368'}},{check_suite:undefined},{check_suite:null},{check_suite:{}},
    {check_suite:{id:0}},{check_suite:{id:'12'}},{name:''},{name:null},{name:7}]) {
    // The malformed entry is an older attempt of CI; a well-formed green re-run follows it.
    await noMerge(withRuns(t,{...ci,...check},{...ci,id:3}),JSON.stringify(check));
  }
});
test('a failed check run that was re-run successfully in the same check suite merges, in either response order',async t=>{
  // The real case: a job failed on HTTP 429 and "re-run failed jobs" created a newer green run of the same name.
  const failed={...ci,id:158845794711,conclusion:'failure'}, rerun={...ci,id:158936092807};
  for (const runs of [[failed,rerun],[rerun,failed]]) {
    const s=withRuns(t,...runs);
    assert.equal((await s.merge()).ok,true);
    assert.equal(s.puts().length,1);
  }
});
test('the newest run of an app, check suite and name decides: a newer red, running or queued run refuses, in either response order',async t=>{
  for (const older of [{},{conclusion:'failure'}]) for (const newer of [{conclusion:'failure'},{conclusion:'cancelled'},{conclusion:'skipped'},
    {status:'in_progress',conclusion:null},{status:'queued',conclusion:null}]) {
    const first={...ci,...older}, second={...ci,id:3,...newer};
    for (const runs of [[first,second],[second,first]]) await noMerge(withRuns(t,...runs),JSON.stringify(runs));
  }
});
test('a green run from another app, in another check suite or under another name does not supersede a red run',async t=>{
  const red={...ci,conclusion:'failure'};
  for (const other of [{app:{id:15369}},{check_suite:{id:13}},{name:'ci'}]) {
    const green={...ci,id:3,...other};
    for (const runs of [[red,green],[green,red]]) await noMerge(withRuns(t,...runs),JSON.stringify(other));
  }
});
test('group keys do not collide: a green run whose app and suite ids concatenate like those of a red run does not supersede it',async t=>{
  await noMerge(withRuns(t,{...ci,conclusion:'failure'},{...ci,id:3,app:{id:1536},check_suite:{id:812}}),'15368+12 against 1536+812');
});
test('the Sonar requirement is met only by a deciding run',async t=>{
  const sonar=(s:ReturnType<typeof setup>)=>s.evidence.checks.check_runs[0] as Record<string,unknown>;
  // A superseded green Sonar run under a newer red one refuses; in either order.
  for (const reverse of [false,true]) {
    const s=withRuns(t,ci);
    s.evidence.checks.check_runs.push({...sonar(s),id:3,conclusion:'failure'});
    s.evidence.checks.total_count=3;
    if (reverse) s.evidence.checks.check_runs.reverse();
    await noMerge(s,`red Sonar re-run, reverse ${reverse}`);
  }
  // A red Sonar run superseded by a newer green one merges.
  const s=withRuns(t,ci);
  s.evidence.checks.check_runs.push({...sonar(s),id:3});
  sonar(s).conclusion='failure';
  s.evidence.checks.total_count=3;
  assert.equal((await s.merge()).ok,true);
});
test('Claude refuses workflow deltas, invalid rename evidence, and incomplete exact-base comparisons',async t=>{
  for (const files of [null,[],[null],[{filename:'.github/workflows/ci.yml',status:'added'}],
    [{filename:'.GITHUB/Workflows/ci.yml',status:'removed'}],
    [{filename:'src/moved.yml',status:'renamed',previous_filename:'.github/workflows/ci.yml'}],
    [{filename:'src/moved.yml',status:'renamed'}]]) {
    const s=setup(t);
    Object.assign(s.evidence,{files});
    await noMerge(s,JSON.stringify(files));
  }
  for (const pr of [{changed_files:0},{changed_files:300},{base:{ref:'main',sha:'not-an-object-id'}}]) await noMerge(setup(t,withMerge('rebase'),pr),JSON.stringify(pr));
  const wrongBase=setup(t);
  wrongBase.responses.compare.base_commit={sha:'e'.repeat(40)};
  await noMerge(wrongBase,'wrong comparison base');
});
test('Claude requires a current, exact-head GitHub approval from a known peer',async t=>{
  const approval={user:actor(1),state:'APPROVED',commit_id:HEAD};
  for (const reviews of [[],Array.from({length:100},()=>approval),[{...approval,user:actor(0)}],
    [{...approval,user:{...actor(1),type:'User'}}],[{...approval,commit_id:'d'.repeat(40)}],
    [approval,{...approval,state:'DISMISSED'}],[approval,{...approval,state:'CHANGES_REQUESTED'}]]) {
    const s=setup(t);
    s.evidence.reviews=reviews;
    await noMerge(s,JSON.stringify(reviews.slice(0,2)));
  }
  const foreign=setup(t);
  foreign.api.pulls.get(80).user={...actor(0),type:'User'};
  await noMerge(foreign,'unknown author');
  const green=setup(t);
  green.evidence.reviews.push(null,{...approval,state:'COMMENTED'},{...approval,state:'PENDING'});
  green.evidence.files=[{filename:'src/new.yml',status:'renamed',previous_filename:'src/old.yml'}];
  assert.equal((await green.merge()).ok,true);
});
test('Claude refuses a workflow edit even when a later commit reverts it',async t=>{
  const first='e'.repeat(40);
  for (const workflow of [true,false]) {
    const s=setup(t);
    Object.assign(s.responses.compare,{total_commits:2,commits:[{sha:first},{sha:HEAD}]});
    s.responses.details.parents=[{sha:first}];
    s.responses.commits.set(first,{sha:first,parents:[{sha:baseSHA(HEAD)}],files:workflow?[{filename:'.github/workflows/reverted.yml',status:'added'}]:[]});
    if (workflow) await noMerge(s,'workflow change in inspected history');
    else assert.equal((await s.merge()).ok,true);
  }
});
test('Claude refuses uncertain or nonlinear incoming commit history',async t=>{
  for (const edit of [{merge_base_commit:null},{total_commits:0},{total_commits:11},{commits:null},{commits:[]},
    {commits:[null]},{commits:[{sha:baseSHA(HEAD)}]}]) {
    const s=setup(t);
    Object.assign(s.responses.compare,edit);
    await noMerge(s,JSON.stringify(edit));
  }
  for (const edit of [{sha:'e'.repeat(40)},{parents:null},{parents:[{sha:baseSHA(HEAD)},{sha:'e'.repeat(40)}]},
    {parents:[{sha:'e'.repeat(40)}]},{files:null},{files:Array(30).fill({filename:'src/x',status:'added'})}]) {
    const s=setup(t);
    Object.assign(s.responses.details,edit);
    await noMerge(s,JSON.stringify(edit));
  }
  const s=setup(t), wrongEnd='e'.repeat(40);
  s.responses.compare.commits=[{sha:wrongEnd}];
  s.responses.commits.set(wrongEnd,{...s.responses.details,sha:wrongEnd});
  await noMerge(s,'unbound endpoint');
});
type Outcome = 'approved'|'veto'|'none';
// The board's outcome is observed both without and beside a current exact-head GitHub approval: a board approval admits
// on its own, a veto refuses even beside the GitHub approval and before the reviews are read, and no board evidence
// leaves the decision to the GitHub reviews as before.
async function boardDecides(t:T, outcome:Outcome, detail:string, board:(root:string)=>{close:()=>void}|undefined, policy=withKanban) {
  for (const github of [false,true]) {
    const s=setup(t,policy), label=`${detail} (GitHub approval: ${github})`;
    let reviewed=false;
    s.responses.afterReviews=()=>{ reviewed=true; };
    if (!github) s.evidence.reviews=[];
    const db=board(s.root);
    try {
      if (outcome==='approved' || (outcome==='none' && github)) assert.equal((await s.merge()).ok,true,label);
      else await noMerge(s,label);
    } finally { db?.close(); }
    assert.equal(reviewed,outcome==='none',label);
  }
}
test('a Kanban card by another reviewer or for another head is no board evidence; without the opt-in the board is ignored',async t=>{
  for (const card of [{profile:'claude-engineering'},{head:'d'.repeat(40)}]) await boardDecides(t,'none',JSON.stringify(card),root=>kanbanBoard(root,card));
  await boardDecides(t,'none','rejection on a board without the opt-in',root=>kanbanBoard(root,{metadata:verdict('changes_requested')}),withMerge('rebase'));
});
test('an unlinked, unfinished, failed or self-reviewed approval card vetoes',async t=>{
  for (const card of [{linked:false},{builder:'codex-engineering-qa'},{reviewStatus:'running'},{runStatus:'running'},
    {runStatus:'completed',outcome:'failed'},{outcome:'failed'}]) await boardDecides(t,'veto',JSON.stringify(card),root=>kanbanBoard(root,card));
});
test('an opted-in board that cannot be read, queried or parsed fails closed',async t=>{
  const file=(root:string)=>path.resolve(root,'..','kanban.db');
  const unreadable:readonly [string,(root:string)=>{close:()=>void}|undefined][]=[
    ['no board',()=>undefined],
    ['board path is not a file',root=>{ fs.mkdirSync(file(root)); return undefined; }],
    ['board path has multiple hardlinks',root=>{
      const db=kanbanBoard(root);
      fs.linkSync(file(root),`${file(root)}.hardlink`);
      return db;
    }],
    ['board file is not a database',root=>{ fs.writeFileSync(file(root),'not a database'); return undefined; }],
    ['board without the Kanban tables',root=>{
      const db=new DatabaseSync(file(root));
      db.exec('CREATE TABLE unrelated (id INTEGER)');
      return db;
    }],
    ['malformed run metadata',root=>kanbanBoard(root,{runs:[[2,'review2','{not json']]})],
    // Malformed metadata anywhere on the board vetoes, even on an older run that the ranking of the newest verdict never reaches.
    ['older malformed run metadata on another card before a newer qualifying approval',root=>kanbanBoard(root,{metadata:'{not json',runs:[[2,'review2',verdict('approved')]]})],
    ['older malformed run metadata by another profile before a newer qualifying approval',root=>kanbanBoard(root,{metadata:'[',profile:'claude-engineering',runs:[[2,'review2',verdict('approved')]]})],
    ['malformed run metadata without any candidate',root=>kanbanBoard(root,{metadata:'{not json'})],
  ];
  for (const [detail,board] of unreadable) await boardDecides(t,'veto',detail,board);
});
test('the newest verdict by the reviewer for the exact target decides: an approval only if it qualifies, any other verdict vetoes',async t=>{
  const other='d'.repeat(40);
  const cases:readonly [string,Record<string,unknown>,Outcome][]=[
    // A newer verdict other than 'approved' vetoes, wherever it is recorded.
    ['newer changes_requested on a second card',{runs:[[2,'review2',verdict('changes_requested')]]},'veto'],
    ['newer changes_requested on the same card',{runs:[[2,'review',verdict('changes_requested')]]},'veto'],
    ['newer changes_requested on an unlinked second card',{runs:[[2,'review2',verdict('changes_requested'),{linked:false}]]},'veto'],
    ['newer changes_requested on an unfinished second card',{runs:[[2,'review2',verdict('changes_requested'),{status:'running'}]]},'veto'],
    ['approval on a second card superseded by a newer rejection on that card',{runs:[[2,'review2',verdict('approved')],[3,'review2',verdict('changes_requested')]]},'veto'],
    ['newer unknown verdict on a second card',{runs:[[2,'review2',verdict('lgtm')]]},'veto'],
    ['newer differently cased approval on a second card',{runs:[[2,'review2',verdict('APPROVED')]]},'veto'],
    ['newer explicit null verdict on a second card',{runs:[[2,'review2',verdict(null)]]},'veto'],
    ['newer non-string verdict on a second card',{runs:[[2,'review2',verdict(['approved'])]]},'veto'],
    ['negative verdict',{metadata:verdict('changes_requested')},'veto'],
    ['unknown verdict',{metadata:verdict('lgtm')},'veto'],
    ['explicit null verdict',{metadata:verdict(null)},'veto'],
    ['unknown verdict superseded by newer unknown verdict on the same card',{metadata:verdict('lgtm'),runs:[[2,'review',verdict('approve')]]},'veto'],
    // A later run without a verdict is no candidate, so it never erases a rejection.
    ['later run without a verdict on the rejecting card',{runs:[[2,'review2',verdict('changes_requested')],[3,'review2',verdict()]]},'veto'],
    ['later run without metadata on the rejecting card',{runs:[[2,'review2',verdict('changes_requested')],[3,'review2',null]]},'veto'],
    // Only a newer qualifying approval by the reviewer lifts an earlier rejection; a newer approval elsewhere does not.
    ['newer approval by another reviewer after a rejection on a second card',{metadata:verdict('changes_requested'),runs:[[2,'review2',verdict('approved'),{profile:'claude-engineering'}]]},'veto'],
    ['newer approval after a rejection on a second card',{metadata:verdict('changes_requested'),runs:[[2,'review2',verdict('approved')]]},'approved'],
    ['newer approval after a rejection on the same card',{metadata:verdict('changes_requested'),runs:[[2,'review',verdict('approved')]]},'approved'],
    ['newer approval after an explicit null verdict on a second card',{metadata:verdict(null),runs:[[2,'review2',verdict('approved')]]},'approved'],
    ['rejection on a second card superseded by a newer approval on that card',{runs:[[2,'review2',verdict('changes_requested')],[3,'review2',verdict('approved')]]},'approved'],
    // Runs for another target, by another profile or without a verdict are not candidates.
    ['newer changes_requested for another head on a second card',{runs:[[2,'review2',verdict('changes_requested',other)]]},'approved'],
    ['newer changes_requested by another reviewer on a second card',{runs:[[2,'review2',verdict('changes_requested'),{profile:'claude-engineering'}]]},'approved'],
    ['newer unknown verdict by another reviewer on a second card',{runs:[[2,'review2',verdict('lgtm'),{profile:'claude-engineering'}]]},'approved'],
    ['newer run without a verdict on a second card',{runs:[[2,'review2',verdict()]]},'approved'],
    ['newer run without metadata on a second card',{runs:[[2,'review2',null]]},'approved'],
    // A newest approval that fails a strict check vetoes; neither an older approval nor a GitHub approval stands in for it.
    ['newer run without a verdict on the same card',{runs:[[2,'review',verdict()]]},'veto'],
    ['newer run without metadata on the same card',{runs:[[2,'review',null]]},'veto'],
    ['newer run for another head on the same card',{runs:[[2,'review',verdict('approved',other)]]},'veto'],
    ['newer approval on an unlinked card after a rejection',{metadata:verdict('changes_requested'),runs:[[2,'review2',verdict('approved'),{linked:false}]]},'veto'],
    ['stale newest approval on a second card after a qualifying approval on the first',{runs:[[2,'review2',verdict('approved')],[3,'review2',verdict()]]},'veto'],
    ['newest approval on a second card superseded by a run for another head',{runs:[[2,'review2',verdict('approved')],[3,'review2',verdict('approved',other)]]},'veto'],
    ['newest approval on an unfinished second card after a qualifying approval on the first',{runs:[[2,'review2',verdict('approved'),{status:'running'}]]},'veto'],
    // Without any candidate the board has no evidence.
    ['missing verdict',{metadata:verdict()},'none'],
    ['missing review target',{metadata:JSON.stringify({review_outcome:'approved'})},'none'],
    ['missing metadata',{metadata:null},'none'],
  ];
  for (const [detail,card,outcome] of cases) await boardDecides(t,outcome,detail,root=>kanbanBoard(root,card));
});
test('Claude refreshes the PR after evidence reads and refuses drafted or moved targets',async t=>{
  for (const change of [{draft:true},{id:8001},{base:{ref:'main',sha:'e'.repeat(40)}}]) {
    const s=setup(t);
    s.responses.afterReviews=()=>Object.assign(s.api.pulls.get(80),change);
    await noMerge(s,JSON.stringify(change));
  }
});
// Qwen copies Codex's opt-ins (pr.merge listed, a merge entry) with its own identity and key.
const withQwen = (p:Record<string,any>) => {
  withMerge('rebase')(p);
  p.runtimes.qwen={...p.runtimes.codex,appId:13,clientId:'Iv.synthetic2',botId:35,botLogin:'synthetic2[bot]',installationId:46,keyRef:'synthetic2.pem'};
};
for (const [runtime,run] of [['codex',codex],['qwen',qwen]] as const) test(`only Claude merges: ${runtime} with pr.merge and a merge entry is refused before key access, provider call or receipt`,async t=>{
  const root=brokerRoot(t,'codex',withQwen), keys=path.join(root,'keys'), api=fakeGithub('codex');
  fs.copyFileSync(path.join(keys,'synthetic1.pem'),path.join(keys,'synthetic2.pem'));fs.chmodSync(path.join(keys,'synthetic2.pem'),0o600);
  const policy=JSON.parse(fs.readFileSync(path.join(root,'policy.json'),'utf8'));
  assert.ok(policy.runtimes[runtime].operations.includes('pr.merge'));assert.deepEqual(policy.runtimes[runtime].repositories[0].merge,{method:'rebase'});
  const opened=t.mock.method(fs,'openSync'), stat=t.mock.method(fs,'lstatSync');
  const result=await run(JSON.stringify({repository,operationId:randomUUID(),operation:'pr.merge',prNumber:80,sha:HEAD}),{root,fetch:api.fetch});
  const touched=[...opened.mock.calls,...stat.mock.calls].map(c=>String(c.arguments[0])).filter(file=>file.startsWith(keys));
  opened.mock.restore();stat.mock.restore();
  assert.equal(result.error,'policy-invalid');
  assert.deepEqual(touched,[]);assert.deepEqual(api.calls,[]);assert.deepEqual(fs.readdirSync(path.join(root,'receipts')),[]);
});
test('policy admits pr.merge for the exact runtime name claude only: case variants, aliases, missing and unknown runtimes are refused',t=>{
  const root=brokerRoot(t,'claude',withQwen), policy=JSON.parse(fs.readFileSync(path.join(root,'policy.json'),'utf8'));
  const request={operationId:randomUUID(),repository,operation:'pr.merge' as const,prNumber:80,sha:HEAD};
  assert.deepEqual(validatePolicy(policy,'claude',request).reviewBots?.map(b=>b.runtime),['claude','codex','qwen']);
  for (const runtime of ['Claude','CLAUDE','cLaUdE',' claude','claude ','claude\n','claude-code','claude_code','claude-app','github-claude','anthropic',
    'codex','Codex','qwen','QWEN','gemini','','undefined','constructor','__proto__','toString','hasOwnProperty',undefined,null,0]) {
    assert.throws(()=>validatePolicy(policy,runtime as never,request),{message:'policy-invalid'},JSON.stringify(runtime));
  }
});
test('a private hermes- repository merges with Checks and PR read, and verify needs only PR read',async t=>{
  const s=setup(t,withMerge('rebase'),{},true), operationId=randomUUID();
  assert.equal((await s.merge(operationId)).status,'verified');
  assert.equal((await s.verify(operationId)).status,'verified');
  assert.deepEqual(s.tokens(),
    [{contents:'write',pull_requests:'read',checks:'read'},{contents:'write',pull_requests:'read'}]);
  assert.equal(s.puts().length,1);
});
for (const method of ['rebase','squash']) test(`Claude pr.merge merges at the head with the ${method} policy method, verifies and never replays`,async t=>{
  const s=setup(t,withMerge(method)), operationId=randomUUID();
  const result=await s.merge(operationId);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.operation,'pr.merge');assert.equal(result.status,'verified');
  assert.equal(result.prNumber,80);assert.equal(result.targetId,8000);assert.equal(result.mergeSha,MERGED);assert.equal(result.attribution,'bot-actor');
  assert.deepEqual(s.puts().map(c=>[c.url,c.body]),[['/repos/example/project/pulls/80/merge',{sha:HEAD,merge_method:method}]]);
  assert.deepEqual(s.tokens(),[{contents:'write',pull_requests:'read',checks:'read'}]);
  assert.deepEqual(s.api.mutations().map(c=>c.method),['PUT']);
  assert.equal((await s.merge(operationId)).ok,true);assert.equal((await s.verify(operationId)).ok,true);
  assert.equal(s.puts().length,1);
});
const HEAD256 = 'a'.repeat(64), MERGED256 = 'b'.repeat(64);
const pull256 = {head:{ref:'feat/m',sha:HEAD256,repo:{full_name:repository}},base:{ref:'main',sha:baseSHA(HEAD256),repo:{full_name:repository}}};
test('pr.merge binds and verifies SHA-256 object IDs',async t=>{
  const s=setup(t,withMerge('rebase'),pull256), id=randomUUID();
  s.api.control.mergeSha=MERGED256;
  const result=await s.merge(id,HEAD256);
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.mergeSha,MERGED256);
  assert.equal(s.puts()[0].body.sha,HEAD256);
  assert.equal((await s.verify(id)).mergeSha,MERGED256);
});
test('pr.merge refuses a mixed-format head before any PUT',async t=>{
  const s=setup(t,withMerge('rebase'),pull256);
  assert.equal((await s.merge()).error,'target-refused');
  assert.equal(s.puts().length,0);
});
test('a mixed-format PUT answer is not evidence of a merge, and mixed readback fails',async t=>{
  const s=setup(t,withMerge('rebase'),pull256), id=randomUUID();
  assert.equal((await s.merge(id,HEAD256)).error,'outcome-unknown');
  assert.equal((await s.verify(id)).error,'verification-failed');
  assert.equal(s.puts().length,1);
});
test('preflight refuses an unmergeable, moved, foreign or non-default-base pull with no PUT and no receipt',async t=>{
  const fork={ref:'feat/m',sha:HEAD,repo:{full_name:'other/project'}};
  for (const pr of [{state:'closed'},{merged:true},{draft:true},{mergeable:null},{mergeable:false},{head:{...fork,sha:'c'.repeat(40),repo:{full_name:repository}}},
    {head:fork},{head:{ref:'feat/m',sha:HEAD,repo:null}},{base:{ref:'develop',repo:{full_name:repository}}}]) {
    const s=setup(t,withMerge('rebase'),pr), result=await s.merge();
    assert.equal(result.error,'target-refused',JSON.stringify(pr));assert.equal(s.puts().length,0);assert.deepEqual(s.receipts(),[]);
  }
});
test('a repository without a merge entry, or with an unknown method, refuses before any network call',async t=>{
  for (const edit of [()=>{},withMerge('fast-forward'),(p:Record<string,any>)=>{p.runtimes.claude.repositories[0].merge={method:'rebase',auto:true};}]) {
    const s=setup(t,edit), result=await s.merge();
    assert.equal(result.error,'policy-invalid');assert.equal(s.api.calls.length,0);assert.deepEqual(s.receipts(),[]);
  }
});
for (const [status,cause] of [[405,'http-4xx'],[409,'http-409']] as const) test(`a PUT refused with ${status} is outcome-unknown with cause ${cause}; verify and a retry report verification-failed`,async t=>{
  const s=setup(t), operationId=randomUUID();s.api.control.mergeAnswer=status;
  const failed=await s.merge(operationId);assert.equal(failed.error,'outcome-unknown');assert.equal(failed.cause,cause);
  assert.equal((await s.verify(operationId)).error,'verification-failed');
  assert.equal((await s.merge(operationId)).error,'verification-failed');
  assert.equal(s.puts().length,1);assert.equal(s.api.pulls.get(80).merged,false);
});
test('a lost PUT answer is outcome-unknown; verify and a retry settle it without a second PUT',async t=>{
  const s=setup(t), operationId=randomUUID();s.api.control.mergeAnswer='lost';
  const lost=await s.merge(operationId);assert.equal(lost.error,'outcome-unknown');assert.equal(lost.prNumber,80);
  const verified=await s.verify(operationId);assert.equal(verified.ok,true,JSON.stringify(verified));assert.equal(verified.mergeSha,undefined);
  assert.equal((await s.merge(operationId)).ok,true);assert.equal(s.puts().length,1);
});
// The receipt writes of a merge: 1 pending, 2 known before the PUT, 3 the PUT answer.
for (const [failing,puts,settled] of [[2,0,false],[3,1,true]] as const) test(`a receipt write ${failing} that fails is outcome-unknown with cause receipt-write`,async t=>{
  const s=setup(t), operationId=randomUUID(), write=ReceiptStore.prototype.write;let count=0;
  const mocked=t.mock.method(ReceiptStore.prototype,'write',function(this:ReceiptStore,receipt:Parameters<typeof write>[0]){if(++count===failing)throw new Error('secret-canary');return write.call(this,receipt);});
  const failed=await s.merge(operationId);assert.equal(failed.error,'outcome-unknown');assert.equal(failed.cause,'receipt-write');assert.equal(JSON.stringify(failed).includes('secret-canary'),false);
  assert.equal(s.puts().length,puts);mocked.mock.restore();
  // A confirmed PUT whose answer was not saved is settled by verify, as before.
  const verified=await s.verify(operationId);assert.equal(verified.ok,settled,JSON.stringify(verified));assert.equal('cause' in verified,false);assert.equal(s.puts().length,puts);
});
test('a merged pull without merge_commit_sha verifies and keeps the PUT answer as mergeSha',async t=>{
  const s=setup(t);s.api.control.omitMergeCommitSha=true;
  const result=await s.merge();
  assert.equal('merge_commit_sha' in s.api.pulls.get(80),false);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.status,'verified');
  assert.equal(result.mergeSha,MERGED);assert.equal(result.attribution,'bot-actor');assert.equal(s.puts().length,1);
});
test('a lost PUT answer without merge_commit_sha is settled by verify without a second PUT',async t=>{
  const s=setup(t), operationId=randomUUID();Object.assign(s.api.control,{mergeAnswer:'lost',omitMergeCommitSha:true});
  assert.equal((await s.merge(operationId)).error,'outcome-unknown');
  const verified=await s.verify(operationId);assert.equal(verified.ok,true,JSON.stringify(verified));assert.equal(verified.status,'verified');
  assert.equal(s.puts().length,1);
});
test('readback refuses a merge by another actor or a pull that stayed unmerged',async t=>{
  const other=setup(t);other.api.control.mergedBy={id:999,login:'someone',type:'User'};
  assert.equal((await other.merge()).error,'verification-failed');
  const noop=setup(t);noop.api.control.mergeAnswer='noop';
  assert.equal((await noop.merge()).error,'verification-failed');
});
test('a pr.merge receipt admits a SHA-checked mergeSha and its pull kind only',t=>{
  const store=new ReceiptStore(setup(t).root,'claude',11,repository,randomUUID());
  const base={version:2 as const,kind:'pull' as const,digest:'0'.repeat(64),operation:'pr.merge' as const,status:'known' as const,fieldHashes:{},prNumber:80,targetId:8000,sha:HEAD};
  store.write({...base,mergeSha:MERGED});assert.equal(store.read()?.mergeSha,MERGED);
  for (const bad of [{mergeSha:MERGED.toUpperCase()},{mergeSha:'b'.repeat(39)},{mergeSha:MERGED256},{mergeSha:MERGED,sha:undefined},{kind:'push'},{targetId:undefined}]) {
    fs.writeFileSync(store.file,JSON.stringify({...base,...bad}),{mode:0o600});assert.throws(()=>store.read(),{message:'receipt-invalid'},JSON.stringify(bad));
  }
});
test('pr.merge refuses unknown fields and malformed targets before any network call',async t=>{
  const s=setup(t);
  for (const request of [{prNumber:80,sha:HEAD,method:'squash'},{prNumber:80,sha:HEAD,merge_method:'merge'},{prNumber:80},{sha:HEAD},{prNumber:80,sha:HEAD.toUpperCase()},{prNumber:0,sha:HEAD}]) {
    assert.equal((await s.send({operationId:randomUUID(),operation:'pr.merge',...request})).error,'invalid-request',JSON.stringify(request));
  }
  assert.equal(s.api.calls.length,0);
});
// Direct handler calls cover the defensive branches the CLI path cannot reach.
const bot = {id:7, login:'example[bot]', type:'Bot'};
function ctx(answer:Record<string,unknown>, merge?:{method:string}) {
  const http = async () => answer;
  return {http, token:'t', target:{default_branch:'main'}, request:{operationId:randomUUID(), repository, operation:'pr.merge', prNumber:80, sha:HEAD},
    identity:{botId:bot.id, botLogin:bot.login, repositories:[{slug:repository, id:55, ...(merge ? {merge} : {})}]}, repo:{slug:repository, id:55}} as any;
}
test('pr.merge preflight refuses every runtime other than Claude before any provider call, even past policy admission',async()=>{
  for (const runtime of ['codex','qwen','Claude',undefined]) {
    const c=ctx({}), calls:unknown[]=[];
    c.runtime=runtime; c.http=async(...args:unknown[])=>{calls.push(args);return {};};
    await assert.rejects(()=>mergeHandler.preflight(c), {message:'policy-invalid'}, String(runtime));
    assert.deepEqual(calls,[],String(runtime));
  }
});
test('pr.merge handler refuses a merge entry that vanished and records no mergeSha for a malformed answer',async()=>{
  await assert.rejects(()=>mergeHandler.mutate(ctx({sha:HEAD}), {} as any, ()=>{}), {message:'policy-invalid'});
  const gone = ctx({sha:HEAD}); gone.identity.repositories = [];
  await assert.rejects(()=>mergeHandler.mutate(gone, {} as any, ()=>{}), {message:'policy-invalid'});
  assert.deepEqual(await mergeHandler.mutate(ctx({sha:'not-a-sha'},{method:'rebase'}), {} as any, ()=>{}), {});
});
test('pr.merge readback refuses an incomplete receipt and a pull without a head',async()=>{
  for (const receipt of [{prNumber:80, targetId:8000}, {targetId:8000, sha:HEAD}, {prNumber:80, sha:HEAD}]) await assert.rejects(()=>mergeHandler.readback(ctx({}), receipt as any), {message:'outcome-unknown'});
  const merged = {number:80, id:8000, merged:true, merged_by:bot, merge_commit_sha:'b'.repeat(40), base:{ref:'main', repo:{full_name:repository}}};
  await assert.rejects(()=>mergeHandler.readback(ctx(merged), {prNumber:80, targetId:8000, sha:HEAD} as any), {message:'verification-failed'});
});
test('pr.merge readback checks merge_commit_sha only when GitHub returns it',async()=>{
  const receipt = {prNumber:80, targetId:8000, sha:HEAD} as any;
  const merged = {number:80, id:8000, merged:true, merged_by:bot, base:{ref:'main', repo:{full_name:repository}}, head:{ref:'feat/m', sha:HEAD, repo:{full_name:repository}}};
  for (const commit of [{}, {merge_commit_sha:null}, {merge_commit_sha:'b'.repeat(40)}]) await mergeHandler.readback(ctx({...merged, ...commit}), receipt);
  for (const bad of ['not-a-sha', 'b'.repeat(39), 'B'.repeat(40), 42]) await assert.rejects(()=>mergeHandler.readback(ctx({...merged, merge_commit_sha:bad}), receipt), {message:'verification-failed'}, String(bad));
});
test('the request budget covers the longest admitted history: ten linear commits merge and read back',async t=>{
  const s=setup(t), base=baseSHA(HEAD);
  const ids=Array.from({length:9},(_,i)=>String(i+1).repeat(40)).concat([HEAD]);
  s.responses.compare.total_commits=10; s.responses.compare.commits=ids.map(sha=>({sha}));
  ids.forEach((sha,i)=>s.responses.commits.set(sha,{sha,parents:[{sha:i?ids[i-1]:base}],files:[{filename:'src/widget.mts',status:'added'}]}));
  assert.equal((await s.merge()).status,'verified');
  assert.equal(s.puts().length,1);
});
