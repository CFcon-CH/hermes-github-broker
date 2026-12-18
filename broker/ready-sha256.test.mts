import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, gqlPull, PERMS, policy, pr } from './ready.fixture.mts';
import { transport } from './transport.mts';

const sha = 'a'.repeat(64);

test('private pr.ready verifies with its existing REST and GraphQL scopes', async t => {
  const configured = policy();
  configured.runtimes.codex.repositories[0].private = true;
  const s = fixture(t,'codex',configured,sha);
  const result = await s.send();
  assert.equal(result.status,'verified',JSON.stringify(result));
  assert.deepEqual(s.state.tokenRequest?.permissions,PERMS);
  assert.equal(s.state.actions,1);
  assert.equal(s.state.reads,2);
  assert.equal(s.state.writes,1);
  assert.equal((await s.verify()).status,'verified');
  assert.deepEqual(s.state.tokenRequest?.permissions,PERMS);
  assert.equal(s.state.writes,1);
});

test('pr.ready binds the SHA-256 head across REST, workflow and GraphQL reads', async t => {
  const s = fixture(t, 'codex', undefined, sha);
  const result = await s.send();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.sha, sha);
  assert.equal(s.state.actions, 1);
  assert.equal(s.state.writes, 1);
  assert.equal((await s.verify()).ok, true);
});

test('pr.ready refuses a SHA-1 REST head for a SHA-256 request', async t => {
  const s = fixture(t, 'codex', undefined, sha);
  s.state.initial = pr;
  const result = await s.send();
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, 'unexpected-answer');
  assert.equal(s.state.actions, 0);
});

test('pr.ready refuses a SHA-1 GraphQL head for a SHA-256 request', async t => {
  const s = fixture(t, 'codex', undefined, sha);
  s.state.read = {data:{node:gqlPull}};
  const result = await s.send();
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, 'unexpected-answer');
  assert.equal(s.state.writes, 0);
});

test('workflow runs allowlist accepts only full lowercase SHA-1 or SHA-256 IDs', async () => {
  let calls = 0;
  const http = transport(async () => {calls++; return Response.json({});});
  const runs = (head:string) => http('GET',`/repos/demo/ready/actions/workflows/12/runs?event=pull_request&head_sha=${head}&per_page=25&page=1`,'synthetic');
  for (const head of ['a'.repeat(40),sha]) await runs(head);
  for (const head of ['a'.repeat(41),'a'.repeat(63),'a'.repeat(65),sha.toUpperCase()]) await assert.rejects(runs(head));
  assert.equal(calls, 2);
});