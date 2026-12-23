import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { email, stubWindowsAcl } from './flow.fixture.mts';
import { g, isolateProcess, pushSetup } from './git-push.fixture.mts';

stubWindowsAcl();
isolateProcess();

const topic = 'refs/heads/feat/x';
const workflow = '.github/workflows/ci.yml';
const maintainer = 'synthetic-maintainer@example.invalid';

test('branch.push fast-forwards over an existing maintainer workflow commit', async t => {
  const { r, push, server } = await pushSetup(t, 'codex');
  const oldHead = r.commit(workflow, maintainer);
  g(r.work, 'push', '-q', r.bare, `${oldHead}:${topic}`);
  const sha = r.commit('src/update.txt', email(1));

  const result = await push({sha});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'verified');
  assert.equal(r.remote('feat/x'), sha);
  assert.ok(server.authorized.length > 0);
});

type Repos = Awaited<ReturnType<typeof pushSetup>>['r'];

for (const [name, next] of [
  ['a bot commit modifying workflows', (r: Repos) => r.commit(workflow, email(1))],
  ['a non-bot commit', (r: Repos) => r.commit('src/foreign.txt', maintainer)],
  ['a rewind', (r: Repos) => r.main],
] as const) test(`branch.push refuses ${name} on an existing branch`, async t => {
  const { r, push, server } = await pushSetup(t, 'codex');
  const oldHead = r.commit(workflow, maintainer);
  g(r.work, 'push', '-q', r.bare, `${oldHead}:${topic}`);

  assert.equal((await push({sha: next(r)})).error, 'target-refused');
  assert.equal(r.remote('feat/x'), oldHead);
  assert.equal(server.refused + server.authorized.length, 0);
});

test('branch.push refuses foreign history on a new branch', async t => {
  const { r, push, server } = await pushSetup(t, 'codex');
  r.commit('src/foreign.txt', maintainer);
  const sha = r.commit('src/update.txt', email(1));

  assert.equal((await push({sha})).error, 'target-refused');
  assert.equal(r.remote('feat/x'), undefined);
  assert.equal(server.refused + server.authorized.length, 0);
});

test('branch.push refuses an existing remote tip unavailable in the local checkout', async t => {
  const { r, push, sha, server } = await pushSetup(t, 'codex');
  const other = path.join(r.base, 'other');
  g(r.base, 'clone', '-q', r.bare, other);
  g(other, '-c', 'user.name=synthetic', '-c', `user.email=${maintainer}`,
    'commit', '-q', '--allow-empty', '-m', 'remote-only update');
  g(other, 'push', '-q', r.bare, `HEAD:${topic}`);
  const oldHead = g(other, 'rev-parse', 'HEAD');
  assert.throws(() => g(r.work, 'rev-parse', '--verify', '-q', `${oldHead}^{commit}`));

  const result = await push({sha});
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, 'base-unavailable');
  assert.equal(r.remote('feat/x'), oldHead);
  assert.equal(server.refused + server.authorized.length, 0);
});

test('branch.push names base-unavailable when the checkout lacks the remote default branch tip, and pushes after a fetch', async t => {
  const { r, push, sha, server } = await pushSetup(t, 'codex');
  const other = path.join(r.base, 'other');
  g(r.base, 'clone', '-q', r.bare, other);
  g(other, '-c', 'user.name=synthetic', '-c', `user.email=${maintainer}`,
    'commit', '-q', '--allow-empty', '-m', 'remote-only update');
  g(other, 'push', '-q', r.bare, 'HEAD:refs/heads/main');
  const tip = g(other, 'rev-parse', 'HEAD');
  assert.throws(() => g(r.work, 'cat-file', '-e', tip));

  const result = await push({sha});
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, 'base-unavailable');
  assert.equal(JSON.stringify(result).includes(tip), false);
  assert.equal(r.remote('feat/x'), undefined);
  assert.equal(server.refused + server.authorized.length, 0);

  // Fetching the object alone, without moving any local ref, is enough.
  g(r.work, 'fetch', '-q', r.bare, 'main');
  const retried = await push({sha, operationId: randomUUID()});
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(r.remote('feat/x'), sha);
});

