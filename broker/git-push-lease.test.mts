import assert from 'node:assert/strict';
import { test } from 'node:test';
import { email, stubWindowsAcl } from './flow.fixture.mts';
import { g, isolateProcess, pushSetup } from './git-push.fixture.mts';
import { pushHandler } from './git-push.mts';
import type { Context } from './operations.mts';
import type { Receipt } from './receipt.mts';

stubWindowsAcl();
isolateProcess();

const branch = 'feat/x';
const ref = `refs/heads/${branch}`;

test('branch.push cannot mutate without its preflight lease', async () => {
  await assert.rejects(pushHandler.mutate({} as Context, {} as Receipt, () => {}), {message:'target-refused'});
});

for (const change of ['moved', 'deleted', 'created'] as const) {
  test(`branch.push refuses a branch ${change} after the tip lookup`, async t => {
    const { r, push, server, sha: first } = await pushSetup(t, 'codex', {
      beforeBaseRead: r => {
        if (change === 'deleted') g(r.bare, 'update-ref', '-d', ref);
        else g(r.bare, 'update-ref', ref, r.main);
      },
    });
    let sha = first;
    if (change !== 'created') {
      const oldHead = r.commit('.github/workflows/ci.yml', 'maintainer@example.invalid');
      g(r.work, 'push', '-q', r.bare, `${oldHead}:${ref}`);
      sha = r.commit('src/update.txt', email(1));
    }

    const result = await push({sha});
    assert.equal(result.error, 'outcome-unknown', JSON.stringify(result));
    assert.equal(r.remote(branch), change === 'deleted' ? undefined : r.main);
    assert.equal(server.updates, 0);
  });
}

test('branch.push cannot update a ref moved after Git advertises it', async t => {
  const { r, push, server, sha: oldHead } = await pushSetup(t, 'codex', {
    beforeUpdate: r => { g(r.bare, 'update-ref', ref, r.main); },
  });
  g(r.work, 'push', '-q', r.bare, `${oldHead}:${ref}`);
  const sha = r.commit('src/update.txt', email(1));

  assert.equal((await push({sha})).error, 'outcome-unknown');
  assert.equal(r.remote(branch), r.main);
  assert.equal(server.updates, 1);
});
