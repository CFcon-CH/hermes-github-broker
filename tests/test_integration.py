"""End to end: the plugin runs the real broker under Node, with a synthetic OS account home.

The broker takes its root from os.userInfo(), never from HOME, and the plugin passes Node no
NODE_OPTIONS or any other inherited variable. So each test points broker_dir at its own
directory holding a test-only bootstrap named github-<identity>.mts: it replaces os.userInfo()
with the synthetic home, on Windows answers the fixed PowerShell ACL probe as the broker's own
flow tests do (control-flow evidence, not ACL evidence), and then starts the real entrypoint as
the main module. No key, token or network is used.
"""
import json
import os
import re
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from plugin import read_token, runner
from plugin.runner import DEFAULT_BROKER_DIR, invoke

NODE = shutil.which('node')
REPO = 'example/project'
BOOTSTRAP = r"""
import os from 'node:os';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
const homedir = %(home)s;
os.userInfo = () => ({ username: 'synthetic', uid: -1, gid: -1, shell: null, homedir });
if (process.platform === 'win32') {
  const original = childProcess.spawnSync;
  childProcess.spawnSync = (command, ...rest) => /powershell\.exe$/i.test(String(command))
    ? { status: 0, signal: null, stdout: 'ok', stderr: '', pid: 0, output: [] }
    : Reflect.apply(original, childProcess, [command, ...rest]);
}
syncBuiltinESMExports();
process.argv[1] = %(entry)s;
await import(pathToFileURL(process.argv[1]).href);
"""
# Settings Node or a proxy-aware program would honour; none may reach the broker.
AMBIENT = {
    'NODE_OPTIONS': '--require=/nonexistent/hermes-preload.js', 'NODE_PATH': '/nonexistent', 'NODE_EXTRA_CA_CERTS': '/nonexistent.pem',
    'NODE_TLS_REJECT_UNAUTHORIZED': '0', 'NODE_V8_COVERAGE': '/nonexistent', 'HTTPS_PROXY': 'http://127.0.0.1:9',
    'HTTP_PROXY': 'http://127.0.0.1:9', 'ALL_PROXY': 'http://127.0.0.1:9', 'SSL_CERT_FILE': '/nonexistent.pem',
    'GH_TOKEN': 'ambient', 'GITHUB_TOKEN': 'ambient', 'GIT_CONFIG_PARAMETERS': "'http.extraHeader=x'",
}


def node_supports_type_stripping() -> bool:
    if not NODE:
        return False
    version = subprocess.run([NODE, '--version'], capture_output=True, text=True, check=False).stdout
    match = re.match(r'v(\d+)\.(\d+)', version)
    major, minor = (int(match[1]), int(match[2])) if match else (0, 0)
    return major > 23 or (major == 23 and minor >= 6) or (major == 22 and minor >= 18)


pytestmark = pytest.mark.skipif(not node_supports_type_stripping(), reason='needs Node ^22.18 or >=23.6 on PATH')


@pytest.fixture
def home(tmp_path):
    """A private synthetic home and a broker directory whose entrypoints start the real broker in it."""
    home = tmp_path / 'home'
    home.mkdir(mode=0o700)
    os.chmod(tmp_path, 0o700)
    bootstrap = tmp_path / 'bootstrap'
    bootstrap.mkdir()
    for identity in ('claude', 'codex', 'qwen'):
        entry = str(DEFAULT_BROKER_DIR / f'github-{identity}.mts')
        source = BOOTSTRAP % {'home': json.dumps(str(home)), 'entry': json.dumps(entry)}
        (bootstrap / f'github-{identity}.mts').write_text(source, encoding='utf-8')
    return SimpleNamespace(path=home, broker_dir=str(bootstrap))


def write_policy(home, operations=('issue.create',)):
    root = home / '.hermes' / 'github-broker'
    (root / 'keys').mkdir(parents=True, mode=0o700, exist_ok=True)
    for directory in (home / '.hermes', root):
        os.chmod(directory, 0o700)
    claude = {'appId': 1, 'clientId': 'Iv.synthetic', 'botId': 101, 'botLogin': 'synthetic-claude[bot]',
              'installationId': 2, 'keyRef': 'claude.pem', 'operations': list(operations),
              'repositories': [{'slug': REPO, 'id': 3}]}
    policy = root / 'policy.json'
    policy.write_text(json.dumps({'version': 2, 'enabled': True, 'runtimes': {'claude': claude}}), encoding='utf-8')
    os.chmod(policy, 0o600)


