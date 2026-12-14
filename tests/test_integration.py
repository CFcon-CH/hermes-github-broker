"""End to end: the plugin runs the real broker under Node, with a synthetic OS account home.

The broker takes its root from os.userInfo(), never from HOME, so a test-only Node preload
(passed through NODE_OPTIONS, which the plugin forwards) points it at a temporary home. On
Windows the preload also answers the fixed PowerShell ACL probe, as the broker's own flow
tests do: that is control-flow evidence, not ACL evidence. No key, token or network is used.
"""
import json
import os
import re
import shutil
import subprocess

import pytest

from plugin.runner import invoke

NODE = shutil.which('node')
REPO = 'example/project'
PRELOAD = r"""
import os from 'node:os';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const homedir = process.env.GITHUB_BROKER_TEST_HOME;
os.userInfo = () => ({ username: 'synthetic', uid: -1, gid: -1, shell: null, homedir });
if (process.platform === 'win32') {
  const original = childProcess.spawnSync;
  childProcess.spawnSync = (command, ...rest) => /powershell\.exe$/i.test(String(command))
    ? { status: 0, signal: null, stdout: 'ok', stderr: '', pid: 0, output: [] }
    : Reflect.apply(original, childProcess, [command, ...rest]);
}
syncBuiltinESMExports();
"""


def node_supports_type_stripping() -> bool:
    if not NODE:
        return False
    version = subprocess.run([NODE, '--version'], capture_output=True, text=True, check=False).stdout
    match = re.match(r'v(\d+)\.(\d+)', version)
    major, minor = (int(match[1]), int(match[2])) if match else (0, 0)
    return major > 23 or (major == 23 and minor >= 6) or (major == 22 and minor >= 18)


pytestmark = pytest.mark.skipif(not node_supports_type_stripping(), reason='needs Node ^22.18 or >=23.6 on PATH')


@pytest.fixture
def home(tmp_path, monkeypatch):
    """A private synthetic home and the preload that makes the broker use it."""
    home = tmp_path / 'home'
    home.mkdir(mode=0o700)
    os.chmod(tmp_path, 0o700)
    preload = tmp_path / 'preload.mjs'
    preload.write_text(PRELOAD, encoding='utf-8')
    monkeypatch.setenv('GITHUB_BROKER_TEST_HOME', str(home))
    monkeypatch.setenv('NODE_OPTIONS', f'--import={preload.as_uri()} --disable-warning=ExperimentalWarning')
    return home


def write_policy(home):
    root = home / '.hermes' / 'github-broker'
    (root / 'keys').mkdir(parents=True, mode=0o700)
    for directory in (home / '.hermes', root):
        os.chmod(directory, 0o700)
    claude = {'appId': 1, 'clientId': 'Iv.synthetic', 'botId': 101, 'botLogin': 'synthetic-claude[bot]',
              'installationId': 2, 'keyRef': 'claude.pem', 'operations': ['issue.create'],
              'repositories': [{'slug': REPO, 'id': 3}]}
    policy = root / 'policy.json'
    policy.write_text(json.dumps({'version': 2, 'enabled': True, 'runtimes': {'claude': claude}}), encoding='utf-8')
    os.chmod(policy, 0o600)


def settings(identity):
    values = {'identity': identity, 'node_path': NODE, 'timeout_seconds': 60}
    return lambda key, default=None: values.get(key, default)


def test_identity_runs_the_real_broker(home):
    write_policy(home)
    result = json.loads(invoke('github_identity', {'repository': REPO}, settings('claude')))
    assert result['ok'] is True, result
    assert result['runtime'] == 'claude' and result['operation'] == 'identity' and result['repository'] == REPO
    assert result['name'] == 'synthetic-claude[bot]'
    assert result['email'] == '101+synthetic-claude[bot]@users.noreply.github.com'


def test_a_missing_policy_disables_every_write(home):
    result = json.loads(invoke('github_issue_create', {'repository': REPO, 'title': 'Synthetic'}, settings('codex')))
    assert result == {'ok': False, 'error': 'policy-disabled'}
    assert not (home / '.hermes').exists()


def test_an_identity_without_a_policy_entry_is_refused(home):
    write_policy(home)
    result = json.loads(invoke('github_identity', {'repository': REPO}, settings('qwen')))
    assert result == {'ok': False, 'error': 'policy-invalid'}
