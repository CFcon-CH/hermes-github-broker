"""The session environment that gives the agent's gh the App's read-only token and never the operator's login."""
import hashlib
import json
import logging
import os
import shutil
import stat
import subprocess
import sys
import threading
import types
import uuid
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from plugin import read_token, runner
from plugin.read_token import DENIED, DIRECTORY, PLACEHOLDER, REFRESH, REFUSED, RETRY, SessionEnv

TOKEN = 'ghs_syntheticReadOnly.0'
NOW = 1_800_000_000.0
NODE = sys.executable
REFUSAL = (1, b'{"ok":false,"error":"policy-invalid"}')
TRANSPORT = (1, b'{"ok":false,"error":"transport-failed"}')


def iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


def answer(request: dict, runtime: str = 'claude', **edit) -> dict:
    body = {'ok': True, 'operationId': request['operationId'], 'operation': 'token.read', 'runtime': runtime,
            'token': TOKEN, 'expiresAt': iso(NOW + 3600), 'repositories': ['example/project']}
    return {**body, **edit}


@pytest.fixture
def broker(tmp_path):
    directory = tmp_path / 'broker'
    directory.mkdir()
    for identity in runner.IDENTITIES:
        (directory / f'github-{identity}.mts').write_text('', encoding='utf-8')
    return directory


@pytest.fixture
def child(monkeypatch):
    """Answers each broker start with `reply(request)` (default: a valid token) and records it."""
    state = SimpleNamespace(calls=[], reply=None)

    def run(argv, data, cwd, timeout):
        request = json.loads(data)
        state.calls.append(SimpleNamespace(argv=argv, request=request, cwd=cwd, timeout=timeout))
        if state.reply:
            return state.reply(request)
        return 0, json.dumps(answer(request)).encode()
    monkeypatch.setattr(runner, 'run_child', run)
    return state


def values(broker, **extra):
    return {'identity': 'claude', 'node_path': NODE, 'broker_dir': str(broker), **extra}


class Clock:
    def __init__(self):
        self.now = NOW

    def __call__(self):
        return self.now


@pytest.fixture
def env(request, tmp_path, broker, child, config, monkeypatch):
    """A resolver over mutable settings and policy, a profile home under tmp_path and a settable clock.

    On Windows only tests marked real_acl run the PowerShell ACL script (seconds per start); the others
    take the directory as restricted.
    """
    if 'real_acl' not in request.keywords:
        monkeypatch.setattr(read_token, 'restrict', lambda _path: True)
    settings, clock, home = values(broker), Clock(), tmp_path / 'profile'
    home.mkdir()
    shared = SimpleNamespace(policy='policy-1')
    state = SimpleNamespace(settings=settings, clock=clock, home=home, child=child, shared=shared,
                            directory=home / DIRECTORY, hosts=home / DIRECTORY / 'hosts.yml')
    state.make = lambda: SessionEnv(config(settings), home=lambda: home, clock=clock, policy=lambda: shared.policy)
    state.resolver = state.make()
    return state


def hosts_token(path: Path) -> str:
    lines = path.read_text(encoding='utf-8').splitlines()
    assert lines[0].startswith(read_token.HEADER) and lines[1] == 'github.com:' and lines[3] == '    git_protocol: https'
    return json.loads(lines[2].removeprefix('    oauth_token: '))


def refuse(*_args, **_kwargs):
    raise PermissionError('refused')


@pytest.mark.parametrize('settings, expected', [
    ({}, False), ({'identity': 'none'}, False), ({'identity': 'claude'}, True), ({'identity': 'qwen'}, True),
    ({'identity': 'claude', 'read_token': False}, False), ({'identity': 'none', 'read_token': True}, True),
    ({'identity': 'codex', 'read_token': 'no'}, True), ({'read_token': 0}, True),
])
def test_read_token_defaults_on_with_an_identity_and_only_false_turns_it_off(config, settings, expected):
    assert read_token.enabled(config(settings)) is expected


