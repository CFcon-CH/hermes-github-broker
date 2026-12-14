"""The tool handler: settings, validation, the broker child process and its receipt."""
import json
import os
import subprocess
import sys
import uuid
from types import SimpleNamespace

import pytest

from plugin import runner
from plugin.runner import DEFAULT_BROKER_DIR, handler, invoke

REPO = 'example/project'
SHA = 'a' * 40
NODE = sys.executable
RECEIPT = '{"ok":true,"operationId":"%s","status":"verified"}'


@pytest.fixture
def broker(tmp_path):
    """A broker directory with the three entrypoints (contents unused: the child is mocked)."""
    for identity in runner.IDENTITIES:
        (tmp_path / f'github-{identity}.mts').write_text('', encoding='utf-8')
    return tmp_path


@pytest.fixture
def child(monkeypatch):
    """Records each run_child call and answers with `answer`: (exit code, stdout)."""
    calls = []
    state = SimpleNamespace(calls=calls, answer=lambda request: (0, (RECEIPT % request['operationId'] + '\n').encode()))

    def run(argv, data, cwd, timeout):
        request = json.loads(data)
        calls.append(SimpleNamespace(argv=argv, request=request, cwd=cwd, timeout=timeout))
        return state.answer(request)
    monkeypatch.setattr(runner, 'run_child', run)
    return state


def settings(broker, **extra):
    return {'identity': 'claude', 'broker_dir': str(broker), 'node_path': NODE, **extra}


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


def real(path) -> str:
    return os.path.realpath(path)


def test_missing_entrypoint_refuses(config, child, tmp_path):
    result = invoke('github_identity', {'repository': REPO}, config({'identity': 'qwen', 'broker_dir': str(tmp_path), 'node_path': NODE}))
    assert json.loads(result) == {'ok': False, 'error': 'broker-unavailable'}
    assert child.calls == []


@pytest.mark.parametrize('identity', runner.IDENTITIES)
def test_runs_the_identity_entrypoint_with_the_request_on_stdin(config, child, broker, identity):
    values = settings(broker, identity=identity, timeout_seconds=42)
    result = invoke('github_issue_create', {'repository': REPO, 'title': 'T', 'labels': ['bug']}, config(values))
    [call] = child.calls
    assert json.loads(result) == {'ok': True, 'operationId': call.request['operationId'], 'status': 'verified'}
    assert call.argv == [real(NODE), real(broker / f'github-{identity}.mts')]
    assert call.cwd == real(broker) and call.timeout == 42
    assert call.request['operation'] == 'issue.create'
    assert call.request['repository'] == REPO and call.request['title'] == 'T' and call.request['labels'] == ['bug']
    assert uuid.UUID(call.request['operationId']).version == 4


def test_every_write_gets_a_fresh_operation_id(config, child, broker):
    for _ in range(2):
        invoke('github_pr_comment', {'repository': REPO, 'prNumber': 1, 'body': 'b'}, config(settings(broker)))
    first, second = (call.request['operationId'] for call in child.calls)
    assert first != second


def test_verify_keeps_the_earlier_operation_id_and_accepts_its_lowercase_echo(config, child, broker):
    earlier = str(uuid.uuid4()).upper()
    child.answer = lambda request: (0, (RECEIPT % request['operationId'].lower()).encode())
    result = json.loads(invoke('github_verify', {'repository': REPO, 'operationId': earlier}, config(settings(broker))))
    assert child.calls[0].request == {'repository': REPO, 'operationId': earlier, 'operation': 'verify'}
    assert result['ok'] is True and result['operationId'] == earlier.lower()


def test_branch_push_runs_in_the_real_checkout(config, child, broker, tmp_path):
    checkout = tmp_path / 'work'
    checkout.mkdir()
    args = {'repository': REPO, 'checkout': str(checkout), 'branch': 'feat/x', 'sha': SHA}
    assert json.loads(invoke('github_branch_push', args, config(settings(broker))))['ok'] is True
    [call] = child.calls
    assert call.cwd == real(checkout)
    assert 'checkout' not in call.request
    assert call.request['branch'] == 'feat/x' and call.request['operation'] == 'branch.push'


@pytest.fixture
def no_filesystem(monkeypatch):
    # Any path resolution fails the test: the value must be refused from its string alone.
    def resolve(*_args, **_kwargs):
        raise AssertionError('filesystem access')
    monkeypatch.setattr(os.path, 'realpath', resolve)


@pytest.mark.parametrize('checkout', [
    5, None, '', 'relative/work', 'work', '.', '\\\\server\\share\\work', '//server/share/work',
    '\\\\?\\C:\\work', '\\\\.\\C:\\work', '/\\server\\share', 'C:work', '\\work', '/nul\0byte',
])
def test_a_relative_unc_or_device_checkout_is_refused_before_any_filesystem_access(config, child, broker, no_filesystem, checkout):
    args = {'repository': REPO, 'checkout': checkout, 'branch': 'feat/x', 'sha': SHA}
    assert json.loads(invoke('github_branch_push', args, config(settings(broker))))['error'] == 'invalid-request'
    assert child.calls == []


