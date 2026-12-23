"""The tool handler: settings, validation, the broker child process and its receipt."""
import json
import os
import shutil
import sys
import uuid
from types import SimpleNamespace

import pytest

from plugin import runner
from plugin.runner import DEFAULT_BROKER_DIR, handler, invoke

REPO = 'example/project'
SHA = 'a' * 40
NODE = sys.executable
# Values a successful receipt names where the request does not.
VALUES = {'status': 'verified', 'attribution': 'bot-author', 'bot': 'x[bot]', 'name': 'x[bot]', 'email': 'x@example.com',
          'issueNumber': 7, 'targetId': 90, 'branch': 'feat/x', 'sha': SHA, 'prNumber': 3, 'runId': 5, 'attempt': 1,
          'result': 'deleted'}


def success(request: dict, runtime: str = 'claude') -> dict:
    """The complete receipt the broker returns for a successful request."""
    body = {'ok': True, 'operationId': request['operationId'].lower(), 'runtime': runtime, 'repository': request['repository']}
    for key in runner.SUCCESS_FIELDS[request['operation']]:
        body[key] = request['operation'] if key == 'operation' else request.get(key, VALUES[key])
    return body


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
    state = SimpleNamespace(calls=calls, answer=None)

    def run(argv, data, cwd, timeout):
        request = json.loads(data)
        calls.append(SimpleNamespace(argv=argv, request=request, data=data, cwd=cwd, timeout=timeout))
        if state.answer:
            return state.answer(request)
        runtime = os.path.basename(argv[1])[len('github-'):-len('.mts')]
        return 0, (json.dumps(success(request, runtime)) + '\n').encode()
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
    assert json.loads(result) == success(call.request, identity)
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
def test_node_must_be_pinned_and_is_never_looked_up_on_path(config, child, broker, monkeypatch, node_path):
    monkeypatch.setattr(shutil, 'which', lambda *_a, **_k: pytest.fail('PATH lookup'))
    values = {'identity': 'codex', 'broker_dir': str(broker)}
    if node_path is not None:
        values['node_path'] = node_path
    assert json.loads(invoke('github_identity', {'repository': REPO}, config(values))) == {'ok': False, 'error': 'invalid-settings'}
    assert child.calls == []


def test_the_shipped_broker_is_the_default(config, child):
    invoke('github_identity', {'repository': REPO}, config({'identity': 'codex', 'node_path': NODE}))
    [call] = child.calls
    assert call.argv == [real(NODE), real(DEFAULT_BROKER_DIR / 'github-codex.mts')]
    assert call.timeout == runner.DEFAULT_TIMEOUT
    assert DEFAULT_BROKER_DIR.name == 'broker' and (DEFAULT_BROKER_DIR / 'github-codex.mts').is_file()


@pytest.mark.parametrize('error, cause', [
    ('broker-timeout', None), ('broker-failed', None), ('broker-timeout', 'teardown-incomplete'),
])
def test_a_child_without_a_complete_receipt_names_the_operation_for_a_later_verify(config, child, broker, error, cause):
    def fail(request):
        raise runner.ChildFailed(error, cause)
    child.answer = fail
    result = json.loads(invoke('github_run_cancel', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    expected = {'ok': False, 'error': error, 'operationId': child.calls[0].request['operationId']}
    assert result == ({**expected, 'cause': cause} if cause else expected)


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
    (0, b'{"ok":false,"error":"policy-disabled"}'),
    # Another operation's failure, a failure without a code, or a code that is no string.
    (1, b'{"ok":false,"error":"x","operationId":"' + OTHER_ID.encode() + b'"}'), (1, b'{"ok":false}'), (1, b'{"ok":false,"error":["x"]}'),
    # A failure that names another runtime or repository.
    (1, b'{"ok":false,"error":"x","runtime":"codex"}'), (1, b'{"ok":false,"error":"x","repository":"other/project"}'),
])
def test_anything_but_a_consistent_receipt_is_broker_failed(config, child, broker, code, stdout):
    child.answer = lambda request: (code, stdout)
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'broker-failed', 'operationId': child.calls[0].request['operationId']}


MISSING = object()