def test_the_profile_home_comes_from_hermes_then_the_environment(monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, 'hermes_constants', None)
    monkeypatch.setenv('HERMES_HOME', str(tmp_path / 'env'))
    assert read_token.profile_home() == tmp_path / 'env'
    monkeypatch.delenv('HERMES_HOME')
    assert read_token.profile_home() == Path.home() / '.hermes'
    module = types.ModuleType('hermes_constants')
    module.get_hermes_home = lambda: str(tmp_path / 'bound')
    monkeypatch.setitem(sys.modules, 'hermes_constants', module)
    assert read_token.profile_home() == tmp_path / 'bound'


def test_the_account_home_is_the_password_entry_on_posix_and_the_profile_on_windows(monkeypatch, tmp_path):
    pwd = types.ModuleType('pwd')
    pwd.getpwuid = lambda uid: SimpleNamespace(pw_dir=str(tmp_path / f'account-{uid}'))
    monkeypatch.setitem(sys.modules, 'pwd', pwd)
    monkeypatch.setattr(os, 'geteuid', lambda: 7, raising=False)
    assert read_token.account_home(windows=False) == tmp_path / 'account-7'
    assert read_token.account_home(windows=True) == Path.home()


def test_the_policy_revision_is_the_hash_of_the_broker_policy(tmp_path):
    root = tmp_path / '.hermes' / 'github-broker'
    root.mkdir(parents=True)
    assert read_token.policy_revision(lambda: tmp_path) is None
    (root / 'policy.json').write_bytes(b'{"version":2}')
    assert read_token.policy_revision(lambda: tmp_path) == hashlib.sha256(b'{"version":2}').hexdigest()

    def unknown():
        raise KeyError('no password entry')
    assert read_token.policy_revision(unknown) is None


@pytest.mark.real_acl
def test_resolver_sets_the_private_config_directory_and_unsets_other_logins(env):
    result = env.resolver('session-1')
    assert result == {'GH_CONFIG_DIR': str(env.directory), 'GH_HOST': None, 'GH_ENTERPRISE_TOKEN': None,
                      'GITHUB_ENTERPRISE_TOKEN': None}
    assert set(result) == set(read_token.NAMES)
    assert TOKEN not in json.dumps(result)
    assert hosts_token(env.hosts) == TOKEN
    assert (env.directory / 'config.yml').read_bytes() == b'version: "1"\n'
    if os.name != 'nt':
        assert stat.S_IMODE(os.stat(env.directory).st_mode) == 0o700
        assert stat.S_IMODE(os.stat(env.hosts).st_mode) == 0o600
    [call] = env.child.calls
    assert set(call.request) == {'operationId', 'operation'} and call.request['operation'] == 'token.read'
    assert uuid.UUID(call.request['operationId']).version == 4
    assert call.argv == [os.path.realpath(NODE), os.path.realpath(env.settings['broker_dir'] + '/github-claude.mts')]
    assert call.cwd == os.path.realpath(env.settings['broker_dir']) and call.timeout == read_token.MINT_TIMEOUT
    assert sorted(path.name for path in env.directory.iterdir()) == ['.lock', 'config.yml', 'hosts.yml']


def test_a_short_broker_timeout_bounds_the_mint(env):
    env.settings['timeout_seconds'] = 5
    env.resolver('s')
    assert env.child.calls[0].timeout == 5


def test_disabled_resolver_sets_nothing_and_starts_nothing(env):
    env.settings['read_token'] = False
    assert env.resolver('s') == {}
    assert env.child.calls == [] and not env.directory.exists()


def test_the_token_is_cached_and_minted_again_five_minutes_before_expiry(env):
    for _ in range(3):
        env.resolver('s')
    assert len(env.child.calls) == 1
    env.clock.now = NOW + 3600 - REFRESH - 1
    env.resolver('s')
    assert len(env.child.calls) == 1
    env.clock.now = NOW + 3600 - REFRESH
    env.resolver('s')
    assert len(env.child.calls) == 2