@pytest.mark.parametrize('name', ['missing', 'file'])
def test_branch_push_needs_an_existing_checkout_directory(config, child, broker, tmp_path, name):
    (tmp_path / 'file').write_text('', encoding='utf-8')
    args = {'repository': REPO, 'checkout': str(tmp_path / name), 'branch': 'feat/x', 'sha': SHA}
    assert json.loads(invoke('github_branch_push', args, config(settings(broker))))['error'] == 'invalid-request'
    assert child.calls == []


@pytest.mark.parametrize('value, windows, expected', [
    ('/usr/bin', False, True), ('C:\\Users\\x', False, False), ('C:\\Users\\x', True, True), ('c:/Users/x', True, True),
    ('/usr/bin', True, False), ('\\\\server\\share', True, False), ('//server/share', True, False), ('//server/share', False, False),
    ('\\\\?\\C:\\x', True, False), ('\\\\.\\pipe\\x', True, False), ('/\\server', True, False), ('\\/server', True, False),
    ('C:x', True, False), ('\\x', True, False), ('x', False, False), ('', False, False), (None, False, False),
    (['/usr/bin'], False, False), ('/a\0b', False, False),
])
def test_local_absolute_paths(value, windows, expected):
    assert runner.local_absolute(value, windows) is expected


def test_a_link_to_a_share_is_refused_after_resolution(monkeypatch, tmp_path):
    monkeypatch.setattr(os.path, 'realpath', lambda *_a, **_k: '//server/share')
    assert runner.local_path(str(tmp_path), 'dir') is None


@pytest.mark.parametrize('broker_dir', ['broker', './broker', '..', '\\\\server\\broker', '//server/broker', 'C:broker'])
def test_a_relative_or_remote_broker_dir_is_refused(config, child, broker_dir):
    result = invoke('github_identity', {'repository': REPO}, config({'identity': 'claude', 'broker_dir': broker_dir, 'node_path': NODE}))
    assert json.loads(result) == {'ok': False, 'error': 'invalid-settings'}
    assert child.calls == []


def test_the_broker_script_never_comes_from_the_checkout(config, child, broker, tmp_path):
    """A checkout holding its own github-claude.mts: argv still names the configured broker's absolute script."""
    checkout = tmp_path / 'work'
    checkout.mkdir()
    (checkout / 'github-claude.mts').write_text('process.exit(0)', encoding='utf-8')
    args = {'repository': REPO, 'checkout': str(checkout), 'branch': 'feat/x', 'sha': SHA}
    invoke('github_branch_push', args, config(settings(broker)))
    [call] = child.calls
    assert call.cwd == real(checkout)
    assert call.argv[1] == real(broker / 'github-claude.mts') and os.path.isabs(call.argv[1])


@pytest.mark.parametrize('node_path', ['nodejs', 'bin/node', '\\\\server\\node.exe', '//server/node', 5])
def test_a_relative_or_remote_node_path_is_refused(config, child, broker, node_path):
    result = invoke('github_identity', {'repository': REPO}, config(settings(broker, node_path=node_path)))
    assert json.loads(result) == {'ok': False, 'error': 'invalid-settings'}
    assert child.calls == []


def test_a_missing_absolute_node_is_unavailable(config, child, broker, tmp_path):
    result = invoke('github_identity', {'repository': REPO}, config(settings(broker, node_path=str(tmp_path / 'absent'))))
    assert json.loads(result) == {'ok': False, 'error': 'broker-unavailable'}
    assert child.calls == []


@pytest.mark.parametrize('node_path', [None, '', 'node'])
def test_the_default_node_is_resolved_on_path_once_to_an_absolute_file(config, child, monkeypatch, node_path):
    looked_up = []
    monkeypatch.setattr(runner.shutil, 'which', lambda name: looked_up.append(name) or NODE)
    values = {'identity': 'codex'} if node_path is None else {'identity': 'codex', 'node_path': node_path}
    invoke('github_identity', {'repository': REPO}, config(values))
    [call] = child.calls
    assert looked_up == ['node']
    assert call.argv == [real(NODE), real(DEFAULT_BROKER_DIR / 'github-codex.mts')]
    assert call.timeout == runner.DEFAULT_TIMEOUT
    assert DEFAULT_BROKER_DIR.name == 'broker' and (DEFAULT_BROKER_DIR / 'github-codex.mts').is_file()


