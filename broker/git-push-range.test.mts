import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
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

  assert.equal((await push({sha})).error, 'target-refused');
  assert.equal(r.remote('feat/x'), oldHead);
  assert.equal(server.refused + server.authorized.length, 0);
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
