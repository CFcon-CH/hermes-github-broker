import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { validatePolicy } from './config.mts';

const entry = (name:string, id:number) => ({slug:`example/${name}`,id,private:true});
const actor = {appId:11, clientId:'synthetic', botId:33, botLogin:'synthetic[bot]', installationId:44,
  keyRef:'synthetic.pem', operations:['issue.create','token.read']};
const policy = (...repositories:unknown[]) => ({version:2,enabled:true,runtimes:{claude:{...actor,repositories}}});
const request = (operation:'identity'|'pr.merge'|'tag.create', repository:string) => ({operation,repository,operationId:randomUUID()} as const);
const identity = (repository:string) => request('identity',repository);
const read = {operation:'token.read' as const, operationId:randomUUID()};

test('an explicit private entry is admitted whatever the repository name; an unlisted private repository is not', () => {
  const named = entry('hermes-widget',1), other = entry('other-widget',2);
  const p = policy(named,other);
  for (const r of [named,other]) assert.equal(validatePolicy(p,'claude',identity(r.slug)).repositories.find(e => e.slug === r.slug)?.private,true);
  for (const slug of ['example/hermes-unlisted','example/unlisted','other/other-widget'])
    assert.throws(() => validatePolicy(p,'claude',identity(slug)), {message:'policy-invalid'}, slug);
  assert.deepEqual(validatePolicy(p,'claude',read).repositories,[named,other]);
  assert.deepEqual(validatePolicy(policy(other),'claude',read).repositories,[other]);
});

test('private scope has no wildcard and keeps the literal opt-in', () => {
  for (const slug of ['example/*','*/*','example/other-*'])
    assert.throws(() => validatePolicy(policy({slug,id:3,private:true}),'claude',read), {message:'policy-invalid'}, slug);
  assert.throws(() => validatePolicy(policy({slug:'example/widget',id:3,private:false}),'claude',read), {message:'policy-invalid'});
});

// Regression: 2e86d02 refused every private entry outside a hermes- name, which broke this one.
const ARCHIVER = 'CFcon-CH/jira-archiver-pro';
const hostPolicy = {version:2, enabled:true, runtimes:{
  claude:{appId:101, clientId:'claude-app', botId:201, botLogin:'claude-app[bot]', installationId:301, keyRef:'claude.pem',
    operations:['issue.create','branch.push','pr.create','pr.merge','tag.create','token.read'],
    repositories:[{slug:'example/hermes-project',id:7,private:true},{slug:ARCHIVER,id:8,private:true,merge:{method:'rebase'},tag:{pattern:'semver'}}]},
  codex:{appId:102, clientId:'codex-app', botId:202, botLogin:'codex-app[bot]', installationId:302, keyRef:'codex.pem',
    operations:['issue.create','branch.push','pr.create','tag.create','token.read'],
    repositories:[{slug:ARCHIVER,id:8,private:true,tag:{pattern:'semver'}}]}}};

test('a private non-hermes repository listed for claude and codex loads, answers identity and keeps its opt-ins', () => {
  for (const runtime of ['claude','codex'] as const) {
    const id = validatePolicy(hostPolicy,runtime,identity(ARCHIVER));
    assert.deepEqual(id.repositories.find(r => r.slug === ARCHIVER)?.private,true, runtime);
    assert.ok(validatePolicy(hostPolicy,runtime,request('tag.create',ARCHIVER)), runtime);
    assert.ok(validatePolicy(hostPolicy,runtime,read).repositories.some(r => r.slug === ARCHIVER), runtime);
    assert.throws(() => validatePolicy(hostPolicy,runtime,identity('CFcon-CH/unlisted-private')), {message:'policy-invalid'}, runtime);
  }
  assert.deepEqual(validatePolicy(hostPolicy,'claude',request('pr.merge',ARCHIVER)).repositories[1].merge,{method:'rebase'});
  assert.throws(() => validatePolicy(hostPolicy,'codex',request('pr.merge',ARCHIVER)), {message:'policy-invalid'});
});

test('a policy in the format broker 53c7f92 wrote still loads', () => {
  // 53c7f92 knew no merge.kanban and still let codex hold a merge opt-in; both load, only claude merges.
  const legacy = structuredClone(hostPolicy) as Record<string,any>;
  legacy.runtimes.codex.operations.push('pr.merge');
  legacy.runtimes.codex.repositories[0].merge = {method:'squash'};
  for (const runtime of ['claude','codex'] as const) assert.ok(validatePolicy(legacy,runtime,identity(ARCHIVER)));
  assert.ok(validatePolicy(legacy,'claude',request('pr.merge',ARCHIVER)));
  assert.throws(() => validatePolicy(legacy,'codex',request('pr.merge',ARCHIVER)), {message:'policy-invalid'});
  const v1 = {version:1, enabled:true, runtimes:{claude:{...actor, operations:['issue.create'], repositories:[{slug:ARCHIVER,id:8,private:true,moduleLabels:['archive']}]}}};
  assert.equal(validatePolicy(v1,'claude',{operation:'issue.create',repository:ARCHIVER,operationId:randomUUID()} as never).repositories[0].private,true);
  assert.throws(() => validatePolicy(v1,'claude',identity(ARCHIVER)), {message:'policy-invalid'});
});
