import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { HEAD, setup as deleteSetup } from './branch-delete.fixture.mts';
import { stubWindowsAcl } from './flow.fixture.mts';
import { isolateProcess, pushSetup, refused } from './git-push.fixture.mts';

stubWindowsAcl();
isolateProcess();

test('branch.push verifies a SHA-256 history and pushes it to a real bare SHA-256 remote', async t => {
  const p = await pushSetup(t, 'claude', {format:'sha256'});
  assert.equal(p.sha.length, 64);
  const result = await p.push();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(p.r.remote(p.request.branch), p.sha);
  assert.equal(p.server.updates, 1);
});

for (const [format, otherLength] of [['sha256',40],['sha1',64]] as const) {
  test(`branch.push refuses a ${otherLength}-hex ID in a ${format} checkout`, async t => {
    const p = await pushSetup(t, 'claude', {format});
    await refused(p, 'a'.repeat(otherLength));
  });
}

test('branch.delete uses a SHA-256 lease against a real bare SHA-256 remote', async t => {
  const d = await deleteSetup(t, 'claude', undefined, {}, 'sha256');
  const sha = d.remote(), id = randomUUID();
  assert.equal(sha?.length, 64);
  const result = await d.remove(id);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result, 'deleted');
  assert.equal(result.sha, sha);
  assert.equal(d.remote(), undefined);
  assert.equal((await d.verify(id)).result, 'deleted');
  assert.equal(d.pushes(), 1);
});

test('branch.delete refuses a saved pull ref with the wrong object format', async t => {
  const d = await deleteSetup(t, 'claude', undefined, {}, 'sha256');
  const sha = d.remote();
  d.api.control.pullRefs.set(80, HEAD);
  const result = await d.remove();
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, 'pull-ref-mismatch');
  assert.equal(d.remote(), sha);
  assert.equal(d.pushes(), 0);
});