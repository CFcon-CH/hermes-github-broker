// token.read: one read-only installation token for every policy repository of a
// runtime, opt-in per runtime, no receipt. Synthetic keys, policies and GitHub only.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createHash, randomUUID, verify } from 'node:crypto';
import { run as claude } from './github-claude.mts';
import { run as codex } from './github-codex.mts';
import { run as qwen } from './github-qwen.mts';
import { parseInput, parseRequest } from './contract.mts';
import { validatePolicy } from './config.mts';
import { READ_PERMISSIONS } from './read-token.mts';
import { pair, privateTree } from './flow.fixture.mts';

const SECRET = 'ghs_syntheticReadOnly.0';
const RUNTIMES = ['claude','codex','qwen'] as const;
type Runtime = typeof RUNTIMES[number];
const ENTRY = {claude, codex, qwen};
const REPOS = [{slug:'example/project',id:55},{slug:'example/docs',id:56}];
const identityOf = (i:number) => ({appId:11+i,clientId:`Iv.synthetic${i}`,botId:33+i,botLogin:`synthetic${i}[bot]`,installationId:44+i,keyRef:`synthetic${i}.pem`});
const request = (extra:Record<string,unknown>={}) => JSON.stringify({operationId:randomUUID(),operation:'token.read',...extra});