def test_a_failed_refresh_keeps_the_valid_token_and_waits_before_retrying(env):
    env.resolver('s')
    env.child.reply = lambda request: TRANSPORT
    env.clock.now = NOW + 3600 - 60
    env.resolver('s')
    assert hosts_token(env.hosts) == TOKEN and len(env.child.calls) == 2
    env.clock.now += RETRY - 1
    env.resolver('s')
    assert len(env.child.calls) == 2
    # Expired and still failing: the placeholder, never an empty config that would reach the keyring.
    env.clock.now = NOW + 3600
    env.resolver('s')
    assert hosts_token(env.hosts) == PLACEHOLDER and len(env.child.calls) == 3


def test_a_refusal_drops_a_still_valid_token_at_once(env):
    env.resolver('s')
    env.child.reply = lambda request: REFUSAL
    env.clock.now = NOW + 3600 - 60
    assert env.resolver('s')['GH_CONFIG_DIR'] == str(env.directory)
    assert hosts_token(env.hosts) == PLACEHOLDER and len(env.child.calls) == 2


def test_a_policy_change_mints_again_and_its_refusal_denies_at_once(env):
    env.resolver('s')
    env.child.reply = lambda request: REFUSAL
    env.resolver('s')
    assert hosts_token(env.hosts) == TOKEN and len(env.child.calls) == 1
    env.shared.policy = 'policy-2'  # token.read or a repository removed from the policy
    env.resolver('s')
    assert hosts_token(env.hosts) == PLACEHOLDER and len(env.child.calls) == 2


def test_a_failed_mint_fails_closed_with_the_placeholder(env):
    env.child.reply = lambda request: REFUSAL
    assert env.resolver('s')['GH_CONFIG_DIR'] == str(env.directory)
    assert hosts_token(env.hosts) == PLACEHOLDER


def test_a_mint_that_raises_fails_closed(env):
    def boom(request):
        raise RuntimeError(TOKEN)
    env.child.reply = boom
    assert env.resolver('s')['GH_CONFIG_DIR'] == str(env.directory)
    assert hosts_token(env.hosts) == PLACEHOLDER


def test_expiry_and_the_next_attempt_count_from_after_a_slow_mint(env):
    def slow(request):
        env.clock.now = NOW + 3600  # The mint outlasted the token it brought.
        return 0, json.dumps(answer(request)).encode()
    env.child.reply = slow
    env.resolver('s')
    assert hosts_token(env.hosts) == PLACEHOLDER and len(env.child.calls) == 1
    env.child.reply = None
    env.clock.now = NOW + 3600 + RETRY - 1
    env.resolver('s')
    assert len(env.child.calls) == 1
    env.clock.now = NOW + 3600 + RETRY
    env.resolver('s')
    assert len(env.child.calls) == 2


def test_a_token_that_expires_while_the_broker_answers_is_no_token(env):
    def late(request):
        env.clock.now = NOW + 7200
        return 0, json.dumps(answer(request, expiresAt=iso(NOW + 3600))).encode()
    env.child.reply = late
    env.resolver('s')
    assert hosts_token(env.hosts) == PLACEHOLDER


def test_changed_settings_drop_the_cached_token(env):
    env.resolver('s')
    env.child.reply = lambda request: (0, json.dumps(answer(request, 'codex', token='ghs_other')).encode())
    env.settings['identity'] = 'codex'
    env.resolver('s')
    assert hosts_token(env.hosts) == 'ghs_other' and len(env.child.calls) == 2
    env.settings['identity'] = 'none'
    env.settings['read_token'] = True
    env.resolver('s')
    assert hosts_token(env.hosts) == PLACEHOLDER and len(env.child.calls) == 2


def test_the_token_is_never_logged(env, caplog):
    caplog.set_level(logging.DEBUG)
    env.resolver('s')
    env.child.reply = lambda request: (_ for _ in ()).throw(RuntimeError(TOKEN))
    env.clock.now = NOW + 3600
    env.resolver('s')
    assert TOKEN not in caplog.text and caplog.records == []