def test_node_not_on_path_is_unavailable(config, child, broker, monkeypatch):
    monkeypatch.setattr(runner.shutil, 'which', lambda name: None)
    result = invoke('github_identity', {'repository': REPO}, config(settings(broker, node_path='node')))
    assert json.loads(result) == {'ok': False, 'error': 'broker-unavailable'}


def test_timeout_names_the_operation_for_a_later_verify(config, child, broker):
    def expire(request):
        raise subprocess.TimeoutExpired(['node'], 1)
    child.answer = expire
    result = json.loads(invoke('github_run_cancel', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'broker-timeout', 'operationId': child.calls[0].request['operationId']}


def test_oversized_output_is_broker_failed(config, child, broker):
    def flood(request):
        raise runner.OutputTooLarge
    child.answer = flood
    result = json.loads(invoke('github_run_cancel', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'broker-failed', 'operationId': child.calls[0].request['operationId']}


def test_identity_failures_carry_no_operation_id(config, child, broker):
    child.answer = lambda request: (1, b'')
    assert json.loads(invoke('github_identity', {'repository': REPO}, config(settings(broker)))) == {
        'ok': False, 'error': 'broker-failed'}


def test_a_node_that_cannot_start_is_unavailable(config, child, broker):
    def missing(request):
        raise FileNotFoundError('node')
    child.answer = missing
    assert json.loads(invoke('github_identity', {'repository': REPO}, config(settings(broker))))['error'] == (
        'broker-unavailable')


OTHER_ID = str(uuid.uuid4())


@pytest.mark.parametrize('code, stdout', [
    (1, b''), (1, b'not json'), (1, b'[1]'), (1, b'{"error":"x"}'), (1, b'{"ok":"yes"}'), (1, b'\xff\xfe'),
    # Exit code and ok must agree.
    (1, b'{"ok":true,"operationId":"%(id)s"}'), (0, b'{"ok":false,"error":"policy-disabled"}'), (2, b'{"ok":true,"operationId":"%(id)s"}'),
    # Another operation's receipt, or a success without an operationId.
    (0, b'{"ok":true,"operationId":"' + OTHER_ID.encode() + b'"}'), (1, b'{"ok":false,"error":"x","operationId":"' + OTHER_ID.encode() + b'"}'),
    (0, b'{"ok":true}'), (0, b'{"ok":true,"operationId":["%(id)s"]}'),
    # A failure without a code, or a public field that is no plain value.
    (1, b'{"ok":false}'), (1, b'{"ok":false,"error":["x"]}'), (0, b'{"ok":true,"operationId":"%(id)s","branch":{"x":1}}'),
    (0, b'{"ok":true,"operationId":"%(id)s","sha":null}'),
])
def test_anything_but_a_consistent_receipt_is_broker_failed(config, child, broker, code, stdout):
    child.answer = lambda request: (code, stdout.replace(b'%(id)s', request['operationId'].encode()))
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'broker-failed', 'operationId': child.calls[0].request['operationId']}


def test_only_public_fields_are_returned(config, child, broker):
    def answer(request):
        body = {'ok': True, 'operationId': request['operationId'], 'runtime': 'claude', 'repository': REPO, 'operation': 'run.rerun',
                'runId': 5, 'attempt': 2, 'status': 'verified', 'attribution': 'authenticated-installation', 'bot': 'x[bot]',
                'token': 'canary', 'stderr': 'canary', 'debug': {'k': 'canary'}}
        return 0, json.dumps(body).encode()
    child.answer = answer
    result = invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker)))
    assert 'canary' not in result
    assert set(json.loads(result)) == {'ok', 'operationId', 'runtime', 'repository', 'operation', 'runId', 'attempt', 'status',
                                       'attribution', 'bot'}


def test_a_broker_refusal_keeps_its_public_fields(config, child, broker):
    child.answer = lambda request: (1, b'{"ok":false,"error":"policy-disabled"}\n')
    assert json.loads(invoke('github_identity', {'repository': REPO}, config(settings(broker)))) == {
        'ok': False, 'error': 'policy-disabled'}
    child.answer = lambda request: (1, json.dumps({'ok': False, 'error': 'target-refused', 'reason': 'head-moved',
                                                   'operationId': request['operationId'], 'branch': 'feat/x'}).encode())
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result['reason'] == 'head-moved' and result['branch'] == 'feat/x'


def test_handler_never_raises(config):
    def broken(key, default=None):
        raise RuntimeError('settings unavailable')
    handle = handler('github_identity', broken)
    assert handle.__name__ == 'github_identity'
    assert json.loads(handle({'repository': REPO}, task_id='t')) == {'ok': False, 'error': 'plugin-error'}


def test_handler_passes_arguments_through(config, child, broker):
    handle = handler('github_identity', config(settings(broker)))
    assert json.loads(handle({'repository': REPO}, session_id='s'))['ok'] is True
