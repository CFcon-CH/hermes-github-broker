import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import { boundaryBrokerRoot } from './boundaries.fixture.mts';
import { checkRange, type Read } from './commit-range.mts';
import { cleanEnv, cleanRepo, gitEnv, helperCommand, pushArgs, pushHandler, remoteSha, trustedGit } from './git-push.mts';
import type { Context } from './operations.mts';
import { ABSENT } from './transport.mts';

const author = 'synthetic-bot@example.invalid';

function tinyHistory(format:'sha1'|'sha256'='sha1') {
  const objects = new Map<string, { type: string; bytes: Buffer }>();
  function object(type: 'commit' | 'tree', bytes: Buffer): string {
    const sha = createHash(format).update(`${type} ${bytes.length}\0`).update(bytes).digest('hex'); // NOSONAR S4790: test fixture names Git objects in the selected format.
    objects.set(sha, { type, bytes });
    return sha;
  }
  const emptyTree = object('tree', Buffer.alloc(0));
  function commit(message: string, parents: string[], email = author, tree = emptyTree): string {
    const ident = `Fixture <${email}> 1700000000 +0000`;
    return object('commit', Buffer.from([
      `tree ${tree}`, ...parents.map(parent => `parent ${parent}`),
      `author ${ident}`, `committer ${ident}`, '', message, '',
    ].join('\n')));
  }
  const base = commit('base', [], 'synthetic-maintainer@example.invalid');
  const tip = commit('topic', [base], author.toUpperCase());
  const read: Read = shas => Buffer.concat(shas.flatMap(sha => {
    const entry = objects.get(sha);
    if (!entry) return [Buffer.from(`${sha} missing\n`)];
    return [Buffer.from(`${sha} ${entry.type} ${entry.bytes.length}\n`), entry.bytes, Buffer.from('\n')];
  }));
  return { base, tip, read, commit, object };
}

test('range verifies synthetic object bytes, accepts a bot fast-forward and rejects a divergent or foreign tip', () => {
  const { base, tip, read, commit } = tinyHistory();
  const options = { sha: tip, base, current: base, emails: [author] };
  checkRange(args => {
    assert.deepEqual(args, ['rev-list', tip, base, base]);
    return [tip, base].join('\n');
  }, read, options);
  const divergent = commit('divergent', [base]);
  assert.throws(() => checkRange(() => [tip, divergent, base].join('\n'), read, { ...options, current: divergent }),
    { code: 'target-refused' });
  const foreign = commit('foreign', [tip], 'foreign@example.invalid');
  assert.throws(() => checkRange(() => [foreign, tip, base].join('\n'), read, { ...options, sha: foreign }),
    { code: 'target-refused' });
});

test('range applies the commit limit only to commits absent from both remote tips', () => {
  const { base, commit, read } = tinyHistory();
  const extend = (parent: string, count: number) => {
    const shas = [parent];
    for (let i = 0; i < count; i++) shas.push(commit(`commit ${i}`, [shas.at(-1)!]));
    return shas;
  };
  const old = extend(base, 257), current = old.at(-1)!;
  const added = extend(current, 257);
  const check = (count: number) => checkRange(() => [...old, ...added.slice(1, count+1)].join('\n'), read,
    {sha: added[count], base, current, emails: [author]});
  check(256);
  assert.throws(() => check(257), {code: 'target-refused'});
});

test('range refuses missing or malformed Git batch answers', () => {
  const { base, tip, read } = tinyHistory();
  const options = { sha: tip, base, emails: [author] };
  const expected = { code: 'target-refused' };
  assert.throws(() => checkRange(() => undefined, () => assert.fail('invalid listing read objects'), options), expected);
  assert.throws(() => checkRange(() => tip, read, options), expected, 'incomplete ancestry');
  const readers: [string, Read][] = [
    ['unavailable', () => undefined],
    ['missing header terminator', () => Buffer.from(tip)],
    ['truncated frame', shas => read(shas)?.subarray(0, -5)],
    ['unexpected trailing bytes', shas => Buffer.concat([read(shas)!, Buffer.from('extra\n')])],
  ];
  for (const [name, reader] of readers) {
    assert.throws(() => checkRange(() => [tip, base].join('\n'), reader, options), expected, name);
  }
});