@pytest.mark.real_acl
def test_processes_share_one_token_and_never_mint_twice_at_once(env):
    """Two resolvers stand for two Hermes processes of one profile: the second waits and takes the first's token."""
    entered, release = threading.Event(), threading.Event()

    def held(request):
        entered.set()
        release.wait(30)
        return 0, json.dumps(answer(request)).encode()
    env.child.reply = held
    other, results = env.make(), []
    first = threading.Thread(target=lambda: results.append(env.resolver('a')))
    first.start()
    assert entered.wait(30)
    second = threading.Thread(target=lambda: results.append(other('b')))
    second.start()
    second.join(0.2)
    assert second.is_alive()  # Held by the lock while the first mints.
    release.set()
    first.join(30)
    second.join(30)
    assert [result['GH_CONFIG_DIR'] for result in results] == [str(env.directory)] * 2
    assert len(env.child.calls) == 1 and hosts_token(env.hosts) == TOKEN


def test_a_process_with_an_older_view_never_writes_its_token_over_a_refusal(env):
    env.resolver('s')
    other = env.make()
    env.shared.policy = 'policy-2'
    env.child.reply = lambda request: REFUSAL
    other('s')
    assert hosts_token(env.hosts) == PLACEHOLDER and len(env.child.calls) == 2
    env.resolver('s')  # Reads the shared state: the refusal stands until its retry time.
    assert hosts_token(env.hosts) == PLACEHOLDER and len(env.child.calls) == 2


@pytest.mark.parametrize('edit', [
    {'ok': False}, {'operationId': str(uuid.uuid4())}, {'operation': 'identity'}, {'runtime': 'codex'},
    {'repositories': 'example/project'}, {'token': 'ghs bad'}, {'token': ''}, {'token': 7}, {'expiresAt': 7},
    {'expiresAt': '2026-12-15 10:00:00Z'}, {'expiresAt': '2026-13-15T10:00:00Z'}, {'expiresAt': iso(NOW)},
    {'extra': 1},
])
def test_an_inconsistent_answer_is_no_token(edit):
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    assert read_token.parse(json.dumps(answer(request, **edit)).encode(), 0, request, 'claude', NOW) is None


@pytest.mark.parametrize('error, expected', [
    ('policy-invalid', DENIED), ('policy-disabled', DENIED), ('auth-refused', DENIED), ('key-access-denied', DENIED),
    ('transport-failed', None), ('broker-timeout', None), (7, None),
])
def test_a_broker_refusal_is_told_apart_from_a_transport_failure(error, expected):
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    stdout = json.dumps({'ok': False, 'error': error}).encode()
    assert read_token.parse(stdout, 1, request, 'claude', NOW) == expected


def test_a_token_answer_needs_exit_zero_and_one_json_object():
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    good = json.dumps(answer(request)).encode()
    assert read_token.parse(good, 0, request, 'claude', NOW) == (TOKEN, NOW + 3600)
    assert read_token.parse(good, 1, request, 'claude', NOW) is None
    for stdout in (b'[]', b'{', b'\xff', b'null'):
        assert read_token.parse(stdout, 0, request, 'claude', NOW) is None
    del_field = {key: value for key, value in answer(request).items() if key != 'repositories'}
    assert read_token.parse(json.dumps(del_field).encode(), 0, request, 'claude', NOW) is None


@pytest.mark.parametrize('settings', [{'identity': 'none'}, {'timeout_seconds': 0}, {'node_path': 'node'}])
def test_mint_starts_no_broker_without_valid_settings(config, broker, child, settings):
    assert read_token.mint(runner.settings(config(values(broker, **settings))), Clock()) is None
    assert child.calls == []


def test_mint_without_an_entrypoint_starts_nothing(config, tmp_path, child):
    assert read_token.mint(runner.settings(config(values(tmp_path))), Clock()) is None
    assert child.calls == []


@pytest.mark.parametrize('error', [runner.ChildFailed('broker-timeout'), OSError('unavailable')])
def test_mint_maps_a_failed_child_to_no_answer(config, broker, monkeypatch, error):
    def run(*_args):
        raise error
    monkeypatch.setattr(runner, 'run_child', run)
    assert read_token.mint(runner.settings(config(values(broker))), Clock()) is None


