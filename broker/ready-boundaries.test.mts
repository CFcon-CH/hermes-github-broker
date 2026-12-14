import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { RefusalReason } from './contract.mts';
import { fixture, gqlPull, OTHER, pr, rollup, run, SHA, timeline } from './ready.fixture.mts';

async function refuses(t: TestContext, setup: (state: ReturnType<typeof fixture>['state']) => void, reason: RefusalReason) {
  const f = fixture(t);
  setup(f.state);
  const result = await f.send();
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, reason);
  assert.equal(f.state.writes, 0);
  assert.deepEqual(f.receipts(), []);
  return f.state;
}

test('Ready refuses a workflow total that changes between two complete page responses', async t => {
  const first = Array.from({ length: 25 }, (_, i) => ({ ...run, id: i + 2000, run_number: i + 1 }));
  const state = await refuses(t, state => {
    state.runs = page => page === 1
      ? { total_count: 26, workflow_runs: first }
      : { total_count: 27, workflow_runs: [{ ...run, run_number: 26 }] };
  }, 'workflow-incomplete');
  assert.equal(state.actions, 2);
  assert.equal(state.reads, 0);
});

test('Ready cannot use otherwise matching green workflow evidence from another branch', async t => {
  const state = await refuses(t, state => {
    state.runs = () => ({ total_count: 1, workflow_runs: [{ ...run, head_branch: 'topic/other' }] });
  }, 'workflow-unbound');
  assert.equal(state.actions, 1);
  assert.equal(state.reads, 0);
});

test('Ready rejects a malformed REST head before loading any workflow evidence', async t => {
  const state = await refuses(t, state => { state.initial = { ...pr, head: { ...pr.head, sha: 'short' } }; }, 'unexpected-answer');
  assert.equal(state.actions, 0);
});

const exactCommit = { commit: { oid: SHA, statusCheckRollup: rollup } };
const reads: [string, Record<string, unknown>, RefusalReason][] = [
  ['a malformed GraphQL head', { headRefOid: 'short' }, 'unexpected-answer'],
  ['a missing GraphQL head', { headRefOid: null }, 'unexpected-answer'],
  ['a changed GraphQL draft state', { isDraft: false }, 'pull-not-open-draft'],
  ['a missing commit list', { commits: {} }, 'checks-not-green'],
  ['an empty commit list', { commits: { nodes: [] } }, 'checks-not-green'],
  ['an ambiguous commit list', { commits: { nodes: [exactCommit, exactCommit] } }, 'checks-not-green'],
  ['a different nested commit', { commits: { nodes: [{ commit: { oid: OTHER, statusCheckRollup: rollup } }] } }, 'head-moved'],
];
for (const [name, override, reason] of reads) {
  test(`Ready refuses ${name} before recording an operation`, async t => {
    const state = await refuses(t, state => {
      state.read = { data: { node: { ...gqlPull, commits: { nodes: [exactCommit] }, timelineItems: timeline(), ...override } } };
    }, reason);
    assert.equal(state.reads, 1);
  });
}
