import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { generateKeyPairSync, verify as verifySignature } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import type { TestContext } from 'node:test';
import type { Runtime } from './contract.mts';
import { enforcePrivatePermissions } from './private-permissions.fixture.mts';

const roots = new Set<string>();
// Use real scratch files, with only the native Windows ACL inspection stubbed
// so creating the fixtures needs no changes to local permissions.
if (process.platform === 'win32') {
  const spawn = childProcess.spawnSync;
  mock.method(childProcess,'spawnSync',(command:string,...args:unknown[]) => {
    if (!/powershell\.exe$/i.test(command)) return Reflect.apply(spawn,childProcess,[command,...args]);
    const target = (args[1] as {input:string}).input;
    assert([...roots].some(root=>target===root || target.startsWith(root+path.sep)));
    return {status:0,signal:null,stdout:'ok',stderr:''};
  });
  syncBuiltinESMExports();
}
const { execute } = await import('./broker.mts');
const keys = [1,2].map(() => generateKeyPairSync('rsa',{modulusLength:2048}));
export const SHA = 'a'.repeat(40), OTHER = 'b'.repeat(40);
export const REPO = {id:42,full_name:'demo/hermes-ready',private:false,node_id:'R_demo',default_branch:'main'};
export const HEAD = 'feature/ready';
export const PERMS = {pull_requests:'write',contents:'write',actions:'read',checks:'read',statuses:'read'};
const identity = (n:number) => ({appId:n,clientId:`app-${n}`,botId:n+10,botLogin:`ready-${n}[bot]`,installationId:n+20,keyRef:`key-${n}.pem`,
  operations:['pr.ready','pr.update'],repositories:[{slug:REPO.full_name,id:REPO.id,ready:{workflowId:12},private:undefined as true|undefined}]});
export const policy = () => ({version:2,enabled:true,runtimes:{codex:identity(1),claude:identity(2)}});
export const pr = {number:7,id:74,node_id:'PR_demo',state:'open',merged:false,draft:true,
  base:{ref:'main',repo:REPO},head:{ref:HEAD,sha:SHA,repo:REPO}};
export const association = {number:7,id:74,base:{ref:'main',repo:{id:42}},head:{ref:HEAD,sha:SHA,repo:{id:42}}};
export const RUN_CREATED_AT = '2026-11-01T12:00:00Z';
export const RUN_SINCE = '2026-11-01T11:59:59Z';
export const run = {created_at:RUN_CREATED_AT,id:456,workflow_id:12,run_number:8,run_attempt:1,event:'pull_request',head_sha:SHA,head_branch:HEAD,
  repository:REPO,head_repository:REPO,pull_requests:[association],status:'completed',conclusion:'success'};
export const gqlPull = {id:'PR_demo',number:7,state:'OPEN',merged:false,isDraft:true,headRefOid:SHA,headRefName:HEAD,baseRefName:'main',
  repository:{id:'R_demo'},headRepository:{id:'R_demo'}};
export const timeline = (nodes:unknown[]=[]) => ({nodes,pageInfo:{hasNextPage:false}});
export const baseChange = (id:string, createdAt:string, __typename='BaseRefChangedEvent') => ({__typename,id,createdAt});
export const rollup = {state:'SUCCESS',contexts:{totalCount:27}};
export const request = {operation:'pr.ready',operationId:'16a5f30f-1c0b-40d4-8f20-ded0c4b67f9e',repository:REPO.full_name,prNumber:7,sha:SHA};