def test_private_refuses_files_links_and_foreign_owners_and_narrows_wide_modes(tmp_path, monkeypatch):
    directory = tmp_path / 'gh'
    directory.mkdir(mode=0o755)
    os.chmod(directory, 0o755)
    info = os.lstat(directory)
    key = (info.st_dev, info.st_ino)
    monkeypatch.setattr(os, 'geteuid', lambda: info.st_uid + 1, raising=False)
    assert read_token.private(directory, windows=False) is None
    monkeypatch.setattr(os, 'geteuid', lambda: info.st_uid, raising=False)
    assert read_token.private(directory, windows=False) == key
    if os.name != 'nt':
        assert stat.S_IMODE(os.lstat(directory).st_mode) == 0o700
    file = tmp_path / 'file'
    file.write_text('')
    assert read_token.private(file, windows=False) is None
    monkeypatch.setattr(read_token, 'reparse', lambda info: True)
    assert read_token.private(directory, windows=False) is None


def test_private_restricts_a_windows_directory_once_per_identity(tmp_path, monkeypatch):
    directory = tmp_path / 'gh'
    directory.mkdir()
    info = os.lstat(directory)
    key, calls = (info.st_dev, info.st_ino), []
    monkeypatch.setattr(read_token, 'restrict', lambda path: calls.append(path) or len(calls) == 1)
    assert read_token.private(directory, windows=True) == key
    assert read_token.private(directory, windows=True, restricted=key) == key
    assert calls == [directory]
    assert read_token.private(directory, windows=True, restricted=(0, 0)) is None
    assert calls == [directory, directory]


def test_a_windows_reparse_point_is_told_by_its_attribute():
    assert read_token.reparse(SimpleNamespace(st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)) is True
    assert read_token.reparse(SimpleNamespace(st_file_attributes=stat.FILE_ATTRIBUTE_DIRECTORY)) is False
    assert read_token.reparse(SimpleNamespace()) is False


@pytest.mark.parametrize('outcome, expected', [
    (SimpleNamespace(returncode=0, stdout='ok', stderr=''), True),
    (SimpleNamespace(returncode=1, stdout='refused', stderr=''), False),
    (SimpleNamespace(returncode=0, stdout='ok', stderr='warning'), False),
    (OSError('no powershell'), False),
    (subprocess.TimeoutExpired('powershell', 60), False),
])
def test_restrict_runs_the_fixed_script_by_absolute_path(monkeypatch, tmp_path, outcome, expected):
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        if isinstance(outcome, Exception):
            raise outcome
        return outcome
    monkeypatch.setattr(subprocess, 'run', run)
    assert read_token.restrict(tmp_path) is expected
    [(argv, kwargs)] = calls
    assert argv == [read_token.POWERSHELL, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
                    read_token.RESTRICT_SCRIPT]
    assert argv[0] == 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    assert kwargs['input'] == str(tmp_path) and set(kwargs['env']) == {'SystemRoot', 'WINDIR', 'PSModulePath'}


def stat_of(path: Path, **edit):
    real = os.lstat(path)
    fields = {name: getattr(real, name) for name in ('st_mode', 'st_nlink', 'st_uid', 'st_dev', 'st_ino')}
    return SimpleNamespace(**{**fields, **edit})