@pytest.mark.parametrize('code, change', [
    # Exit code and ok must agree.
    (1, {}), (2, {}),
    # Another operation's receipt, or no operationId.
    (0, {'operationId': OTHER_ID}), (0, {'operationId': MISSING}), (0, {'operationId': ['%(id)s']}),
    # Another runtime or repository, or none named.
    (0, {'runtime': 'codex'}), (0, {'runtime': MISSING}), (0, {'repository': 'other/project'}), (0, {'repository': MISSING}),
    # Another operation or target than requested, or a value of another type.
    (0, {'operation': 'run.cancel'}), (0, {'runId': 6}), (0, {'runId': '5'}), (0, {'runId': True}),
    # A field every successful run.rerun names is missing, or the write is not verified.
    (0, {'attempt': MISSING}), (0, {'bot': MISSING}), (0, {'status': 'known'}), (0, {'status': MISSING}),
    # A public field that is no plain value.
    (0, {'branch': {'x': 1}}), (0, {'sha': None}),
])
def test_an_incomplete_or_foreign_success_is_broker_failed(config, child, broker, code, change):
    def answer(request):
        body = success(request)
        for key, value in change.items():
            if value is MISSING:
                del body[key]
            else:
                body[key] = [request['operationId']] if value == ['%(id)s'] else value
        return code, json.dumps(body).encode()
    child.answer = answer
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'broker-failed', 'operationId': child.calls[0].request['operationId']}


@pytest.mark.parametrize('tool, args', [
    ('github_identity', {}), ('github_verify', {'operationId': str(uuid.uuid4())}),
    ('github_issue_create', {'title': 'T'}), ('github_issue_comment', {'issueNumber': 7, 'body': 'b'}),
    ('github_issue_update', {'issueNumber': 7, 'state': 'closed'}), ('github_pr_create', {'head': 'feat/x', 'base': 'main', 'title': 'T'}),
    ('github_pr_update', {'prNumber': 3, 'title': 'T'}), ('github_pr_comment', {'prNumber': 3, 'body': 'b'}),
    ('github_pr_ready', {'prNumber': 3, 'sha': SHA}), ('github_pr_merge', {'prNumber': 3, 'sha': SHA}),
    ('github_run_rerun', {'runId': 5}), ('github_run_cancel', {'runId': 5}),
    ('github_branch_delete', {'branch': 'feat/x', 'sha': SHA, 'prNumber': 3}),
])
def test_each_operation_needs_its_own_success_fields(config, child, broker, tool, args):
    args = {'repository': REPO, **args}
    assert json.loads(invoke(tool, args, config(settings(broker)))) == success(child.calls[0].request)
    operation = child.calls[0].request['operation']
    for key in runner.SUCCESS_FIELDS[operation]:
        def answer(request, key=key):
            body = success(request)
            del body[key]
            return 0, json.dumps(body).encode()
        child.answer = answer
        result = json.loads(invoke(tool, args, config(settings(broker))))
        assert result['error'] == 'broker-failed', key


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


@pytest.mark.parametrize('args', [
    # 32 KiB and one byte of UTF-8 in 16385 characters: the schema's maxLength cannot see it.
    {'issueNumber': 7, 'body': '\u00e9' * 16385},
    {'issueNumber': 7, 'body': 'x' * 32769},
    # A request over the broker's 64 KiB, and text that is no UTF-8.
    {'issueNumber': 7, 'title': 'x' * 65536},
    {'issueNumber': 7, 'title': '\ud800'},
])
def test_a_request_over_a_broker_byte_limit_is_refused_before_the_broker(config, child, broker, args):
    result = invoke('github_issue_update', {'repository': REPO, **args}, config(settings(broker)))
    assert json.loads(result) == {'ok': False, 'error': 'invalid-request'}
    assert child.calls == []


