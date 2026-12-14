import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { boundaryBrokerRoot } from './boundaries.fixture.mts';
import { protectedDirectory, readProtected, readProtectedSync } from './key-access.mts';
import { matchesFields, ReceiptStore, type Receipt } from './receipt.mts';

test('protected reads accept an exact byte limit and refuse invalid names, size and file types', async t => {
  const root = boundaryBrokerRoot(t);
  const directory = path.join(root, 'keys');
  const name = 'fixture.bin';
  const file = path.join(directory, name);
  const bytes = Buffer.from([0x14, 0x00, 0xff, 0x22]);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  fs.writeFileSync(path.join(directory, 'empty.bin'), '', { mode: 0o600 });
  fs.mkdirSync(path.join(directory, 'nested'), { mode: 0o700 });
  const denied = { code: 'key-access-denied' };
  protectedDirectory(directory, root);
  assert.deepEqual(readProtectedSync(directory, name, bytes.length, root), bytes);
  assert.deepEqual(await readProtected(directory, name, bytes.length, root), bytes);
  assert.throws(() => protectedDirectory(file, root), denied);
  assert.throws(() => readProtectedSync(directory, name, bytes.length - 1, root), denied);
  for (const entry of ['.', '..', '../fixture.bin', 'nested', 'empty.bin', 'missing.bin']) {
    assert.throws(() => readProtectedSync(directory, entry, bytes.length, root), denied, entry);
  }
});

test('protected reads reject incomplete bytes and close the opened descriptor', t => {
  const root = boundaryBrokerRoot(t);
  const directory = path.join(root, 'keys');
  const name = 'fixture.bin';
  fs.writeFileSync(path.join(directory, name), 'abcd', { mode: 0o600 });
  let opened: number | undefined;
  const read = t.mock.method(fs, 'readSync', (fd: number) => { opened = fd; return 3; });
  const close = t.mock.method(fs, 'closeSync');
  assert.throws(() => readProtectedSync(directory, name, 4, root), { code: 'key-access-denied' });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(typeof opened, 'number');
  assert.deepEqual(close.mock.calls.map(call => call.arguments), [[opened]]);
});

const digest = 'a'.repeat(64);
const sha = 'b'.repeat(40);
const requestId = '16a5f30f-1c0b-40d4-8f20-ded0c4b67f9e';
const repository = 'example/project';
const ready: Receipt = {
  version: 2, kind: 'pull', operation: 'pr.ready', status: 'verified', digest, fieldHashes: {},
  prNumber: 7, targetId: 74, branch: 'topic/synthetic', base: 'main', nodeId: 'PR_demo', sha,
  runCreatedAt: '2026-11-01T12:00:00Z', readyConfirmed: true,
};

test('receipt reader requires matching version, operation, target and state', t => {
  const root = boundaryBrokerRoot(t);
  const store = new ReceiptStore(root, 'codex', 1, repository, requestId);
  assert.equal(store.read(), undefined);
  const issue = { version: 1, operation: 'issue.create', status: 'known', digest, fieldHashes: {}, issueNumber: 2, targetId: 42 } as const;
  const branch = {
    version: 2, kind: 'branch', operation: 'branch.delete', status: 'verified', digest, fieldHashes: {},
    branch: 'topic/synthetic', sha, prNumber: 7, result: 'absent',
  } as const;
  const run = { version: 2, kind: 'run', operation: 'run.rerun', status: 'known', digest, fieldHashes: {}, runId: 2, attempt: 1 } as const;
  const push = { version: 2, kind: 'push', operation: 'branch.push', status: 'verified', digest, fieldHashes: {}, branch: 'topic/synthetic', sha } as const;
  for (const receipt of [issue, branch, run, push, ready, { ...ready, status: 'pending', readyConfirmed: undefined }] as const) {
    store.write(receipt);
    assert.deepEqual(store.read(), JSON.parse(JSON.stringify(receipt)));
  }
  const invalid = [
    { ...issue, operation: 'pr.create' }, { ...issue, targetId: 0 }, { ...issue, issueNumber: undefined },
    { ...branch, result: 'unknown' }, { ...branch, branch: '' }, { ...branch, prNumber: undefined },
    { ...run, attempt: 0 }, { ...run, runId: undefined }, { ...push, sha: 'short' },
    { ...ready, version: 3 }, { ...ready, kind: 'run' }, { ...ready, sha: undefined },
    { ...ready, runCreatedAt: '2026-02-30T12:00:00Z' }, { ...ready, status: 'pending' },
    { ...ready, readyConfirmed: undefined }, { ...ready, digest: 'short' },
    { ...ready, fieldHashes: { title: 17 } }, { ...ready, fieldHashes: { title: 'short' } },
    // A one-element array coerces to its element as a string; each must still be refused.
    { ...issue, operation: ['issue.create'] }, { ...push, operation: ['branch.push'] }, { ...push, status: ['verified'] },
    { ...push, digest: [digest] }, { ...push, sha: [sha] }, { ...ready, sha: [sha] }, { ...ready, fieldHashes: { title: [digest] } },
  ];
  for (const receipt of invalid) {
    fs.writeFileSync(store.file, JSON.stringify(receipt));
    assert.throws(() => store.read(), { code: 'receipt-invalid' }, JSON.stringify(receipt));
  }
});