@pytest.mark.parametrize('edit, windows, readable', [
    ({'st_mode': stat.S_IFREG | 0o600}, False, True),
    ({'st_mode': stat.S_IFREG | 0o640}, False, False),
    ({'st_mode': stat.S_IFREG | 0o600, 'st_uid': -5}, False, False),
    ({'st_mode': stat.S_IFREG | 0o644}, True, True),
    ({'st_mode': stat.S_IFREG | 0o600, 'st_nlink': 2}, True, False),
    ({'st_mode': stat.S_IFDIR | 0o700}, True, False),
    ({'st_mode': stat.S_IFREG | 0o600, 'st_file_attributes': stat.FILE_ATTRIBUTE_REPARSE_POINT}, True, False),
])
def test_verified_reads_only_a_private_regular_file(tmp_path, monkeypatch, edit, windows, readable):
    path = tmp_path / 'hosts.yml'
    path.write_bytes(b'content')
    fake, owner = stat_of(path, **edit), os.lstat(path).st_uid
    monkeypatch.setattr(os, 'geteuid', lambda: owner, raising=False)
    monkeypatch.setattr(os, 'lstat', lambda _path: fake)
    assert read_token.verified(path, windows) == (b'content' if readable else None)


def test_replace_writes_a_new_file_and_removes_its_temporary_file(tmp_path, monkeypatch):
    target = tmp_path / 'hosts.yml'
    read_token.replace(target, b'one')
    before = os.stat(target)
    read_token.replace(target, b'one')
    assert target.read_bytes() == b'one'
    if os.name != 'nt':
        assert os.stat(target).st_ino != before.st_ino and stat.S_IMODE(os.stat(target).st_mode) == 0o600
    monkeypatch.setattr(os, 'replace', refuse)
    with pytest.raises(PermissionError):
        read_token.replace(target, b'two')
    assert sorted(path.name for path in tmp_path.iterdir()) == ['hosts.yml'] and target.read_bytes() == b'one'


@pytest.mark.parametrize('windows', [False, True])
def test_the_lock_is_taken_and_released_with_the_platform_call(tmp_path, monkeypatch, windows):
    calls = []
    fcntl = types.ModuleType('fcntl')
    fcntl.LOCK_EX, fcntl.LOCK_UN = 'ex', 'un'
    fcntl.flock = lambda descriptor, operation: calls.append(operation)
    msvcrt = types.ModuleType('msvcrt')
    msvcrt.LK_LOCK, msvcrt.LK_UNLCK = 'lock', 'unlock'
    msvcrt.locking = lambda descriptor, mode, size: calls.append((mode, size))
    monkeypatch.setitem(sys.modules, 'fcntl', fcntl)
    monkeypatch.setitem(sys.modules, 'msvcrt', msvcrt)
    with read_token.exclusive(tmp_path, windows):
        calls.append('held')
    assert calls == ([('lock', 1), 'held', ('unlock', 1)] if windows else ['ex', 'held', 'un'])
    assert (tmp_path / read_token.LOCK).exists()


def test_a_lock_that_cannot_be_taken_is_no_publication(env, monkeypatch):
    monkeypatch.setattr(read_token, 'lock', refuse)
    assert env.resolver('s')['GH_CONFIG_DIR'] == REFUSED
    assert env.child.calls == []


def test_load_takes_only_a_state_that_document_wrote(tmp_path, monkeypatch):
    path = tmp_path / 'hosts.yml'
    assert read_token.load(path) is None  # No file yet.
    state = {'token': TOKEN, 'expires': NOW, 'retry': 0.0, 'revision': 'r'}
    monkeypatch.setattr(read_token, 'verified', lambda _path, _windows=False: read_token.document(**state))
    assert read_token.load(path) == state
    header = read_token.HEADER
    for data in (b'', b'github.com:\n', f'{header}[]\n'.encode(), f'{header}{{"token": null}}\n'.encode(),
                 read_token.document(**state) + b'\n', read_token.document(**{**state, 'token': 'ghs bad'}),
                 read_token.document(**{**state, 'token': 7}), read_token.document(**{**state, 'expires': 5}),
                 read_token.document(**{**state, 'retry': float('nan')}), b'\xff\n'):
        monkeypatch.setattr(read_token, 'verified', lambda _path, _windows=False, data=data: data)
        assert read_token.load(path) is None
    monkeypatch.setattr(read_token, 'verified', lambda _path, _windows=False: None)
    assert read_token.load(path) is None


