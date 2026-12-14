"""The tool handler: settings, validation, the broker child process and its receipt."""
import json
import subprocess
import uuid
from types import SimpleNamespace

import pytest

from plugin import runner
from plugin.runner import DEFAULT_BROKER_DIR, handler, invoke

REPO = 'example/project'
SHA = 'a' * 40
RECEIPT = '{"ok":true,"operationId":"x","status":"verified"}'


@pytest.fixture
def broker(tmp_path):
    """A broker directory with the three entrypoints (contents unused: the child is mocked)."""
    for identity in runner.IDENTITIES:
        (tmp_path / f'github-{identity}.mts').write_text('', encoding='utf-8')
    return tmp_path


@pytest.fixture
def child(monkeypatch):
    """Records each subprocess.run call and answers with `answer`."""
    calls = []
    state = SimpleNamespace(calls=calls, answer=lambda: SimpleNamespace(stdout=(RECEIPT + '\n').encode(), returncode=0))

    def run(argv, **kwargs):
        calls.append(SimpleNamespace(argv=argv, request=json.loads(kwargs['input']), **kwargs))
        return state.answer()
    monkeypatch.setattr(subprocess, 'run', run)
    return state


def settings(broker, **extra):
    return {'identity': 'claude', 'broker_dir': str(broker), **extra}


@pytest.mark.parametrize('identity', [None, 'none', 'Claude', 'root', ''])
def test_unconfigured_identity_refuses_without_the_broker(config, child, broker, identity):
    values = {} if identity is None else {'identity': identity, 'broker_dir': str(broker)}
    result = invoke('github_issue_create', {'repository': REPO, 'title': 'x'}, config(values))
    assert json.loads(result) == {'ok': False, 'error': 'identity-not-configured'}
    assert child.calls == []


@pytest.mark.parametrize('args', [
    None, [], {'title': 'x'}, {'repository': REPO}, {'repository': REPO, 'title': 'x', 'extra': 1},
    {'repository': REPO, 'title': 'x', 'checkout': '/tmp'},
])
def test_malformed_arguments_refuse_without_the_broker(config, child, broker, args):
    assert json.loads(invoke('github_issue_create', args, config(settings(broker)))) == {
        'ok': False, 'error': 'invalid-request'}
    assert child.calls == []


@pytest.mark.parametrize('timeout', [0, 3601, True, '30', 1.5])
def test_invalid_timeout_refuses(config, child, broker, timeout):
    result = invoke('github_identity', {'repository': REPO}, config(settings(broker, timeout_seconds=timeout)))
    assert json.loads(result)['error'] == 'invalid-settings'
    assert child.calls == []


def test_missing_entrypoint_refuses(config, child, tmp_path):
    result = invoke('github_identity', {'repository': REPO}, config({'identity': 'qwen', 'broker_dir': str(tmp_path)}))
    assert json.loads(result) == {'ok': False, 'error': 'broker-unavailable'}
    assert child.calls == []


@pytest.mark.parametrize('identity', runner.IDENTITIES)
def test_runs_the_identity_entrypoint_with_the_request_on_stdin(config, child, broker, identity, monkeypatch):
    monkeypatch.setenv('GH_TOKEN', 'ambient')
    monkeypatch.setenv('github_token', 'ambient')
    monkeypatch.setenv('GH_ENTERPRISE_TOKEN', 'ambient')
    monkeypatch.setenv('KEEP_ME', 'kept')
    values = settings(broker, identity=identity, node_path='/opt/node/bin/node', timeout_seconds=42)
    result = invoke('github_issue_create', {'repository': REPO, 'title': 'T', 'labels': ['bug']}, config(values))
    assert result == RECEIPT
    [call] = child.calls
    assert call.argv == ['/opt/node/bin/node', str(broker / f'github-{identity}.mts')]
    assert call.cwd == str(broker) and call.timeout == 42 and call.check is False and call.capture_output is True
    assert 'shell' not in call.__dict__
    assert call.env['KEEP_ME'] == 'kept'
    assert not {'GH_TOKEN', 'github_token', 'GH_ENTERPRISE_TOKEN'} & set(call.env)
    assert call.request['operation'] == 'issue.create'
    assert call.request['repository'] == REPO and call.request['title'] == 'T' and call.request['labels'] == ['bug']
    assert uuid.UUID(call.request['operationId']).version == 4