def test_the_request_is_sent_as_the_utf8_the_broker_measures(config, child, broker):
    body = '\u00e9' * 16384
    invoke('github_issue_comment', {'repository': REPO, 'issueNumber': 7, 'body': body}, config(settings(broker)))
    [call] = child.calls
    assert len(body.encode('utf-8')) == runner.MAX_BODY_BYTES
    assert call.data == json.dumps(call.request, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


@pytest.mark.parametrize('path, root, windows, expected', [
    ('/work/repo', '/work', False, True), ('/work', '/work', False, True), ('/work/', '/work', False, True),
    ('/workshop/repo', '/work', False, False), ('/work/../etc', '/work', False, False), ('/Work/repo', '/work', False, False),
    ('/any', '/', False, True),
    ('C:\\Work\\Repo', 'c:/work', True, True), ('c:\\work', 'C:\\WORK\\', True, True), ('C:\\', 'C:\\', True, True),
    ('C:\\workshop', 'C:\\work', True, False), ('D:\\work', 'C:\\work', True, False), ('C:\\work\\..\\x', 'C:\\work', True, False),
])
def test_inside_compares_normalized_paths_case_insensitively_on_windows(path, root, windows, expected):
    assert runner.inside(path, root, windows) is expected


@pytest.mark.parametrize('roots', [['relative'], ['//server/share'], '/work', [5], {'/work': 1}])
def test_invalid_checkout_roots_are_refused(config, child, broker, roots):
    result = invoke('github_identity', {'repository': REPO}, config(settings(broker, checkout_roots=roots)))
    assert json.loads(result) == {'ok': False, 'error': 'invalid-settings'}
    assert child.calls == []


@pytest.fixture
def roots(tmp_path):
    for name in ('root', 'root/work', 'other', 'outside'):
        (tmp_path / name).mkdir()
    return SimpleNamespace(root=tmp_path / 'root', other=tmp_path / 'other', outside=tmp_path / 'outside')


def push(config, broker, checkout, roots):
    args = {'repository': REPO, 'checkout': str(checkout), 'branch': 'feat/x', 'sha': SHA}
    return json.loads(invoke('github_branch_push', args, config(settings(broker, checkout_roots=roots))))


@pytest.mark.parametrize('configured', [None, []])
def test_without_checkout_roots_any_local_checkout_counts(config, child, broker, roots, configured):
    assert push(config, broker, roots.outside, configured)['ok'] is True


def test_a_checkout_inside_a_root_runs_there(config, child, broker, roots):
    assert push(config, broker, roots.root / 'work', [str(roots.other), str(roots.root)])['ok'] is True
    assert child.calls[0].cwd == real(roots.root / 'work')


def test_a_checkout_outside_the_roots_is_refused_before_any_filesystem_access(config, child, broker, roots, monkeypatch):
    def resolve(*_args, **_kwargs):
        raise AssertionError('filesystem access')
    monkeypatch.setattr(os.path, 'realpath', resolve)
    for checkout in (roots.outside, roots.root / '..' / 'outside'):
        assert push(config, broker, checkout, [str(roots.root)]) == {
            'ok': False, 'error': 'invalid-request', 'reason': 'checkout-not-allowed',
        }
    assert child.calls == []


def test_a_checkout_that_resolves_outside_the_roots_is_refused(config, child, broker, roots, monkeypatch):
    """A link or junction under a root that leads elsewhere: the resolved path decides."""
    original = os.path.realpath
    link = str(roots.root / 'work')
    monkeypatch.setattr(os.path, 'realpath', lambda path, **kwargs: original(roots.outside if path == link else path, **kwargs))
    assert push(config, broker, link, [str(roots.root)])['error'] == 'invalid-request'
    assert child.calls == []


def test_a_root_that_does_not_resolve_admits_nothing(config, child, broker, roots, monkeypatch):
    """The checkout lies inside the root's string, but the root itself cannot be resolved."""
    original, root = os.path.realpath, str(roots.root)

    def realpath(path, **kwargs):
        if path == root:
            raise OSError('gone')
        return original(path, **kwargs)
    monkeypatch.setattr(os.path, 'realpath', realpath)
    assert push(config, broker, roots.root / 'work', [root])['error'] == 'invalid-request'
    assert push(config, broker, roots.root / 'work', [root, str(roots.root / 'work')])['ok'] is True
    assert len(child.calls) == 1


def test_an_integral_number_is_sent_as_an_integer_and_its_echo_accepted(config, child, broker):
    """JSON 7.0 is the number 7: the broker echoes 7, which the receipt check takes as the request's."""
    args = {'repository': REPO, 'issueNumber': 7.0, 'body': 'b'}
    result = json.loads(invoke('github_issue_comment', args, config(settings(broker))))
    assert result['ok'] is True and result['issueNumber'] == 7 and type(result['issueNumber']) is int
    [call] = child.calls
    assert b'"issueNumber":7,' in call.data


@pytest.mark.parametrize('value', [True, 7.5, '7', 0, -1, 0.0, 2**53, float(2**53), float('inf'), float('nan'), None, [7]])
@pytest.mark.parametrize('tool, key', [('github_issue_comment', 'issueNumber'), ('github_pr_comment', 'prNumber'),
                                       ('github_run_cancel', 'runId')])
def test_a_number_that_is_no_positive_safe_integer_is_refused_before_the_broker(config, child, broker, tool, key, value):
    args = {'repository': REPO, key: value, **({'body': 'b'} if key != 'runId' else {})}
    assert json.loads(invoke(tool, args, config(settings(broker)))) == {'ok': False, 'error': 'invalid-request'}
    assert child.calls == []


@pytest.mark.parametrize('configured', [False, True])
def test_a_checkout_with_a_parent_component_is_refused_before_any_filesystem_access(
        config, child, broker, roots, no_filesystem, configured):
    root = str(roots.root)
    checkouts = [roots.root / 'work' / '..' / 'work', root + '/work/../work', root + '\\work\\..\\work', root + '/..',
                 root + '\\..']
    for checkout in checkouts:
        assert push(config, broker, checkout, [root] if configured else [])['error'] == 'invalid-request', checkout
    assert child.calls == []


def test_two_dots_inside_a_name_are_no_parent_component(config, child, broker, roots):
    (roots.root / 'a..b').mkdir()
    assert push(config, broker, roots.root / 'a..b', [str(roots.root)])['ok'] is True


@pytest.mark.parametrize('field, value', [
    ('attempt', 0), ('attempt', 2.0), ('attempt', '1'), ('attempt', True), ('attempt', 2**53), ('targetId', -1),
    ('result', 'gone'), ('reason', 'head-moved '), ('cause', 'Network'), ('cause', 1),
])
def test_a_receipt_field_outside_its_type_or_the_brokers_codes_is_broker_failed(config, child, broker, field, value):
    def answer(request):
        return 0, json.dumps({**success(request), field: value}).encode()
    child.answer = answer
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'broker-failed', 'operationId': child.calls[0].request['operationId']}