def test_nothing_is_written_through_a_link_and_gh_gets_the_refused_path(env, tmp_path):
    target = tmp_path / 'operator-gh'
    target.mkdir()
    try:
        env.directory.symlink_to(target, target_is_directory=True)
    except OSError:  # Windows without the symlink privilege: a junction stands in for the link.
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(env.directory), str(target)], check=True, capture_output=True)
    assert env.resolver('s')['GH_CONFIG_DIR'] == REFUSED
    assert list(target.iterdir()) == [] and env.child.calls == []


def test_a_directory_that_cannot_be_created_gets_the_refused_path(env):
    env.home.rmdir()
    env.home.write_text('')
    assert env.resolver('s')['GH_CONFIG_DIR'] == REFUSED
    assert env.home.read_text() == ''


def test_a_first_publication_that_fails_gets_the_refused_path(env, monkeypatch):
    monkeypatch.setattr(os, 'replace', refuse)
    assert env.resolver('s')['GH_CONFIG_DIR'] == REFUSED
    assert not env.hosts.exists()


def test_a_failed_identity_change_never_leaves_the_old_identity_selected(env, monkeypatch):
    env.resolver('s')
    assert hosts_token(env.hosts) == TOKEN
    env.settings['identity'] = 'codex'
    monkeypatch.setattr(os, 'replace', refuse)
    assert env.resolver('s')['GH_CONFIG_DIR'] == REFUSED  # The directory still names the claude token.
    assert hosts_token(env.hosts) == TOKEN


def test_a_publication_that_does_not_read_back_gets_the_refused_path(env, monkeypatch):
    original = read_token.verified
    monkeypatch.setattr(read_token, 'verified', lambda path, windows: original(path, windows) + b'#')
    assert env.resolver('s')['GH_CONFIG_DIR'] == REFUSED


def test_a_directory_swapped_during_publication_gets_the_refused_path(env, monkeypatch):
    original, calls = read_token.private, []

    def swapped(directory, windows, restricted):
        calls.append(restricted)
        return original(directory, windows, restricted) if len(calls) == 1 else (0, 0)
    monkeypatch.setattr(read_token, 'private', swapped)
    assert env.resolver('s')['GH_CONFIG_DIR'] == REFUSED


def test_a_foreign_directory_gets_the_refused_path(env, monkeypatch):
    env.directory.mkdir()
    monkeypatch.setattr(read_token, 'private', lambda *_args: None)
    assert env.resolver('s')['GH_CONFIG_DIR'] == REFUSED
    assert env.child.calls == []


def gh(config_dir: str, *args: str) -> subprocess.CompletedProcess:
    process_env = {key: value for key, value in os.environ.items()
                   if key not in ('GH_TOKEN', 'GITHUB_TOKEN', *read_token.UNSET)}
    child_env = {**process_env, 'GH_CONFIG_DIR': config_dir, 'GH_NO_UPDATE_NOTIFIER': '1'}
    return subprocess.run([shutil.which('gh'), *args], env=child_env, capture_output=True, text=True, timeout=60,
                          check=False)


@pytest.mark.real_acl
def test_gh_reads_the_published_token_and_never_falls_through(env, tmp_path):
    """The real gh (on PATH; GitHub runners have it) resolves the published token, and the placeholder when there is none."""
    def gh_token():
        result = gh(env.resolver('s')['GH_CONFIG_DIR'], 'auth', 'token', '--hostname', 'github.com')
        assert result.returncode == 0
        return result.stdout.strip()
    assert gh_token() == TOKEN
    env.clock.now = NOW + 3600
    env.child.reply = lambda request: REFUSAL
    assert gh_token() == PLACEHOLDER


def test_gh_cannot_start_with_the_refused_path(tmp_path):
    """An empty configuration directory falls back to gh's keyring; the refused path stops gh instead."""
    empty = tmp_path / 'empty'
    empty.mkdir()
    assert gh(str(empty), 'config', 'get', 'git_protocol').returncode == 0
    for args in (('config', 'get', 'git_protocol'), ('auth', 'token', '--hostname', 'github.com')):
        result = gh(REFUSED, *args)
        assert result.returncode != 0 and result.stdout == ''
