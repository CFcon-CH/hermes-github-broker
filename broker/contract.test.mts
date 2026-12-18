import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
const id = '550e8400-e29b-41d4-a716-446655440000';
test('strict bounded contract refuses overrides and accepts explicit writes', async () => {
  const { parseRequest } = await import('./contract.mts');
  const input = { operationId: id, repository: 'example/project', operation: 'issue.create', title: 'Synthetic', body: 'Test' };
  assert.equal(parseRequest(JSON.stringify(input)).operation, 'issue.create');
  for (const extra of [{ runtime: 'codex' }, { approved: true }, { token: 'canary' }, { url: 'https://example.com' }]) {
    assert.throws(() => parseRequest(JSON.stringify({ ...input, ...extra })));
  }
  for (const bad of [{...input, repository:'../project'}, {...input,title:'x'.repeat(257)}, {...input, body:'x'.repeat(32769)}, {...input, operationId:'bad'}]) assert.throws(() => parseRequest(JSON.stringify(bad)));
});
test('both constant-runtime CLI entrypoints are import safe and default disabled', async () => {
  for (const runtime of ['claude', 'codex']) {
    const { run } = await import(`./github-${runtime}.mts`);
    const result = await run(JSON.stringify({operationId:id, repository:'example/project', operation:'issue.create', title:'Test'}), {root:'/nonexistent-synthetic-broker'});
    assert.deepEqual(result, {ok:false,error:'policy-disabled'});
  }
});
test('labels are optional on issue.create only, bounded and unambiguous', async () => {
  const { parseRequest, payload } = await import('./contract.mts');
  const input = { operationId: id, repository: 'example/project', operation: 'issue.create', title: 'Synthetic' };
  const labels = ['cp:intercom', 'bug'];
  assert.deepEqual(payload(parseRequest(JSON.stringify({ ...input, labels }))), { title: 'Synthetic', labels });
  assert.deepEqual(payload(parseRequest(JSON.stringify(input))), { title: 'Synthetic' });
  for (const bad of [[], 'x', ['a', 'a'], [''], [' a'], ['a,b'], [1], ['x'.repeat(51)], Array.from({ length: 21 }, (_, i) => `l${i}`)]) {
    assert.throws(() => parseRequest(JSON.stringify({ ...input, labels: bad })), /invalid-request/, JSON.stringify(bad));
  }
  assert.equal(parseRequest(JSON.stringify({ ...input, labels: Array.from({ length: 20 }, (_, i) => `l${i}`) })).labels?.length, 20);
  for (const other of [{ operation: 'issue.comment', issueNumber: 7, body: 'x' }, { operation: 'issue.update', issueNumber: 7, title: 'x' }, { operation: 'verify' }]) {
    assert.throws(() => parseRequest(JSON.stringify({ operationId: id, repository: 'example/project', ...other, labels })), /invalid-request/, other.operation);
  }
});
test('pr.merge takes exactly a required prNumber and a lowercase 40-hex sha', async () => {
  const { parseRequest } = await import('./contract.mts');
  const input = { operationId: id, repository: 'example/project', operation: 'pr.merge', prNumber: 7, sha: 'a'.repeat(40) };
  assert.deepEqual(parseRequest(JSON.stringify(input)), input);
  for (const bad of [{ sha: undefined }, { prNumber: undefined }, { sha: 'A'.repeat(40) }, { sha: 'a'.repeat(39) }, { method: 'squash' }, { title: 'x' }]) {
    assert.throws(() => parseRequest(JSON.stringify({ ...input, ...bad })), /invalid-request/, JSON.stringify(bad));
  }
});
test('branch.delete takes exactly a required branch, lowercase 40-hex sha and positive prNumber', async () => {
  const { parseRequest } = await import('./contract.mts');
  const input = { operationId: id, repository: 'example/project', operation: 'branch.delete', branch: 'feat/old', sha: 'a'.repeat(40), prNumber: 7 };
  assert.deepEqual(parseRequest(JSON.stringify(input)), input);
  for (const bad of [{ branch: undefined }, { sha: undefined }, { prNumber: undefined }, { branch: '-x' }, { branch: 'refs/heads/x/' }, { sha: 'A'.repeat(40) }, { prNumber: 0 }, { force: true }]) {
    assert.throws(() => parseRequest(JSON.stringify({ ...input, ...bad })), /invalid-request/, JSON.stringify(bad));
  }
});
test('enum and sha fields take strings only, never a one-element array', async () => {
  const { parseRequest } = await import('./contract.mts');
  const update = { operationId: id, repository: 'example/project', operation: 'issue.update', issueNumber: 7 };
  assert.equal(parseRequest(JSON.stringify({ ...update, state: 'closed', stateReason: 'completed' })).state, 'closed');
  for (const bad of [{ state: ['closed'] }, { stateReason: ['completed'] }, { state: { toString: 'closed' } }]) {
    assert.throws(() => parseRequest(JSON.stringify({ ...update, ...bad })), /invalid-request/, JSON.stringify(bad));
  }
  const merge = { operationId: id, repository: 'example/project', operation: 'pr.merge', prNumber: 7, sha: ['a'.repeat(40)] };
  assert.throws(() => parseRequest(JSON.stringify(merge)), /invalid-request/);
});
test('every SHA-taking request requires exactly 40 or 64 lowercase hex characters', async () => {
  const { parseRequest } = await import('./contract.mts');
  for (const operation of ['pr.merge','pr.ready','branch.push','branch.delete']) {
    const input = {operationId:id, repository:'example/project', operation,
      ...(operation.startsWith('branch.') ? {branch:'feat/x'} : {}),
      ...(operation!=='branch.push' ? {prNumber:7} : {})};
    for (const sha of ['a'.repeat(40),'a'.repeat(64)]) assert.equal(parseRequest(JSON.stringify({...input,sha})).sha,sha);
    for (const sha of ['a'.repeat(41),'a'.repeat(63),'a'.repeat(65),'A'.repeat(64),'a'.repeat(64)+'\n']) {
      assert.throws(()=>parseRequest(JSON.stringify({...input,sha})),{message:'invalid-request'});
    }
  }
});
test('refName admits exactly the branch names of the list the plugin schema is tested against', async () => {
  const { refName } = await import('./contract.mts');
  const { cases } = JSON.parse(fs.readFileSync(new URL('../tests/branch-names.json', import.meta.url), 'utf8')) as { cases: [string, boolean][] };
  for (const [name, expected] of cases) assert.equal(refName(name), expected, name);
  assert.equal(refName('x'.repeat(200)), true);
  assert.equal(refName('x'.repeat(201)), false);
});
test('receipt-codes.json, which the plugin checks receipts against, holds the broker\'s fixed codes', async () => {
  const c = await import('./contract.mts');
  const codes = JSON.parse(fs.readFileSync(new URL('./receipt-codes.json', import.meta.url), 'utf8')) as Record<string, string[]>;
  assert.deepEqual(codes.errors, c.ERROR_CODES);
  assert.deepEqual(codes.reasons, c.REFUSAL_REASONS);
  assert.deepEqual(codes.details, c.DETAILS);
  assert.deepEqual([...codes.errors, ...codes.reasons, ...codes.details, ...codes.causes], c.CAUSES);
  assert.deepEqual(codes.results, c.DELETE_RESULTS);
});