def test_every_write_gets_a_fresh_operation_id(config, child, broker):
    for _ in range(2):
        invoke('github_pr_comment', {'repository': REPO, 'prNumber': 1, 'body': 'b'}, config(settings(broker)))
    first, second = (call.request['operationId'] for call in child.calls)
    assert first != second


def test_verify_keeps_the_earlier_operation_id(config, child, broker):
    earlier = str(uuid.uuid4())
    invoke('github_verify', {'repository': REPO, 'operationId': earlier}, config(settings(broker)))
    assert child.calls[0].request == {'repository': REPO, 'operationId': earlier, 'operation': 'verify'}


def test_branch_push_runs_in_the_checkout(config, child, broker, tmp_path):
    checkout = tmp_path / 'work'
    checkout.mkdir()
    args = {'repository': REPO, 'checkout': str(checkout), 'branch': 'feat/x', 'sha': SHA}
    assert invoke('github_branch_push', args, config(settings(broker))) == RECEIPT
    [call] = child.calls
    assert call.cwd == str(checkout)
    assert 'checkout' not in call.request
    assert call.request['branch'] == 'feat/x' and call.request['operation'] == 'branch.push'


@pytest.mark.parametrize('checkout', [5, 'relative/work', 'missing'])
def test_branch_push_needs_an_existing_absolute_checkout(config, child, broker, tmp_path, checkout):
    value = str(tmp_path / checkout) if checkout == 'missing' else checkout
    args = {'repository': REPO, 'checkout': value, 'branch': 'feat/x', 'sha': SHA}
    assert json.loads(invoke('github_branch_push', args, config(settings(broker))))['error'] == 'invalid-request'
    assert child.calls == []


def test_defaults_use_node_on_path_and_the_shipped_broker(config, child):
    invoke('github_identity', {'repository': REPO}, config({'identity': 'codex', 'node_path': ''}))
    [call] = child.calls
    assert call.argv == ['node', str(DEFAULT_BROKER_DIR / 'github-codex.mts')]
    assert call.timeout == runner.DEFAULT_TIMEOUT
    assert DEFAULT_BROKER_DIR.name == 'broker' and (DEFAULT_BROKER_DIR / 'github-codex.mts').is_file()


def test_timeout_names_the_operation_for_a_later_verify(config, child, broker):
    def expire():
        raise subprocess.TimeoutExpired(['node'], 1)
    child.answer = expire
    result = json.loads(invoke('github_run_cancel', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'broker-timeout', 'operationId': child.calls[0].request['operationId']}


def test_identity_failures_carry_no_operation_id(config, child, broker):
    child.answer = lambda: SimpleNamespace(stdout=b'', returncode=1)
    assert json.loads(invoke('github_identity', {'repository': REPO}, config(settings(broker)))) == {
        'ok': False, 'error': 'broker-failed'}


def test_missing_node_is_unavailable(config, child, broker):
    def missing():
        raise FileNotFoundError('node')
    child.answer = missing
    assert json.loads(invoke('github_identity', {'repository': REPO}, config(settings(broker))))['error'] == (
        'broker-unavailable')


@pytest.mark.parametrize('stdout', [b'', b'not json', b'[1]', b'{"error":"x"}', b'{"ok":"yes"}', b'\xff\xfe'])
def test_anything_but_a_receipt_is_broker_failed(config, child, broker, stdout):
    child.answer = lambda: SimpleNamespace(stdout=stdout, returncode=1)
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result['error'] == 'broker-failed' and result['operationId'] == child.calls[0].request['operationId']


def test_a_broker_refusal_is_returned_verbatim(config, child, broker):
    refusal = '{"ok":false,"error":"policy-disabled"}'
    child.answer = lambda: SimpleNamespace(stdout=(refusal + '\n').encode(), returncode=1)
    assert invoke('github_identity', {'repository': REPO}, config(settings(broker))) == refusal


def test_handler_never_raises(config):
    def broken(key, default=None):
        raise RuntimeError('settings unavailable')
    handle = handler('github_identity', broken)
    assert handle.__name__ == 'github_identity'
    assert json.loads(handle({'repository': REPO}, task_id='t')) == {'ok': False, 'error': 'plugin-error'}


def test_handler_passes_arguments_through(config, child, broker):
    handle = handler('github_identity', config(settings(broker)))
    assert handle({'repository': REPO}, session_id='s') == RECEIPT
