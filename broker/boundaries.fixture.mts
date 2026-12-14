import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import type { TestContext } from 'node:test';

import { brokerRoot } from './flow.fixture.mts';

export function boundaryBrokerRoot(t: TestContext): string {
  const root = brokerRoot(t, 'codex');
  if (process.platform === 'win32') {
    // These checks exercise the broker's file behavior. The native Windows
    // ACL response is synthetic and scoped to this test's private fixture.
    const stub = t.mock.method(childProcess, 'spawnSync', (command: string, _args: string[], { input }: { input: string }) => {
      assert.match(command, /\\powershell\.exe$/i);
      assert.ok(input === root || input.startsWith(root + path.sep));
      return { status: 0, signal: null, stdout: 'ok', stderr: '' };
    });
    syncBuiltinESMExports();
    t.after(() => {
      stub.mock.restore();
      syncBuiltinESMExports();
    });
  }
  return root;
}