test('branch.push refuses without a reason when the git probe fails although the checkout holds both remote tips', async t => {
  let breaking = true, broke = 0;
  // After the remote tips are read and before they are probed, the broker's clean repository stops being one:
  // git fails there, which says nothing about the objects.
  const { r, root, push, server } = await pushSetup(t, 'codex', {beforeBaseRead: () => {
    if (breaking) for (const name of fs.readdirSync(root).filter(n => n.startsWith('hermes-github-broker-'))) { fs.rmSync(path.join(root, name, 'HEAD'));broke++; }
  }});
  const oldHead = r.commit('src/old.txt', email(1));
  g(r.work, 'push', '-q', r.bare, `${oldHead}:${topic}`);
  const sha = r.commit('src/update.txt', email(1));
  for (const tip of [r.main, oldHead]) assert.equal(g(r.work, 'cat-file', '-t', tip), 'commit');

  const result = await push({sha});
  assert.equal(broke, 1);
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, undefined);
  assert.equal(r.remote('feat/x'), oldHead);
  assert.equal(server.refused + server.authorized.length, 0);

  // The same push with a working probe is admitted: the probe failure alone caused the refusal.
  breaking = false;
  const retried = await push({sha, operationId: randomUUID()});
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(r.remote('feat/x'), sha);
});

test('branch.push refuses without a reason when a remote tip is present in the checkout as a loose object with a corrupted header', async t => {
  const { r, push, sha, server } = await pushSetup(t, 'codex');
  // The remote default branch tip is a loose object of the checkout, which the broker's clean repository borrows.
  const file = path.join(r.work, '.git', 'objects', r.main.slice(0, 2), r.main.slice(2));
  const intact = fs.readFileSync(file);
  assert.equal(g(r.work, 'count-objects', '-v').includes('in-pack: 0'), true);
  fs.rmSync(file);
  fs.writeFileSync(file, zlib.deflateSync(Buffer.from('garbage header without a terminator')));

  // Git answers `<sha> missing` for it and complains only on stderr: the object is present, so no fetch would help.
  const result = await push({sha});
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, undefined);
  assert.equal(r.remote('feat/x'), undefined);
  assert.equal(server.refused + server.authorized.length, 0);

  // The same push with the intact object is admitted: the corruption alone caused the refusal.
  fs.rmSync(file);
  fs.writeFileSync(file, intact);
  const retried = await push({sha, operationId: randomUUID()});
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(r.remote('feat/x'), sha);
});

test('branch.push probes identical default and topic branch tips: admitted when the checkout holds the commit', async t => {
  const { r, push, sha } = await pushSetup(t, 'codex');
  g(r.work, 'push', '-q', r.bare, `${r.main}:${topic}`);
  assert.equal(r.remote('feat/x'), r.remote('main'));

  const result = await push({sha});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(r.remote('feat/x'), sha);
});

test('branch.push probes identical default and topic branch tips: base-unavailable when the checkout lacks the commit', async t => {
  const { r, push, sha, server } = await pushSetup(t, 'codex');
  const other = path.join(r.base, 'other');
  g(r.base, 'clone', '-q', r.bare, other);
  g(other, '-c', 'user.name=synthetic', '-c', `user.email=${maintainer}`,
    'commit', '-q', '--allow-empty', '-m', 'remote-only update');
  g(other, 'push', '-q', r.bare, 'HEAD:refs/heads/main', `HEAD:${topic}`);
  const tip = g(other, 'rev-parse', 'HEAD');
  assert.equal(r.remote('feat/x'), tip);
  assert.equal(r.remote('main'), tip);
  assert.throws(() => g(r.work, 'cat-file', '-e', tip));

  const result = await push({sha});
  assert.equal(result.error, 'target-refused');
  assert.equal(result.reason, 'base-unavailable');
  assert.equal(r.remote('feat/x'), tip);
  assert.equal(server.refused + server.authorized.length, 0);
});

test('branch.push refusals for a foreign commit or a sha unknown to the checkout carry no reason', async t => {
  const { r, push } = await pushSetup(t, 'codex');
  for (const sha of [r.commit('src/foreign.txt', maintainer), 'd'.repeat(40)]) {
    const result = await push({sha, operationId: randomUUID()});
    assert.equal(result.error, 'target-refused');
    assert.equal(result.reason, undefined);
  }
});

test('branch.push excludes default-branch history when a topic merges it', async t => {
  const { r, push, sha: oldHead } = await pushSetup(t, 'codex');
  g(r.work, 'push', '-q', r.bare, `${oldHead}:${topic}`);
  g(r.work, 'switch', '-q', '-c', 'default-update', r.main);
  const defaultHead = r.commit('src/default.txt', maintainer);
  g(r.work, 'push', '-q', r.bare, `${defaultHead}:refs/heads/main`);
  g(r.work, 'switch', '-q', '-c', 'topic', oldHead);
  g(r.work, '-c', 'user.name=synthetic', '-c', `user.email=${email(1)}`,
    'merge', '-q', '--no-edit', defaultHead);
  const sha = g(r.work, 'rev-parse', 'HEAD');

  const result = await push({sha});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(r.remote('feat/x'), sha);
});