export function fixture(t:TestContext, runtime:Exclude<Runtime,'qwen'>='codex', configured=policy(), sha=SHA) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-github-broker-ready-test-'));
  const root = path.join(temp, '.hermes', 'github-broker');
  roots.add(root);
  t.after(() => {
    roots.delete(root);
    assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
    assert.match(path.basename(temp), /^hermes-github-broker-ready-test-[A-Za-z0-9]+$/);
    fs.rmSync(temp,{recursive:true});
  });
  for (const folder of ['keys','receipts']) fs.mkdirSync(path.join(root,folder),{recursive:true,mode:0o700});
  for (const id of Object.values(configured.runtimes)) {
    const pem = keys[id.appId-1].privateKey.export({type:'pkcs8',format:'pem'});
    fs.writeFileSync(path.join(root,'keys',id.keyRef),pem,{mode:0o600});
  }
  fs.writeFileSync(path.join(root,'policy.json'), JSON.stringify(configured), {mode:0o600});

  const r = policy().runtimes[runtime], prefix = `/repos/${REPO.full_name}`;
  const privateRepo = configured.runtimes[runtime].repositories[0]?.private === true;
  const initial = {...pr,head:{...pr.head,sha}}, graph = {...gqlPull,headRefOid:sha};
  const workflow = {...run,head_sha:sha,pull_requests:[{...association,head:{...association.head,sha}}]};
  const state = {
    pulls:0, writes:0, reads:0, auths:0, actions:0, draft:true, tokenRequest:undefined as {permissions:Record<string,string>}|undefined,
    checkVariables:[] as unknown[], hasFailingStatus:false,
    initial:initial as unknown, initialStatus:200, after:undefined as unknown, runs:(_page:number) => ({workflow_runs:[workflow],total_count:1}) as unknown,
    read: {data:{node:{...graph,timelineItems:timeline(),commits:{nodes:[{commit:{oid:sha,statusCheckRollup:rollup}}]}}}} as unknown,
    beforeMutation: undefined as unknown,
    reply:(clientMutationId:unknown):unknown => ({data:{markPullRequestReadyForReview:{clientMutationId,pullRequest:{...graph,isDraft:false}}}}),
  };
  const json = (data:unknown) => Response.json(data);
  const fetcher:typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    assert.equal(target.origin,'https://api.github.com');
    assert.equal(init?.redirect,'error');
    const endpoint = target.pathname;
    if (endpoint === '/app') {
      state.auths++;
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      const [header,claims,sig] = auth.slice('Bearer '.length).split('.');
      assert.equal(JSON.parse(Buffer.from(claims,'base64url').toString()).iss,r.clientId);
      assert(verifySignature('RSA-SHA256',Buffer.from(`${header}.${claims}`),keys[r.appId-1].publicKey,Buffer.from(sig,'base64url')));
      return json({id:r.appId,client_id:r.clientId,slug:r.botLogin.split('[')[0],permissions:PERMS});
    }
    if (endpoint === `${prefix}/installation`) return json({id:r.installationId,app_id:r.appId,suspended_at:null,permissions:PERMS});
    if (endpoint === `/app/installations/${r.installationId}/access_tokens`) {
      state.tokenRequest = JSON.parse(String(init?.body));
      return json({token:`synthetic-token-${state.auths}`,permissions:state.tokenRequest?.permissions,expires_at:'2030-01-01T00:00:00Z'});
    }
    if (endpoint === `/users/${encodeURIComponent(r.botLogin)}`) return json({id:r.botId,login:r.botLogin,type:'Bot'});
    if (endpoint === prefix) return json({...REPO,private:privateRepo});
    if (endpoint === `${prefix}/pulls/7`) {
      assert.equal(init?.method,'GET');
      state.pulls++;
      if (state.draft && state.initialStatus!==200) return new Response(null,{status:state.initialStatus});
      return json(state.draft ? state.initial : state.after ?? {...initial,draft:false});
    }
    if (endpoint === `${prefix}/actions/workflows/12/runs`) {
      assert.equal(init?.method,'GET');
      assert.equal(target.searchParams.get('event'),'pull_request');
      assert.equal(target.searchParams.get('head_sha'),sha);
      assert.equal(target.searchParams.get('per_page'),'25');
      assert.equal(target.searchParams.has('status'),false);
      state.actions++;
      const runs = state.runs(Number(target.searchParams.get('page')));
      return runs instanceof Response ? runs : json(runs);
    }
    if (endpoint === '/graphql') {
      assert.equal(init?.method,'POST');
      assert.equal(target.search,'');
      const body = JSON.parse(String(init?.body));
      if (body.query.startsWith('query ')) {
        assert.equal(body.variables.pullRequestId,'PR_demo');
        assert.match(body.query,/statusCheckRollup/);
        state.checkVariables.push(body.variables);
        state.reads++;
        // The recheck before the mutation may also be a whole provider response, such as an HTTP refusal.
        if (state.reads===2 && state.beforeMutation instanceof Response) return state.beforeMutation;
        const answer = structuredClone(state.reads===2 ? state.beforeMutation ?? state.read : state.read) as {
          data?:{node?:{timelineItems?:unknown; commits?:{nodes:[{commit:{statusCheckRollup:unknown}}]}}}
        };
        if (answer.data?.node && !body.query.includes('timelineItems')) delete answer.data.node.timelineItems;
        if (state.hasFailingStatus && answer.data?.node?.commits) {
          // The installation token scopes control which contexts the GraphQL rollup sees.
          const permissions = state.tokenRequest?.permissions;
          const visible = [
            {type:'CheckRun',state:'SUCCESS',visible:permissions?.checks === 'read'},
            {type:'StatusContext',state:'FAILURE',visible:permissions?.statuses === 'read'},
          ].filter(context => context.visible);
          answer.data.node.commits.nodes[0].commit.statusCheckRollup = {
            state:visible.some(context => context.state === 'FAILURE') ? 'FAILURE' : 'SUCCESS',
            contexts:{totalCount:visible.length},
          };
        }
        return json(answer);
      }
      assert.match(body.query,/^mutation .*markPullRequestReadyForReview/s);
      assert.deepEqual(body.variables,{pullRequestId:'PR_demo',clientMutationId:request.operationId});
      state.writes++;
      state.draft = false;
      const answer = state.reply(body.variables.clientMutationId);
      // A reply may be a whole provider response, such as an HTTP refusal.
      return answer instanceof Response ? answer : json(answer);
    }
    assert.fail(`Unexpected provider request: ${init?.method} ${endpoint}`);
  };
  const guarded = enforcePrivatePermissions(fetcher,REPO.full_name,()=>privateRepo);
  const send = (value:unknown={...request,sha}, selected=runtime) => execute(selected,JSON.stringify(value),{root,fetch:guarded,now:()=>1700000000000});
  const receiptDir = path.join(root,'receipts');
  const receiptPaths = () => fs.readdirSync(receiptDir).filter(name=>name.endsWith('.json')).map(name=>path.join(receiptDir,name));
  const receipts = () => receiptPaths().map(file=>JSON.parse(fs.readFileSync(file,'utf8')));
  const editReceipt = (edit:(receipt:Record<string,unknown>)=>void) => {
    const paths = receiptPaths();
    assert.equal(paths.length,1);
    const receipt = receipts()[0];
    edit(receipt);
    fs.writeFileSync(paths[0],JSON.stringify(receipt));
  };
  const verify = () => send({operation:'verify',repository:REPO.full_name,operationId:request.operationId});
  return {state, send, receipts, editReceipt, verify};
}