/** A private broker root with a version 2 policy for every runtime; only `selected` has its key. */
function root(t:TestContext, selected:Runtime, edit:(runtimes:Record<string,any>, policy:Record<string,any>)=>void=()=>{}):string {
  const {root:dir}=privateTree(t,'github-broker-read-');
  fs.mkdirSync(path.join(dir,'keys'),{mode:0o700});
  const runtimes=Object.fromEntries(RUNTIMES.map((runtime,i)=>[runtime,{...identityOf(i),operations:['issue.create','token.read'],repositories:REPOS.map(r=>({...r}))}]));
  const policy:Record<string,any>={version:2,enabled:true,runtimes};edit(runtimes,policy);
  fs.writeFileSync(path.join(dir,'policy.json'),JSON.stringify(policy),{mode:0o600});
  fs.writeFileSync(path.join(dir,'keys',identityOf(RUNTIMES.indexOf(selected)).keyRef),pair.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  return dir;
}

type Call = {method:string; url:string; body:any; auth:string};
/** A fake api.github.com for the three token.read requests; `answer` edits the token answer. */
function github(selected:Runtime, answer:(token:Record<string,any>)=>void=()=>{}, edit:{app?:Record<string,unknown>; installation?:Record<string,unknown>}={}) {
  const i=RUNTIMES.indexOf(selected), id=identityOf(i), calls:Call[]=[];
  const all={actions:'write',checks:'read',contents:'write',issues:'write',metadata:'read',pull_requests:'write',statuses:'read'};
  const fetcher:typeof fetch=async(url,init)=>{
    const endpoint=new URL(String(url)).pathname, method=init?.method??'GET', body=init?.body?JSON.parse(String(init.body)):undefined;
    const auth=(init?.headers as Record<string,string>).Authorization.slice(7);
    calls.push({method,url:endpoint,body,auth});
    const [a,b,c]=auth.split('.');assert.equal(verify('RSA-SHA256',Buffer.from(`${a}.${b}`),pair.publicKey,Buffer.from(c,'base64url')),true);
    if (endpoint==='/app') return Response.json({id:id.appId,client_id:id.clientId,slug:id.botLogin.slice(0,-5),permissions:all,...edit.app});
    if (endpoint===`/app/installations/${id.installationId}` && method==='GET') return Response.json({id:id.installationId,app_id:id.appId,suspended_at:null,permissions:all,...edit.installation});
    if (endpoint===`/app/installations/${id.installationId}/access_tokens` && method==='POST') {
      const token:Record<string,any>={token:SECRET,expires_at:new Date(Date.now()+3600000).toISOString(),permissions:{...body.permissions,metadata:'read'},repository_selection:'selected',
        repositories:body.repository_ids.map((rid:number)=>({id:rid,full_name:REPOS.find(r=>r.id===rid)?.slug,private:false}))};
      answer(token);return Response.json(token,{status:201});
    }
    return Response.json({message:'Not Found'},{status:404});
  };
  return {fetch:fetcher,calls};
}
const files = (dir:string):string[] => fs.readdirSync(dir,{recursive:true}).map(String).sort();

for (const runtime of RUNTIMES) test(`${runtime} entrypoint mints one read-only token for every policy repository and writes nothing`,async(t)=>{
  const dir=root(t,runtime), gh=github(runtime), before=files(dir), operationId=randomUUID();
  const result=await ENTRY[runtime](JSON.stringify({operationId:operationId.toUpperCase(),operation:'token.read'}),{root:dir,fetch:gh.fetch});
  assert.deepEqual(Object.keys(result).sort(),['expiresAt','ok','operation','operationId','policyRevision','repositories','runtime','token']);
  assert.equal(result.policyRevision,createHash('sha256').update(fs.readFileSync(path.join(dir,'policy.json'))).digest('hex'));
  assert.equal(result.ok,true);assert.equal(result.operation,'token.read');assert.equal(result.runtime,runtime);assert.equal(result.operationId,operationId);
  assert.equal(result.token,SECRET);assert.deepEqual(result.repositories,['example/project','example/docs']);
  assert.equal(new Date(String(result.expiresAt)).toISOString(),result.expiresAt);
  assert.deepEqual(gh.calls.map(c=>`${c.method} ${c.url}`),['GET /app',`GET /app/installations/${44+RUNTIMES.indexOf(runtime)}`,`POST /app/installations/${44+RUNTIMES.indexOf(runtime)}/access_tokens`]);
  assert.deepEqual(gh.calls[2].body,{repository_ids:[55,56],permissions:READ_PERMISSIONS});
  // No receipt, lock, grant or any other file: the private tree is unchanged.
  assert.deepEqual(files(dir),before);
});

test('the read permission set is exactly the read-only scopes gh needs',()=>{
  assert.deepEqual(READ_PERMISSIONS,{contents:'read',issues:'read',pull_requests:'read',actions:'read',checks:'read',statuses:'read'});
  assert.ok(Object.values(READ_PERMISSIONS).every(v=>v==='read'));
});

test('token.read is an opt-in: a runtime without it, or a version 1 policy, is refused before any key or network',async(t)=>{
  for (const edit of [
    (r:Record<string,any>)=>{r.claude.operations=['issue.create'];},
    (r:Record<string,any>,p:Record<string,any>)=>{p.version=1;r.claude.operations=['issue.create','token.read'];},
    (r:Record<string,any>)=>{delete r.claude;},
  ]) {
    const dir=root(t,'claude',edit), gh=github('claude');
    assert.deepEqual(await claude(request(),{root:dir,fetch:gh.fetch}),{ok:false,error:'policy-invalid'});
    assert.equal(gh.calls.length,0);
  }
});

test('a policy that names one repository under two slugs, or two repositories under one slug, is refused before any request',async(t)=>{
  for (const extra of [{slug:'example/renamed',id:55},{slug:'example/project',id:57}]) {
    const dir=root(t,'claude',r=>{r.claude.repositories.push(extra);}), gh=github('claude');
    assert.deepEqual(await claude(request(),{root:dir,fetch:gh.fetch}),{ok:false,error:'policy-invalid'},JSON.stringify(extra));
    assert.equal(gh.calls.length,0);
  }
});

test('a policy that repeats a repository mints for it once',async(t)=>{
  const dir=root(t,'claude',r=>{r.claude.repositories.push({slug:'example/project',id:55});}), gh=github('claude');
  const result=await claude(request(),{root:dir,fetch:gh.fetch});
  assert.equal(result.ok,true,JSON.stringify(result));assert.deepEqual(result.repositories,['example/project','example/docs']);
  assert.deepEqual(gh.calls[2].body.repository_ids,[55,56]);
});

test('token.read refuses conflicting visibility policies for the same repository before any request',async(t)=>{
  const dir=root(t,'claude',r=>{r.claude.repositories.push({...REPOS[0],private:true});}), gh=github('claude');
  assert.deepEqual(await claude(request(),{root:dir,fetch:gh.fetch}),{ok:false,error:'policy-invalid'});
  assert.equal(gh.calls.length,0);
});

test('token.read accepts a mixed public and opted-in private repository list',async(t)=>{
  const dir=root(t,'codex',r=>{r.codex.repositories[1].private=true;});
  for (const visibility of ['private',undefined]) {
    const gh=github('codex',token=>Object.assign(token.repositories[1],{private:true,visibility}));
    const result=await codex(request(),{root:dir,fetch:gh.fetch});
    assert.equal(result.ok,true);assert.equal(result.token,SECRET);
    assert.deepEqual(result.repositories,REPOS.map(r=>r.slug));
  }
});

test('token.read refuses a public or internally visible repository in place of an opted-in private one',async(t)=>{
  const dir=root(t,'codex',r=>{r.codex.repositories[1].private=true;});
  for (const reported of [{private:false,visibility:'public'},{private:true,visibility:'public'},{private:true,visibility:'internal'}]) {
    const gh=github('codex',token=>Object.assign(token.repositories[1],reported));
    assert.deepEqual(await codex(request(),{root:dir,fetch:gh.fetch}),{ok:false,error:'auth-refused'});
  }
});

const refusals:[string,(token:Record<string,any>)=>void][] = [
  ['an extra permission',token=>{token.permissions.contents='write';}],
  ['an added scope',token=>{token.permissions.workflows='write';}],
  ['a missing scope',token=>{delete token.permissions.statuses;}],
  ['no named permissions',token=>{delete token.permissions;}],
  ['the whole installation',token=>{token.repository_selection='all';}],
  ['no repository selection',token=>{delete token.repository_selection;}],
  ['no repository list',token=>{delete token.repositories;}],
  ['a repository list that is no array',token=>{token.repositories={id:55};}],
  ['a missing repository',token=>{token.repositories.pop();}],
  ['an extra repository',token=>{token.repositories.push({id:57,full_name:'example/other',private:false});}],
  ['a repeated repository',token=>{token.repositories[1]={...token.repositories[0]};}],
  ['a renamed repository',token=>{token.repositories[0].full_name='example/renamed';}],
  ['a private repository',token=>{token.repositories[1].private=true;}],
  ['a null repository',token=>{token.repositories[0]=null;}],
  ['an unknown repository without a slug',token=>{token.repositories[1]={id:57,private:false};}],
  ['a repository without its slug',token=>{delete token.repositories[1].full_name;}],
  ['a repository listed by slug only',token=>{delete token.repositories[1].id;}],
  ['a repository whose slug differs in case',token=>{token.repositories[0].full_name='Example/Project';}],
  ['a repeated repository in place of another',token=>{token.repositories[1]={...token.repositories[0],full_name:'example/project'};}],
  ['a repository reported internal',token=>{token.repositories[0].visibility='internal';}],
  ['a repository reported private by visibility only',token=>{token.repositories[1].visibility='private';}],
  ['a repository without its private flag',token=>{delete token.repositories[0].private;}],
  ['a repository that is no object',token=>{token.repositories[0]=55;}],
  ['a malformed token',token=>{token.token='ghs bad';}],
  ['an expiring token',token=>{token.expires_at=new Date(Date.now()+1000).toISOString();}],
];
for (const [name,edit] of refusals) test(`token.read refuses ${name} and returns no token`,async(t)=>{
  const dir=root(t,'codex'), gh=github('codex',edit);
  const result=await codex(request(),{root:dir,fetch:gh.fetch});
  assert.deepEqual(result,{ok:false,error:'auth-refused'});
  assert.equal(JSON.stringify(result).includes(SECRET),false);
});

test('token.read refuses an installation or App that is not the policy\'s',async(t)=>{
  for (const edit of [{installation:{suspended_at:'2026-01-01T00:00:00Z'}},{installation:{id:999}},{installation:{app_id:999}},
    {installation:{permissions:{metadata:'read',contents:'read'}}},{app:{id:999}},{app:{permissions:{issues:'write'}}}]) {
    const dir=root(t,'qwen'), gh=github('qwen',()=>{},edit);
    assert.deepEqual(await qwen(request(),{root:dir,fetch:gh.fetch}),{ok:false,error:'auth-refused'},JSON.stringify(edit));
    assert.equal(gh.calls.some(c=>c.url.endsWith('/access_tokens')),false);
  }
});

test('token.read lists a repository that GitHub reports public',async(t)=>{
  const dir=root(t,'claude'), gh=github('claude',token=>{token.repositories[0].visibility='public';});
  assert.equal((await claude(request(),{root:dir,fetch:gh.fetch})).ok,true);
});

test('token.read without the selected key is key-access-denied',async(t)=>{
  const dir=root(t,'claude');fs.rmSync(path.join(dir,'keys','synthetic0.pem'));
  assert.equal((await claude(request(),{root:dir,fetch:github('claude').fetch})).error,'key-access-denied');
});

// GitHub's refusal of the mint (no access, not found, any unexpected answer) drops a cached token in the
// plugin; only a failure that may pass (network, timeout, rate limit, server error) keeps it.
const failures:[string,typeof fetch,string][] = [
  ['HTTP 401',async()=>Response.json({message:'synthetic'},{status:401}),'provider-refused'],
  ['HTTP 403',async()=>Response.json({message:'synthetic'},{status:403}),'provider-refused'],
  ['HTTP 404',async()=>Response.json({message:'synthetic'},{status:404}),'provider-refused'],
  ['HTTP 422',async()=>Response.json({message:'synthetic'},{status:422}),'provider-refused'],
  ['an answer that is no JSON',async()=>new Response('synthetic',{status:200}),'provider-refused'],
  ['HTTP 429',async()=>Response.json({message:'synthetic'},{status:429}),'transport-failed'],
  ['HTTP 500',async()=>Response.json({message:'synthetic'},{status:500}),'transport-failed'],
  ['HTTP 503',async()=>Response.json({message:'synthetic'},{status:503}),'transport-failed'],
  ['a network failure',async()=>{throw new TypeError('synthetic');},'transport-failed'],
];
for (const [name,failing,error] of failures) test(`token.read reports ${name} from GitHub as ${error}`,async(t)=>{
  const dir=root(t,'claude');
  assert.deepEqual(await claude(request(),{root:dir,fetch:failing}),{ok:false,error});
});

test('token.read reports a redirect that native fetch refuses as provider-refused, without following it',async(t)=>{
  const dir=root(t,'claude');
  let followed=0;
  const target=http.createServer((_req,res)=>{followed++;res.end('{}');});
  const origin=http.createServer((_req,res)=>{res.writeHead(302,{location:`http://127.0.0.1:${(target.address() as AddressInfo).port}/`});res.end();});
  await Promise.all([target,origin].map(server=>new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))));
  t.after(()=>{target.close();origin.close();});
  // The real fetch with the broker's own init (redirect:'error'), pointed at a local 302.
  const redirecting:typeof fetch=async(_url,init)=>fetch(`http://127.0.0.1:${(origin.address() as AddressInfo).port}/`,init);
  assert.deepEqual(await claude(request(),{root:dir,fetch:redirecting}),{ok:false,error:'provider-refused'});
  assert.equal(followed,0);
});