test('a failed receipt replacement preserves the stored bytes and removes the temporary file before retry', t => {
  const store = new ReceiptStore(boundaryBrokerRoot(t), 'codex', 1, repository, requestId);
  store.write(ready);
  const old = fs.readFileSync(store.file);
  const replacement: Receipt = { ...ready, status: 'known' };
  const rename = fs.renameSync;
  let staged: { file: string; bytes: Buffer } | undefined;
  const fault = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to !== store.file || typeof from !== 'string' || !from.startsWith(store.file + '.') || !from.endsWith('.tmp')) {
      return rename(from, to);
    }
    staged = { file: from, bytes: fs.readFileSync(from) };
    throw Object.assign(new Error('synthetic receipt replacement failure'), { code: 'EIO' });
  });
  try {
    assert.throws(() => store.write(replacement), { code: 'receipt-invalid' });
    assert.equal(fault.mock.callCount(), 1);
  } finally {
    fault.mock.restore();
  }
  assert.ok(staged);
  assert.deepEqual(staged.bytes, Buffer.from(JSON.stringify(replacement)));
  assert.equal(fs.existsSync(staged.file), false);
  assert.deepEqual(fs.readdirSync(store.directory), [path.basename(store.file)]);
  assert.deepEqual(fs.readFileSync(store.file), old);
  assert.deepEqual(store.read(), ready);

  store.write(replacement);
  assert.deepEqual(store.read(), replacement);
  assert.deepEqual(fs.readdirSync(store.directory), [path.basename(store.file)]);
});

test('receipt hashes ignore request field and label order while remaining bound to values', t => {
  const store = new ReceiptStore(boundaryBrokerRoot(t), 'codex', 1, repository, requestId);
  const common = { operation: 'pr.create', operationId: requestId, repository } as const;
  const first = store.digest({ ...common, base: 'main', head: 'topic', draft: true });
  assert.equal(store.digest({ ...common, draft: true, head: 'topic', base: 'main' }), first);
  assert.notEqual(store.digest({ ...common, draft: false, head: 'topic', base: 'main' }), first);
  const hashes = store.hashFields({ body: 'body', labels: ['z', 'a'] });
  assert.equal(matchesFields({ body: 'body', labels: [{ name: 'a' }, { name: 'z' }] }, hashes), true);
  assert.equal(matchesFields({ body: 'body', labels: [{ name: 'a' }] }, hashes), false);
  assert.equal(matchesFields({ body: 'body', labels: null }, hashes), false);
});

test('a grant requires the receipt lock, stores only a hash and can be redeemed once', t => {
  const store = new ReceiptStore(boundaryBrokerRoot(t), 'codex', 1, repository, requestId);
  const busy = { code: 'operation-busy' };
  assert.throws(() => store.permit(), busy);
  const release = store.acquire();
  try {
    assert.throws(() => store.acquire(), busy);
    const { nonce, revoke } = store.permit();
    try {
      assert.equal(fs.readFileSync(store.grant, 'utf8'), createHash('sha256').update(nonce).digest('hex'));
      assert.equal(store.redeem(null), false);
      assert.equal(store.redeem(digest === nonce ? sha : digest), false);
      assert.equal(fs.existsSync(store.grant), true);
      assert.equal(store.redeem(nonce), true);
      assert.equal(store.redeem(nonce), false);
    } finally {
      revoke();
    }
  } finally {
    release();
  }
  assert.equal(fs.existsSync(store.lock), false);
  assert.equal(fs.existsSync(store.grant), false);
});