@pytest.mark.parametrize('extra', [
    {'reason': 'checks-not-green'}, {'cause': 'receipt-write'}, {'cause': 'http-5xx'}, {'cause': 'head-moved'},
    {'cause': 'transport-failed'},
])
def test_a_failure_with_the_brokers_fixed_codes_is_passed_on(config, child, broker, extra):
    def answer(request):
        return 1, json.dumps({'ok': False, 'error': 'outcome-unknown', 'operationId': request['operationId'], **extra}).encode()
    child.answer = answer
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'outcome-unknown', 'operationId': child.calls[0].request['operationId'], **extra}


def test_a_refused_branch_push_passes_on_the_reason_base_unavailable(config, child, broker, tmp_path):
    def answer(request):
        return 1, json.dumps({'ok': False, 'error': 'target-refused', 'operationId': request['operationId'],
                              'reason': 'base-unavailable'}).encode()
    child.answer = answer
    checkout = tmp_path / 'work'
    checkout.mkdir()
    args = {'repository': REPO, 'checkout': str(checkout), 'branch': 'feat/x', 'sha': SHA}
    result = json.loads(invoke('github_branch_push', args, config(settings(broker))))
    assert result == {'ok': False, 'error': 'target-refused', 'operationId': child.calls[0].request['operationId'],
                      'reason': 'base-unavailable'}


@pytest.mark.parametrize('error', ['made-up-error', 'broker-timeout', 'Outcome-unknown', 'outcome-unknown ', ''])
def test_a_failure_with_an_error_outside_the_brokers_codes_is_broker_failed(config, child, broker, error):
    def answer(request):
        return 1, json.dumps({'ok': False, 'error': error, 'operationId': request['operationId']}).encode()
    child.answer = answer
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': 'broker-failed', 'operationId': child.calls[0].request['operationId']}
    assert error not in result.values()


@pytest.mark.parametrize('error', runner.CODES['errors'])
def test_a_failure_with_any_of_the_brokers_errors_is_passed_on_unchanged(config, child, broker, error):
    def answer(request):
        return 1, json.dumps({'ok': False, 'error': error, 'operationId': request['operationId']}).encode()
    child.answer = answer
    result = json.loads(invoke('github_run_rerun', {'repository': REPO, 'runId': 5}, config(settings(broker))))
    assert result == {'ok': False, 'error': error, 'operationId': child.calls[0].request['operationId']}


def test_the_receipt_codes_are_the_shipped_brokers():
    """broker/contract.test.mts holds receipt-codes.json equal to the broker's own lists."""
    assert runner.CODE_FIELDS['result'] == {'deleted', 'absent'}
    assert {'outcome-unknown', 'transport-failed'} <= runner.CODE_FIELDS['error'] <= runner.CODE_FIELDS['cause']
    assert not {'broker-failed', 'broker-timeout', 'broker-unavailable', 'plugin-error'} & runner.CODE_FIELDS['error']
    assert {'head-moved', 'checks-not-green'} <= runner.CODE_FIELDS['reason'] < runner.CODE_FIELDS['cause']
    assert {'receipt-write', 'other', 'outcome-unknown'} <= runner.CODE_FIELDS['cause']
