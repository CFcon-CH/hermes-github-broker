import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { execute } from './broker.mts';
import { brokerRoot, fakeGithub, stubWindowsAcl } from './flow.fixture.mts';
import { enforcePrivatePermissions } from './private-permissions.fixture.mts';
import { ReceiptStore } from './receipt.mts';

stubWindowsAcl();
export const repository = 'example/hermes-project', tag = 'v2.4.0-rc.1', ref = `refs/tags/${tag}`;
const repo = `/repos/${repository}`;
export function tagFlow(t:TestContext, {size=40, privateRepo=false, operation=true, optIn=true, policy={pattern:'semver'}}:{
  size?:number; privateRepo?:boolean; operation?:boolean; optIn?:boolean; policy?:unknown;
}={}) {
  const sha = 'a'.repeat(size), tip = 'b'.repeat(size), operationId = randomUUID();
  const root = brokerRoot(t,'codex',p=>{
    const runtime = p.runtimes.codex;
    if (operation) runtime.operations.push('tag.create');
    runtime.repositories[0].slug = repository;
    if (optIn) runtime.repositories[0].tag = policy;
    if (privateRepo) runtime.repositories[0].private = true;
  });
  const api = fakeGithub('codex',()=>tip,repository);
  api.control.privateRepo = privateRepo;
  const refAnswer = {ref,object:{type:'commit',sha}};
  const state = {defaultBranch:'main' as unknown,head:{ref:'refs/heads/main',object:{type:'commit',sha:tip}} as unknown,
    comparison:{status:'behind',ahead_by:0,behind_by:300,base_commit:{sha:tip},merge_base_commit:{sha}} as Record<string,unknown>,
    current:null as unknown, answer:'ok' as 'ok'|'race'|'lost'|'forbid'|'noop', raceTarget:refAnswer as unknown};
  const calls:string[] = [];
  const store = new ReceiptStore(root,'codex',12,repository,operationId,false);
  const fetcher = enforcePrivatePermissions(async (input,init)=>{
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    calls.push(`${method} ${url.pathname}${url.search}`);
    if (url.pathname === `${repo}/git/ref/heads/main`) return Response.json(state.head);
    if ([tip,sha].some(base=>url.pathname === `${repo}/compare/${base}...${sha}`)) {
      assert.equal(url.search,'?per_page=1&page=2');
      return Response.json(state.comparison);
    }
    if (url.pathname === `${repo}/git/ref/tags/${tag}`) {
      return Response.json(state.current,{status:state.current === null ? 404 : 200});
    }
    if (method === 'POST' && url.pathname === `${repo}/git/refs`) {
      assert.deepEqual(JSON.parse(String(init?.body)),{ref,sha});
      const intent = store.read();
      assert.equal(intent?.status,'pending');
      assert.equal(Reflect.get(intent!,'tag'),tag);
      assert.equal(intent?.sha,sha);
      if (state.answer === 'forbid') return Response.json({message:'not for receipts'},{status:403});
      if (state.answer === 'noop') return Response.json(refAnswer,{status:201});
      state.current = state.answer === 'race' ? state.raceTarget : refAnswer;
      if (state.answer === 'lost') throw new Error('synthetic lost answer');
      return Response.json(state.current,{status:state.answer === 'race' ? 422 : 201});
    }
    if (url.pathname === repo) {
      const target = await api.fetch(input,init);
      const metadata = await target.json() as Record<string,unknown>;
      return Response.json({...metadata,default_branch:state.defaultBranch},{status:target.status});
    }
    return api.fetch(input,init);
  },repository,()=>privateRepo);
  const send = (override:Record<string,unknown>) => execute('codex',JSON.stringify({repository,operationId,...override}),{root,fetch:fetcher});
  const create = (override:Record<string,unknown>={}) => send({operation:'tag.create',tag,sha,...override});
  const verify = () => send({operation:'verify'});
  const posts = () => calls.filter(c=>c === `POST ${repo}/git/refs`);
  const scopes = () => api.calls.filter(c=>c.url.endsWith('/access_tokens')).map(c=>c.body.permissions);
  return {sha,tip,state,calls,store,create,verify,posts,scopes,refAnswer};
}