def settings(identity, broker_dir):
    values = {'identity': identity, 'node_path': NODE, 'broker_dir': broker_dir, 'timeout_seconds': 60}
    return lambda key, default=None: values.get(key, default)


@pytest.fixture
def ambient(monkeypatch):
    for key, value in AMBIENT.items():
        monkeypatch.setenv(key, value)


def test_identity_runs_the_real_broker_without_the_ambient_environment(home, ambient):
    write_policy(home.path)
    result = json.loads(invoke('github_identity', {'repository': REPO}, settings('claude', home.broker_dir)))
    assert result['ok'] is True, result
    assert result['runtime'] == 'claude' and result['operation'] == 'identity' and result['repository'] == REPO
    assert result['name'] == 'synthetic-claude[bot]'
    assert result['email'] == '101+synthetic-claude[bot]@users.noreply.github.com'


def test_a_missing_policy_disables_every_write(home):
    result = json.loads(invoke('github_issue_create', {'repository': REPO, 'title': 'Synthetic'}, settings('codex', home.broker_dir)))
    assert result == {'ok': False, 'error': 'policy-disabled'}
    assert not (home.path / '.hermes').exists()


def test_an_identity_without_a_policy_entry_is_refused(home):
    write_policy(home.path)
    result = json.loads(invoke('github_identity', {'repository': REPO}, settings('qwen', home.broker_dir)))
    assert result == {'ok': False, 'error': 'policy-invalid'}


def test_node_sees_only_the_constructed_environment(tmp_path, ambient):
    """A stand-in entrypoint reports the variable names its Node process sees, in a public field."""
    script = tmp_path / 'github-claude.mts'
    script.write_text(
        "let input = ''; for await (const chunk of process.stdin) input += chunk;\n"
        "const { operationId, repository } = JSON.parse(input);\n"
        "const name = JSON.stringify(Object.keys(process.env).sort());\n"
        "process.stdout.write(JSON.stringify({ ok: true, operationId, runtime: 'claude', repository, operation: 'identity',"
        " name, email: 'synthetic@example.com', bot: 'synthetic[bot]' }));\n",
        encoding='utf-8')
    result = json.loads(invoke('github_identity', {'repository': REPO}, settings('claude', str(tmp_path))))
    assert result['ok'] is True, result
    expected = ['SystemRoot', 'WINDIR'] if os.name == 'nt' else []
    assert json.loads(result['name']) == expected


def token_read(broker_dir):
    """The real broker's answer to the plugin's token.read request."""
    argv, directory = runner.broker_argv('claude', NODE, broker_dir)
    request = {'operationId': '550e8400-e29b-41d4-a716-446655440000', 'operation': 'token.read'}
    code, stdout = runner.run_child(argv, json.dumps(request).encode(), str(directory), 60)
    return code, json.loads(stdout)


def test_token_read_is_refused_without_the_opt_in_and_reads_the_key_with_it(home, ambient):
    write_policy(home.path)
    assert token_read(home.broker_dir) == (1, {'ok': False, 'error': 'policy-invalid'})
    write_policy(home.path, ('issue.create', 'token.read'))
    # Admitted: the broker goes on to the selected key, which this synthetic home does not hold.
    assert token_read(home.broker_dir) == (1, {'ok': False, 'error': 'key-access-denied'})
    assert not (home.path / '.hermes' / 'github-broker' / 'receipts').exists()


def test_the_session_environment_fails_closed_against_the_real_broker(home, tmp_path):
    write_policy(home.path)
    profile = tmp_path / 'profile'
    resolver = read_token.SessionEnv(settings('claude', home.broker_dir), home=lambda: profile,
                                     policy=lambda: read_token.policy_revision(lambda: home.path))
    result = resolver('session')
    assert result['GH_CONFIG_DIR'] == read_token.REFUSED
    directory = profile / read_token.DIRECTORY
    assert sorted(path.name for path in directory.iterdir()) == ['.lock', 'state.json']
    assert json.loads((directory / 'state.json').read_text(encoding='utf-8'))['current'] is None