test('token.read reports a GitHub request that times out as transport-failed',async(t)=>{
  const dir=root(t,'claude');
  t.mock.timers.enable({apis:['setTimeout']});
  // The transport's 15 s timer is set before the request starts: let it run out while GitHub never answers.
  const hanging:typeof fetch=(_url,init)=>{
    const aborted=new Promise<Response>((_resolve,reject)=>init!.signal!.addEventListener('abort',()=>reject(new DOMException('synthetic','AbortError'))));
    t.mock.timers.tick(15000);
    return aborted;
  };
  assert.deepEqual(await claude(request(),{root:dir,fetch:hanging}),{ok:false,error:'transport-failed'});
});

test('token.read keeps a refusal that is no transport failure',async(t)=>{
  const dir=root(t,'claude'), gh=github('claude',()=>{},{app:{id:999}});
  assert.deepEqual(await claude(request(),{root:dir,fetch:gh.fetch}),{ok:false,error:'auth-refused'});
});

test('token.read takes exactly an operationId; repository requests never parse as token.read',()=>{
  const operationId=randomUUID();
  assert.deepEqual(parseInput(JSON.stringify({operationId,operation:'token.read'})),{operationId,operation:'token.read'});
  for (const bad of [{operationId,operation:'token.read',repository:'example/project'},{operationId,operation:'token.read',token:'x'},
    {operationId:'bad',operation:'token.read'},{operationId:7,operation:'token.read'},{operation:'token.read'}])
    assert.throws(()=>parseInput(JSON.stringify(bad)),{message:'invalid-request'},JSON.stringify(bad));
  assert.throws(()=>parseRequest(JSON.stringify({operationId,operation:'token.read'})),{message:'invalid-request'});
  assert.throws(()=>parseRequest(JSON.stringify({operationId,repository:'example/project',operation:'token.read'})),{message:'invalid-request'});
  assert.equal(parseInput(JSON.stringify({operationId,repository:'example/project',operation:'identity'})).operation,'identity');
});

test('validatePolicy admits token.read only for a runtime that lists it, and keeps its author emails',()=>{
  const runtimes=Object.fromEntries(RUNTIMES.map((runtime,i)=>[runtime,{...identityOf(i),operations:i?['issue.create']:['token.read'],repositories:REPOS}]));
  const read={operationId:randomUUID(),operation:'token.read' as const};
  assert.deepEqual(validatePolicy({version:2,enabled:true,runtimes},'claude',read).authorEmails,['33+synthetic0[bot]@users.noreply.github.com']);
  assert.throws(()=>validatePolicy({version:2,enabled:true,runtimes},'codex',read),{message:'policy-invalid'});
  assert.throws(()=>validatePolicy({version:1,enabled:true,runtimes},'claude',read),{message:'policy-invalid'});
});