for (const format of ['sha1','sha256'] as const) test(`range checks ${format} parent and topic trees using the verified object reader`, () => {
  const { base, read, commit, object } = tinyHistory(format);
  const entry = (mode: string, name: string, sha: string) =>
    Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, 'hex')]);
  const subtree = object('tree', Buffer.alloc(0));
  const root = object('tree', entry('40000', '.github', subtree));
  const topic = commit('empty metadata directory', [base], author, root);
  checkRange(() => [topic, base].join('\n'), read, { sha: topic, base, emails: [author] });
  const malformed = object('tree', Buffer.from('100644 incomplete'));
  const invalid = commit('incomplete tree', [topic], author, malformed);
  assert.throws(() => checkRange(() => [invalid, topic, base].join('\n'), read, { sha: invalid, base, emails: [author] }),
    { code: 'target-refused' });
});

test('range refuses a mixed-format parent in an otherwise valid SHA-1 commit', () => {
  const { base, read, commit } = tinyHistory();
  const topic = commit('mixed parent', [base,'f'.repeat(64)]);
  assert.throws(() => checkRange(() => `${topic}\n${base}`, read, {sha:topic,base,emails:[author]}), {code:'target-refused'});
});

test('SHA-256 range rejects mixed rev-list IDs, mismatched batch headers and altered object bytes', () => {
  const { base, tip, read } = tinyHistory('sha256');
  const options = {sha:tip,base,emails:[author]}, refused = {code:'target-refused'}, listed = () => `${tip}\n${base}`;
  assert.throws(() => checkRange(() => `${listed()}\n${'f'.repeat(40)}`, () => assert.fail('mixed listing read objects'), options), refused);
  assert.throws(() => checkRange(listed, shas => Buffer.concat([Buffer.from('f'.repeat(40)),read(shas)!.subarray(64)]), options), refused);
  assert.throws(() => checkRange(listed, shas => {
    const batch = read(shas)!;
    batch[batch.indexOf(10)+1] ^= 1;
    return batch;
  }, options), refused);
});

test('remote ref reads distinguish absent, exact commit and malformed responses without mutation', async () => {
  const branch = 'topic/synthetic';
  const slug = 'example/project';
  const sha = 'a'.repeat(40);
  const exact = { ref: `refs/heads/${branch}`, object: { type: 'commit', sha } };
  let answer: Record<string, unknown> = ABSENT;
  const context = {
    repo: { slug }, token: 'synthetic-token',
    http: async (...args) => {
      assert.deepEqual(args, ['GET', `/repos/${slug}/git/ref/heads/${branch}`, 'synthetic-token', undefined, true]);
      return answer;
    },
  } as Context;
  assert.equal(await remoteSha(context, branch, sha, 'target-refused'), undefined);
  answer = exact;
  assert.equal(await remoteSha(context, branch, sha, 'target-refused'), sha);
  await pushHandler.readback(context, { branch, sha } as Parameters<typeof pushHandler.readback>[1]);
  await assert.rejects(pushHandler.readback(context, { branch, sha: 'b'.repeat(40) } as Parameters<typeof pushHandler.readback>[1]),
    { code: 'verification-failed' });
  for (const invalid of [
    { ...exact, ref: 'refs/heads/other' }, { ...exact, object: null },
    { ...exact, object: { type: 'tag', sha } }, { ...exact, object: { type: 'commit' } },
    { ...exact, object: { type: 'commit', sha: 'short' } },
    { ...exact, object: { type: 'commit', sha: 'a'.repeat(64) } },
  ]) {
    answer = invalid;
    await assert.rejects(remoteSha(context, branch, sha, 'verification-failed'), { code: 'verification-failed' });
  }
});

test('Git commands have explicit process isolation and a single branch refspec', () => {
  const dir = path.join(path.sep, 'synthetic', 'repo with spaces');
  assert.deepEqual(gitEnv({
    Path: 'ignored', git_config_key_0: 'ignored', GIT_TRACE_PACKET: 'ignored', GITHUB_TOKEN: 'ignored',
    SAFE_TEST_VARIABLE: 'preserved', OMITTED: undefined,
  }, 'linux'), {
    SAFE_TEST_VARIABLE: 'preserved', PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never', GIT_NO_REPLACE_OBJECTS: '1',
  });
  const clean = cleanEnv(dir, 'win32');
  assert.equal(clean.HOME, dir);
  assert.equal(clean.GIT_CONFIG_GLOBAL, path.join(dir, 'gitconfig'));
  assert.equal(clean.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(clean.GIT_NO_REPLACE_OBJECTS, '1');
  assert.equal(clean.SystemRoot, 'C:\\Windows');
  assert.equal(cleanEnv(dir, 'linux').SystemRoot, undefined);
  const helper = helperCommand(path.join(dir, 'node'), path.join(dir, 'credential.mts'), 'synthetic-id');
  assert.equal(helper, "!'/synthetic/repo with spaces/node' '/synthetic/repo with spaces/credential.mts' synthetic-id");
  assert.throws(() => helperCommand("invalid'quote", 'credential.mts', 'synthetic-id'), { code: 'target-refused' });
  const args = pushArgs(helper, 'https://service.invalid/repo.git', `${'a'.repeat(40)}:refs/heads/topic/synthetic`);
  assert.deepEqual(args.slice(-4), ['push', '--porcelain', 'https://service.invalid/repo.git', `${'a'.repeat(40)}:refs/heads/topic/synthetic`]);
  assert.ok(args.indexOf('credential.helper=') < args.indexOf(`credential.helper=${helper}`));
  for (const protocol of ['ssh', 'git', 'file']) assert.ok(args.includes(`protocol.${protocol}.allow=never`));
});

test('clean repository borrows object storage and disposes only its own scratch files', (t) => {
  const root = boundaryBrokerRoot(t);
  const worktree = path.join(root, 'session');
  const objects = path.join(worktree, 'objects');
  const stale = path.join(root, 'hermes-github-broker-stale');
  for (const directory of [objects, stale]) fs.mkdirSync(directory, { recursive: true });
  const old = new Date(Date.now() - 11 * 60_000);
  fs.utimesSync(stale, old, old);

  const win = process.platform === 'win32';
  const exe = win ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file: fs.PathLike, options?: fs.StatOptions) => {
    if (file === exe || (!win && file === '/usr/bin')) return { isFile: () => file === exe, uid: 0, mode: 0o755 };
    return Reflect.apply(stat, fs, [file, options]);
  });
  const stub = t.mock.method(childProcess, 'execFileSync', (command: string, args: string[], options: { cwd: string; input?: string }) => {
    assert.equal(command, exe);
    if (args[0] === 'rev-parse') {
      assert.equal(options.cwd, worktree);
      assert.equal(args.at(-1), '--show-object-format');
      return `${worktree}\n${objects}\nsha1\n`;
    }
    assert.deepEqual(args.slice(0, 2), ['--git-dir', options.cwd]);
    assert.equal(path.dirname(options.cwd), root);
    if (args[2] === 'cat-file') {
      assert.equal(options.input, 'synthetic-object\n');
      return Buffer.from('synthetic batch bytes');
    }
    assert.deepEqual(args.slice(2), ['rev-list', 'synthetic-ref']);
    return 'synthetic-object\n';
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  const repo = cleanRepo(worktree, root, 'a'.repeat(40));
  try {
    assert.equal(repo.toplevel, worktree);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.readFileSync(path.join(repo.dir, 'objects', 'info', 'alternates'), 'utf8'), `${objects.split(path.sep).join('/')}\n`);
    const config = fs.readFileSync(path.join(repo.dir, 'config'), 'utf8');
    assert.match(config, /commitGraph = false/);
    assert.match(config, /useBitmaps = false/);
    assert.equal(repo.git(['rev-list', 'synthetic-ref']), 'synthetic-object');
    assert.deepEqual(repo.read(['synthetic-object']), Buffer.from('synthetic batch bytes'));
  } finally {
    repo.dispose();
  }
  assert.equal(fs.existsSync(repo.dir), false);
  assert.equal(fs.existsSync(objects), true);
});

test('trusted Git ignores absent or non-file candidates and refuses an untrusted POSIX owner', () => {
  const checks: fs.PathLike[] = [];
  const inspect = ((file: fs.PathLike) => {
    checks.push(file);
    if (file === '/usr/bin/git') throw new Error('synthetic missing Git');
    return { uid: 1000, mode: 0o755, isFile: () => true };
  }) as typeof fs.statSync;
  assert.throws(() => trustedGit('linux', inspect), { code: 'git-unavailable' });
  assert.deepEqual(checks, ['/usr/bin/git', '/usr/local/bin/git']);
  const windows = (() => ({ isFile: () => false })) as unknown as typeof fs.statSync;
  assert.throws(() => trustedGit('win32', windows), { code: 'git-unavailable' });
});
