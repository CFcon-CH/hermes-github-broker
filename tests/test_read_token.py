"""The session environment that gives the agent's gh the App's read-only token and never the operator's login."""
import ctypes
import hashlib
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import sys
import time
import types
import uuid
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from plugin import read_token, runner
from plugin.read_token import DENIED, DIRECTORY, PLACEHOLDER, REFRESH, REFUSED, RETIRE, RETRY, Refused, SessionEnv

TOKEN = 'ghs_syntheticReadOnly.0'
NOW = 1_800_000_000.0
NODE = sys.executable
POLICY = hashlib.sha256(b'policy-1').hexdigest()
CHANGED = hashlib.sha256(b'policy-2').hexdigest()
REFUSAL = (1, b'{"ok":false,"error":"policy-invalid"}')
TRANSPORT = (1, b'{"ok":false,"error":"transport-failed"}')
WORKER = Path(__file__).resolve().parent / 'read_token_worker.py'


def iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


def answer(request: dict, runtime: str = 'claude', **edit) -> dict:
    body = {'ok': True, 'operationId': request['operationId'], 'operation': 'token.read', 'runtime': runtime,
            'token': TOKEN, 'expiresAt': iso(NOW + 3600), 'repositories': ['example/project'],
            'policyRevision': POLICY}
    return {**body, **edit}


def token_answer(**edit):
    return lambda request: (0, json.dumps(answer(request, **edit)).encode())


@pytest.fixture
def broker(tmp_path):
    directory = tmp_path / 'broker'
    directory.mkdir()
    for identity in runner.IDENTITIES:
        (directory / f'github-{identity}.mts').write_text('', encoding='utf-8')
    return directory


@pytest.fixture
def child(monkeypatch):
    """Answers each broker start with `reply(request)` (default: a valid token for `policy`) and records it."""
    state = SimpleNamespace(calls=[], reply=None, policy=POLICY)

    def run(argv, data, cwd, timeout):
        request = json.loads(data)
        state.calls.append(SimpleNamespace(argv=argv, request=request, cwd=cwd, timeout=timeout))
        if state.reply:
            return state.reply(request)
        return 0, json.dumps(answer(request, policyRevision=state.policy)).encode()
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
    """A resolver over mutable settings and policy (child.policy), a profile home under tmp_path and a clock.

    On Windows only tests marked real_acl run the PowerShell ACL script (seconds per start); the others
    take each directory as restricted.
    """
    if 'real_acl' not in request.keywords:
        monkeypatch.setattr(read_token, 'restrict', lambda _path: None)
    settings, clock, home = values(broker), Clock(), tmp_path / 'profile'
    home.mkdir()
    state = SimpleNamespace(settings=settings, clock=clock, home=home, child=child, directory=home / DIRECTORY)
    state.make = lambda: SessionEnv(config(settings), home=lambda: home, clock=clock, policy=lambda: child.policy)
    state.resolver = state.make()
    state.resolve = lambda: state.resolver('s')['GH_CONFIG_DIR']
    return state


def hosts_token(generation) -> str:
    lines = (Path(generation) / 'hosts.yml').read_text(encoding='utf-8').splitlines()
    assert lines[0] == 'github.com:' and lines[2] == '    git_protocol: https' and len(lines) == 3
    return json.loads(lines[1].removeprefix('    oauth_token: '))


def stored(env) -> dict:
    return json.loads((env.directory / read_token.STATE).read_text(encoding='utf-8'))


def generations(env) -> list:
    return sorted(path.name for path in env.directory.iterdir() if path.name.startswith('g-'))


def refuse(*_args, **_kwargs):
    raise PermissionError('refused')


def messages(caplog) -> list:
    return [record.getMessage() for record in caplog.records]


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


def test_a_failing_hermes_home_is_refused_not_replaced_by_the_default(monkeypatch, caplog, child):
    module = types.ModuleType('hermes_constants')
    module.get_hermes_home = refuse
    monkeypatch.setitem(sys.modules, 'hermes_constants', module)
    with pytest.raises(PermissionError):
        read_token.profile_home()
    assert SessionEnv(claude_settings)('s')['GH_CONFIG_DIR'] == REFUSED
    assert messages(caplog) == ['github-broker: read_token: finding the profile home failed (PermissionError)']


def test_only_a_missing_hermes_module_falls_back_to_the_default(monkeypatch, tmp_path, caplog, child):
    monkeypatch.setitem(sys.modules, 'hermes_constants', types.ModuleType('hermes_constants'))
    with pytest.raises(ImportError) as missing_name:
        read_token.profile_home()
    assert type(missing_name.value) is ImportError  # A missing name is no missing module.
    assert SessionEnv(claude_settings)('s')['GH_CONFIG_DIR'] == REFUSED
    monkeypatch.delitem(sys.modules, 'hermes_constants')
    (tmp_path / 'hermes_constants.py').write_text('import hermes_github_broker_missing_dependency\n', encoding='utf-8')
    monkeypatch.syspath_prepend(str(tmp_path))
    with pytest.raises(ModuleNotFoundError, match='hermes_github_broker_missing_dependency'):
        read_token.profile_home()
    assert SessionEnv(claude_settings)('s')['GH_CONFIG_DIR'] == REFUSED
    assert messages(caplog) == [
        'github-broker: read_token: finding the profile home failed (ImportError)',
        'github-broker: read_token: finding the profile home failed (ModuleNotFoundError)']


def test_the_account_home_is_the_password_entry_on_posix_and_the_profile_on_windows(monkeypatch, tmp_path):
    pwd = types.ModuleType('pwd')
    pwd.getpwuid = lambda uid: SimpleNamespace(pw_dir=str(tmp_path / f'account-{uid}'))
    monkeypatch.setitem(sys.modules, 'pwd', pwd)
    monkeypatch.setattr(os, 'geteuid', lambda: 7, raising=False)
    assert read_token.account_home(windows=False) == tmp_path / 'account-7'
    monkeypatch.setattr(read_token, 'profile_directory', lambda: str(tmp_path / 'profile'))
    assert read_token.account_home(windows=True) == tmp_path / 'profile'


def windows_dlls(calls: list, opened=True, found=True):
    """A ctypes.WinDLL stand-in: OpenProcessToken, GetUserProfileDirectoryW and CloseHandle record their calls."""
    def load(name, use_last_error):
        assert use_last_error

        def open_token(handle, access, _token):
            calls.append(('open', handle.value, access))
            return opened

        def profile(_token, buffer, _size):
            calls.append(('profile',))
            buffer.value = 'C:\\Users\\agent'
            return found
        return SimpleNamespace(OpenProcessToken=open_token, GetUserProfileDirectoryW=profile,
                               CloseHandle=lambda _token: calls.append(('close',)))
    return load


def test_the_windows_profile_is_the_token_profile_directory():
    calls = []
    assert read_token.profile_directory(windows_dlls(calls)) == 'C:\\Users\\agent'
    assert calls == [('open', ctypes.c_void_p(-1).value, 8), ('profile',), ('close',)]  # GetCurrentProcess()
    calls.clear()
    with pytest.raises(OSError, match='^OpenProcessToken failed$'):
        read_token.profile_directory(windows_dlls(calls, opened=False))
    assert [call[0] for call in calls] == ['open']
    calls.clear()
    with pytest.raises(OSError, match='^GetUserProfileDirectoryW failed$'):
        read_token.profile_directory(windows_dlls(calls, found=False))
    assert calls[1:] == [('profile',), ('close',)]


@pytest.mark.skipif(os.name != 'nt', reason='the Windows API exists only on Windows')
def test_the_real_windows_profile_directory_exists():
    assert Path(read_token.profile_directory()).is_dir()


def test_the_policy_revision_is_the_hash_of_the_broker_policy(tmp_path):
    root = tmp_path / '.hermes' / 'github-broker'
    root.mkdir(parents=True)
    assert read_token.policy_revision(lambda: tmp_path, windows=True) is None
    (root / 'policy.json').mkdir()
    assert read_token.policy_revision(lambda: tmp_path, windows=True) is None  # No regular file.
    (root / 'policy.json').rmdir()
    (root / 'policy.json').write_bytes(b'{"version":2}')
    assert read_token.policy_revision(lambda: tmp_path, windows=True) == hashlib.sha256(b'{"version":2}').hexdigest()

    def unknown():
        raise KeyError('no password entry')
    assert read_token.policy_revision(unknown) is None


def test_a_policy_over_the_broker_limit_is_refused_not_hashed_in_part(tmp_path):
    root = tmp_path / '.hermes' / 'github-broker'
    root.mkdir(parents=True)
    limit = 65536  # config.mts: readProtected(root, 'policy.json', 65536)
    assert read_token.MAX_FILE == limit
    (root / 'policy.json').write_bytes(b'a' * limit)
    assert read_token.policy_revision(lambda: tmp_path, windows=True) == hashlib.sha256(b'a' * limit).hexdigest()
    (root / 'policy.json').write_bytes(b'a' * limit + b'b')  # One byte over: no hash of its first 65536 bytes.
    assert read_token.policy_revision(lambda: tmp_path, windows=True) is None


@pytest.mark.parametrize('mode, readable', [(0o600, True), (0o400, True), (0o700, True), (0o640, False),
                                            (0o602, False), (0o620, False)])
def test_the_policy_is_read_with_the_broker_mode_check(tmp_path, monkeypatch, mode, readable):
    path = tmp_path / 'policy.json'
    path.write_bytes(b'content')
    fake, owner = stat_of(path, st_mode=stat.S_IFREG | mode), os.lstat(path).st_uid
    monkeypatch.setattr(os, 'geteuid', lambda: owner, raising=False)
    monkeypatch.setattr(os, 'lstat', lambda _path: fake)
    assert read_token.verified(path, False, read_token.OWNER_ONLY) == (b'content' if readable else None)
    assert read_token.verified(path, False) == (b'content' if mode == 0o600 else None)


@pytest.mark.real_acl
def test_resolver_hands_out_a_private_generation_and_unsets_other_logins(env):
    result = env.resolver('session-1')
    generation = Path(result['GH_CONFIG_DIR'])
    assert result == {'GH_CONFIG_DIR': str(generation), 'GH_HOST': None, 'GH_ENTERPRISE_TOKEN': None,
                      'GITHUB_ENTERPRISE_TOKEN': None}
    assert generation.parent == env.directory and read_token.GENERATION.fullmatch(generation.name)
    assert set(result) == set(read_token.NAMES) and TOKEN not in json.dumps(result)
    assert hosts_token(generation) == TOKEN
    assert (generation / 'config.yml').read_bytes() == b'version: "1"\n'
    assert sorted(path.name for path in env.directory.iterdir()) == ['.lock', generation.name, 'state.json']
    assert sorted(path.name for path in generation.iterdir()) == ['config.yml', 'hosts.yml']
    # The secret is stored once: state.json holds only what is no credential.
    assert TOKEN not in (env.directory / 'state.json').read_text(encoding='utf-8')
    assert stored(env) == {'current': generation.name, 'live': {generation.name: NOW + 3600}, 'retry': NOW + RETRY,
                           'revision': stored(env)['revision']}
    if os.name != 'nt':
        for path in (env.directory, generation):
            assert stat.S_IMODE(os.stat(path).st_mode) == 0o700
        for path in (generation / 'config.yml', generation / 'hosts.yml', env.directory / 'state.json'):
            assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    [call] = env.child.calls
    assert set(call.request) == {'operationId', 'operation'} and call.request['operation'] == 'token.read'
    assert uuid.UUID(call.request['operationId']).version == 4
    assert call.argv == [os.path.realpath(NODE), os.path.realpath(env.settings['broker_dir'] + '/github-claude.mts')]
    assert call.cwd == os.path.realpath(env.settings['broker_dir']) and call.timeout == read_token.MINT_TIMEOUT


def test_a_short_broker_timeout_bounds_the_mint(env):
    env.settings['timeout_seconds'] = 5
    env.resolve()
    assert env.child.calls[0].timeout == 5


def test_disabled_resolver_sets_nothing_and_starts_nothing(env):
    env.settings['read_token'] = False
    assert env.resolver('s') == {}
    assert env.child.calls == [] and not env.directory.exists()


def test_a_generation_is_handed_out_unchanged_until_a_new_one_replaces_it(env):
    first = Path(env.resolve())
    before = {name: os.stat(first / name) for name in ('config.yml', 'hosts.yml')}
    assert [env.resolve() for _ in range(3)] == [str(first)] * 3
    env.clock.now = NOW + 3600 - REFRESH - 1
    assert env.resolve() == str(first) and len(env.child.calls) == 1
    env.clock.now = NOW + 3600 - REFRESH
    env.child.reply = token_answer(token='ghs_next', expiresAt=iso(NOW + 7200))
    second = Path(env.resolve())
    assert second != first and hosts_token(second) == 'ghs_next' and len(env.child.calls) == 2
    # A child started earlier still reads exactly what it was given.
    assert hosts_token(first) == TOKEN
    for name, info in before.items():
        assert (os.stat(first / name).st_mtime_ns, os.stat(first / name).st_ino) == (info.st_mtime_ns, info.st_ino)
    assert stored(env)['live'] == {first.name: NOW + 3600, second.name: NOW + 7200}


def test_a_failed_refresh_keeps_the_valid_generation_and_waits_before_retrying(env):
    first = env.resolve()
    env.child.reply = lambda request: TRANSPORT
    env.clock.now = NOW + 3600 - 60
    assert env.resolve() == first and len(env.child.calls) == 2
    env.clock.now += RETRY - 1
    assert env.resolve() == first and len(env.child.calls) == 2
    # Expired and still failing: the refused path, never a configuration without a token.
    env.clock.now = NOW + 3600
    assert env.resolve() == REFUSED and len(env.child.calls) == 3


def test_a_slow_failing_refresh_hands_out_the_old_token_only_while_it_is_valid(env):
    first = env.resolve()

    def slow(until):
        def reply(_request):
            env.clock.now = until
            return TRANSPORT
        return reply
    env.clock.now = NOW + 3400
    env.child.reply = slow(NOW + 3410)
    assert env.resolve() == first
    env.clock.now = NOW + 3410 + RETRY
    env.child.reply = slow(NOW + 3600)  # The mint outlasted the token: checked again after it.
    assert env.resolve() == REFUSED
    assert hosts_token(first) == TOKEN and len(env.child.calls) == 3


def test_a_refusal_drops_a_still_valid_token_at_once(env):
    first = env.resolve()
    env.child.reply = lambda request: REFUSAL
    env.clock.now = NOW + 3600 - 60
    assert env.resolve() == REFUSED and len(env.child.calls) == 2
    assert stored(env)['current'] is None and hosts_token(first) == TOKEN  # Running children keep theirs.


@pytest.mark.parametrize('reply', [REFUSAL, (1, b'{"ok":false,"error":"provider-refused"}')])
def test_a_policy_change_mints_again_and_its_refusal_denies_at_once(env, reply):
    env.resolve()
    env.child.reply = lambda request: reply
    env.resolve()
    assert len(env.child.calls) == 1
    env.child.policy = CHANGED  # token.read or a repository removed from the policy
    assert env.resolve() == REFUSED and len(env.child.calls) == 2


def test_a_policy_that_changes_during_the_mint_publishes_nothing(env, caplog):
    caplog.set_level(logging.WARNING)

    def changing(request):
        env.child.policy = CHANGED  # The broker read the new policy; the plugin measured the old one.
        return 0, json.dumps(answer(request, policyRevision=CHANGED)).encode()
    env.child.reply = changing
    assert env.resolve() == REFUSED and generations(env) == []
    assert 'github-broker: read_token: the policy changed during token.read; its token is not used' in messages(caplog)
    env.child.reply = None  # The next call measures the new policy and mints for it.
    assert hosts_token(env.resolve()) == TOKEN and len(env.child.calls) == 2


def test_a_token_checked_against_another_policy_is_not_used(env):
    env.child.reply = token_answer(policyRevision=CHANGED)
    assert env.resolve() == REFUSED and generations(env) == []


def test_a_failed_mint_fails_closed(env):
    env.child.reply = lambda request: REFUSAL
    assert env.resolve() == REFUSED and generations(env) == []


def test_a_mint_that_raises_fails_closed_and_names_only_the_exception_type(env, caplog):
    caplog.set_level(logging.WARNING)

    def boom(request):
        raise RuntimeError(TOKEN)
    env.child.reply = boom
    assert env.resolve() == REFUSED
    assert messages(caplog) == ['github-broker: read_token: token.read failed (RuntimeError)']


def test_expiry_and_the_next_attempt_count_from_after_a_slow_mint(env):
    def slow(request):
        env.clock.now = NOW + 3600  # The mint outlasted the token it brought.
        return 0, json.dumps(answer(request)).encode()
    env.child.reply = slow
    assert env.resolve() == REFUSED and len(env.child.calls) == 1
    env.child.reply = None
    env.clock.now = NOW + 3600 + RETRY - 1
    env.resolve()
    assert len(env.child.calls) == 1
    env.clock.now = NOW + 3600 + RETRY
    env.child.reply = token_answer(expiresAt=iso(NOW + 9000))
    assert hosts_token(env.resolve()) == TOKEN and len(env.child.calls) == 2


def test_changed_settings_drop_the_cached_token(env):
    first = env.resolve()
    env.child.reply = lambda request: (0, json.dumps(answer(request, 'codex', token='ghs_other')).encode())
    env.settings['identity'] = 'codex'
    second = env.resolve()
    assert second != first and hosts_token(second) == 'ghs_other' and len(env.child.calls) == 2
    env.settings['identity'] = 'none'
    env.settings['read_token'] = True
    assert env.resolve() == REFUSED and len(env.child.calls) == 2


def test_expired_generations_lose_their_token_and_keep_their_directory(env, caplog):
    caplog.set_level(logging.WARNING)
    first = Path(env.resolve())
    env.clock.now = NOW + 3600 - REFRESH
    env.child.reply = token_answer(token='ghs_next', expiresAt=iso(NOW + 7200))
    second = Path(env.resolve())
    env.clock.now = NOW + 3600 + RETIRE - 1
    env.resolve()
    assert hosts_token(first) == TOKEN
    env.clock.now = NOW + 3600 + RETIRE
    assert env.resolve() == str(second)
    # A child still pointed at the first generation gets HTTP 401, never the keyring.
    assert hosts_token(first) == PLACEHOLDER and (first / 'config.yml').read_bytes() == read_token.CONFIG
    assert hosts_token(second) == 'ghs_next' and stored(env)['live'] == {second.name: NOW + 7200}
    # The current generation too, once it expired without a new one; a removed one has nothing to retire.
    env.child.reply = lambda request: TRANSPORT
    shutil.rmtree(second)
    env.clock.now = NOW + 7200 + RETIRE
    assert env.resolve() == REFUSED
    assert stored(env)['live'] == {} and stored(env)['current'] is None
    assert f'github-broker: read_token: {second.name} is gone; nothing to retire' in messages(caplog)


def test_a_generation_that_cannot_be_retired_stays_listed_and_is_retried(env, monkeypatch, caplog):
    first = Path(env.resolve())
    env.child.reply = lambda request: TRANSPORT
    env.clock.now = NOW + 3600 + RETIRE
    original = read_token.replace

    def failing(target, data):
        if target.name == 'hosts.yml':
            raise PermissionError('locked')
        return original(target, data)
    monkeypatch.setattr(read_token, 'replace', failing)
    assert env.resolve() == REFUSED
    assert stored(env)['live'] == {first.name: NOW + 3600} and hosts_token(first) == TOKEN
    assert f'github-broker: read_token: {first.name} keeps its expired token (PermissionError)' in messages(caplog)
    monkeypatch.setattr(read_token, 'replace', original)
    assert env.resolve() == REFUSED
    assert stored(env)['live'] == {} and hosts_token(first) == PLACEHOLDER


def test_a_policy_changed_after_the_broker_read_it_publishes_nothing(env, caplog):
    def late(request):  # The broker checked the old policy; it changes before the plugin hashes it again.
        env.child.policy = CHANGED
        return 0, json.dumps(answer(request, policyRevision=POLICY)).encode()
    env.child.reply = late
    assert env.resolve() == REFUSED and generations(env) == []
    assert 'github-broker: read_token: the policy changed during token.read; its token is not used' in messages(caplog)


def test_a_policy_changed_before_a_cached_hand_out_is_refused_and_minted_again(env, caplog):
    first = env.resolve()
    policies = iter([POLICY, CHANGED])  # Measured at the start of the call, then again before the hand-out.
    resolver = SessionEnv(env.resolver._get_config, home=lambda: env.home, clock=env.clock,
                          policy=lambda: next(policies, CHANGED))
    assert resolver('s')['GH_CONFIG_DIR'] == REFUSED and len(env.child.calls) == 1
    assert 'github-broker: read_token: the policy changed before the hand-out' in messages(caplog)
    env.child.policy = CHANGED
    env.child.reply = token_answer(policyRevision=CHANGED, token='ghs_next')
    second = resolver('s')['GH_CONFIG_DIR']
    assert second != first and hosts_token(second) == 'ghs_next' and len(env.child.calls) == 2


def test_a_policy_changed_after_the_final_state_write_is_refused_and_minted_again(env, monkeypatch, caplog):
    original = SessionEnv.commit

    def commit(self, directory, state, written, created=None):
        data = original(self, directory, state, written, created)
        if state['current'] is not None:  # The final write named the new generation; now the policy changes.
            env.child.policy = CHANGED
        return data
    monkeypatch.setattr(SessionEnv, 'commit', commit)
    assert env.resolve() == REFUSED and len(env.child.calls) == 1
    assert messages(caplog) == ['github-broker: read_token: the policy changed before the hand-out']
    second = env.resolve()  # The stored revision is the old policy's: the next call mints again.
    assert second != REFUSED and len(env.child.calls) == 2 and stored(env)['current'] == Path(second).name


def test_a_refusal_after_the_final_state_write_is_durable_when_the_policy_reverts(env, monkeypatch, caplog):
    original = SessionEnv.commit

    def commit(self, directory, state, written, created=None):
        data = original(self, directory, state, written, created)
        if state['current'] is not None:  # The final write named the new generation; now the policy changes.
            env.child.policy = CHANGED
        return data
    monkeypatch.setattr(SessionEnv, 'commit', commit)
    assert env.resolve() == REFUSED and len(env.child.calls) == 1
    assert stored(env)['current'] is None
    monkeypatch.setattr(SessionEnv, 'commit', original)
    env.child.policy = POLICY  # Back to the stored revision: the refused generation is not handed out again.
    resolver = env.make()
    assert resolver('s')['GH_CONFIG_DIR'] == REFUSED and len(env.child.calls) == 1  # Within RETRY: no mint.
    env.clock.now = NOW + RETRY
    second = resolver('s')['GH_CONFIG_DIR']
    assert second != REFUSED and len(env.child.calls) == 2 and stored(env)['current'] == Path(second).name


def withdraw_writes(monkeypatch, real, armed=(True,)):
    """While `armed[0]`, make every state write fail, and the hosts.yml writes too unless `real`; returns the
    original read_token.replace."""
    original = read_token.replace

    def replace(target, data, check=None):
        if armed[0] and (target.name == read_token.STATE or not real):
            raise PermissionError('refused')
        return original(target, data, check)
    monkeypatch.setattr(read_token, 'replace', replace)
    return original


def test_a_refusal_whose_clearing_write_fails_withdraws_the_generation(env, monkeypatch, caplog):
    first = Path(env.resolve())
    env.child.policy = CHANGED  # Another revision clears the current generation; that state write fails.
    original = withdraw_writes(monkeypatch, real=True)
    assert env.resolve() == REFUSED and len(env.child.calls) == 1
    assert stored(env)['current'] == first.name and hosts_token(first) == PLACEHOLDER
    monkeypatch.setattr(read_token, 'replace', original)
    env.child.policy = POLICY  # The old policy returns: the state still names the generation, which holds no token.
    assert env.make()('s')['GH_CONFIG_DIR'] == REFUSED and stored(env)['current'] is None
    assert len(env.child.calls) == 1
    assert messages(caplog)[-1] == f'github-broker: read_token: {first.name} does not read back'
    env.clock.now = NOW + RETRY  # The next call mints a new generation.
    second = env.make()('s')['GH_CONFIG_DIR']
    assert second not in (REFUSED, str(first)) and hosts_token(second) == TOKEN and len(env.child.calls) == 2


def test_a_post_commit_refusal_whose_clearing_write_fails_withdraws_the_generation(env, monkeypatch, caplog):
    armed, commit = [False], SessionEnv.commit
    withdraw_writes(monkeypatch, real=True, armed=armed)

    def final(self, directory, state, written, created=None):
        data = commit(self, directory, state, written, created)
        if state['current'] is not None:  # The final write named the new generation; now the policy changes.
            env.child.policy = CHANGED
            armed[0] = True  # And the write that clears it fails.
        return data
    monkeypatch.setattr(SessionEnv, 'commit', final)
    assert env.resolve() == REFUSED and len(env.child.calls) == 1
    (name,) = generations(env)
    assert stored(env)['current'] == name and hosts_token(env.directory / name) == PLACEHOLDER
    assert messages(caplog) == ['github-broker: read_token: publication failed (PermissionError)']
    armed[0] = False
    env.child.policy = POLICY  # The old policy returns: a second resolver does not hand out the old generation.
    assert env.make()('s')['GH_CONFIG_DIR'] == REFUSED and stored(env)['current'] is None
    assert len(env.child.calls) == 1


def test_a_generation_that_cannot_be_withdrawn_is_logged_and_refused(env, monkeypatch, caplog):
    first = Path(env.resolve())
    env.child.policy = CHANGED
    withdraw_writes(monkeypatch, real=False)
    assert env.resolve() == REFUSED and hosts_token(first) == TOKEN
    assert messages(caplog)[-3:] == [
        f'github-broker: read_token: {first.name} keeps its expired token (PermissionError)',
        f'github-broker: read_token: {first.name} could not be withdrawn after a failed state write',
        'github-broker: read_token: publication failed (PermissionError)']


def test_retirement_writes_nothing_through_a_generation_that_is_no_real_one(env, tmp_path, caplog):
    first = Path(env.resolve())
    env.child.reply = lambda request: TRANSPORT
    env.clock.now = NOW + 3600 + RETIRE
    shutil.rmtree(first)
    first.mkdir()
    (first / 'hosts.yml').mkdir()  # No regular file.
    assert env.resolve() == REFUSED and stored(env)['live'] == {first.name: NOW + 3600}
    assert f'github-broker: read_token: {first.name} is no real generation; nothing is written through it' in \
        messages(caplog)
    shutil.rmtree(first)
    first.write_bytes(b'')  # No directory.
    assert env.resolve() == REFUSED and stored(env)['live'] == {first.name: NOW + 3600}
    if os.name != 'nt':  # A link to a generation elsewhere is not followed.
        elsewhere = tmp_path / 'elsewhere'
        elsewhere.mkdir()
        (elsewhere / 'hosts.yml').write_bytes(b'outside')
        first.unlink()
        first.symlink_to(elsewhere, target_is_directory=True)
        assert env.resolve() == REFUSED and stored(env)['live'] == {first.name: NOW + 3600}
        assert os.listdir(elsewhere) == ['hosts.yml'] and (elsewhere / 'hosts.yml').read_bytes() == b'outside'


def test_real_takes_neither_a_link_nor_a_reparse_point(tmp_path, monkeypatch):
    assert read_token.real(tmp_path, stat.S_ISDIR) and not read_token.real(tmp_path, stat.S_ISREG)
    fake = stat_of(tmp_path, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
    monkeypatch.setattr(os, 'lstat', lambda _path: fake)
    assert not read_token.real(tmp_path, stat.S_ISDIR)


@pytest.mark.parametrize('reply', [
    lambda request: (0, b'{"ok":true}'), lambda request: (0, b'not json'),
    lambda request: (1, b'{"ok":false,"error":"broker-timeout"}'),
    lambda request: (_ for _ in ()).throw(runner.ChildFailed('broker-timeout')),
    lambda request: (_ for _ in ()).throw(RuntimeError('unexpected')),
])
def test_anything_but_transport_failed_drops_a_still_valid_generation(env, reply):
    first = env.resolve()
    env.child.reply = reply
    env.clock.now = NOW + 3600 - 60
    assert env.resolve() == REFUSED and stored(env)['current'] is None
    env.child.reply = lambda request: TRANSPORT  # The dropped generation is not reused, even on a transient failure.
    env.clock.now += RETRY
    assert env.resolve() == REFUSED and len(env.child.calls) == 3 and hosts_token(first) == TOKEN


def test_invalid_settings_drop_a_still_valid_generation(env, monkeypatch):
    env.resolve()
    monkeypatch.setattr(runner, 'broker_argv', lambda *_args: None)
    env.clock.now = NOW + 3600 - 60
    assert env.resolve() == REFUSED and stored(env)['current'] is None and len(env.child.calls) == 1


def test_a_transient_failure_after_a_policy_change_does_not_reinstate_the_old_generation(env):
    env.resolve()
    env.clock.now = NOW + 3600 - 60

    def changing(request):
        env.child.policy = CHANGED
        return TRANSPORT
    env.child.reply = changing
    assert env.resolve() == REFUSED and stored(env)['current'] is None


def state_writes(monkeypatch, fail):
    """Make the state writes numbered in `fail` (from 1) raise; the others and every other file pass."""
    original, count = read_token.replace, [0]

    def replace(target, data, check=None):
        if target.name == read_token.STATE:
            count[0] += 1
            if count[0] in fail:
                raise PermissionError('refused')
        return original(target, data, check)
    monkeypatch.setattr(read_token, 'replace', replace)
    return count


def test_a_refusal_whose_final_state_write_fails_stays_a_refusal_for_every_resolver(env, monkeypatch):
    first = env.resolve()
    env.clock.now = NOW + 3600 - 60
    env.child.reply = lambda request: REFUSAL
    state_writes(monkeypatch, {2})  # The denial before the mint is written; the final state is not.
    assert env.resolve() == REFUSED
    assert stored(env)['current'] is None and hosts_token(first) == TOKEN
    # Another process sees the durable denial: a transient failure gives the old generation no way back.
    env.child.reply = lambda request: TRANSPORT
    assert env.make()('s')['GH_CONFIG_DIR'] == REFUSED and stored(env)['current'] is None


def test_no_mint_without_a_durable_denial(env, monkeypatch, caplog):
    first = env.resolve()
    env.clock.now = NOW + 3600 - 60
    state_writes(monkeypatch, {1, 2})
    assert env.resolve() == REFUSED and len(env.child.calls) == 1
    assert stored(env)['current'] == Path(first).name  # Unchanged: nothing was minted or denied.
    assert messages(caplog) == ['github-broker: read_token: publication failed (PermissionError)']


def test_a_generation_whose_state_cannot_be_written_is_removed_and_never_handed_out(env, monkeypatch):
    state_writes(monkeypatch, {2})
    assert env.resolve() == REFUSED
    assert generations(env) == [] and stored(env)['current'] is None and len(env.child.calls) == 1


def test_an_unchanged_state_is_not_written_again(env, monkeypatch):
    first = env.resolve()
    count = state_writes(monkeypatch, set())
    assert [env.resolve() for _ in range(3)] == [first] * 3 and count[0] == 0


def test_the_expiry_is_checked_again_right_before_the_hand_out(env, monkeypatch):
    first = env.resolve()
    original = read_token.replace

    def slow(target, data):  # The state write outlasts the token.
        env.clock.now = NOW + 3600
        return original(target, data)
    env.clock.now = NOW + 3600 - REFRESH - 1
    monkeypatch.setattr(read_token, 'replace', slow)
    monkeypatch.setattr(read_token, 'encode', lambda state: uuid.uuid4().bytes)  # Always a write.
    assert env.resolve() == REFUSED and len(env.child.calls) == 1 and hosts_token(first) == TOKEN


def test_the_checked_identities_follow_the_listed_generations(env):
    first = Path(env.resolve())
    assert set(env.resolver._checked) == {env.directory, first}
    env.child.reply = lambda request: TRANSPORT
    env.clock.now = NOW + 3600 + RETIRE
    assert env.resolve() == REFUSED and set(env.resolver._checked) == {env.directory}


def test_the_token_is_never_logged(env, caplog):
    caplog.set_level(logging.DEBUG)
    env.resolve()
    env.child.reply = lambda request: (_ for _ in ()).throw(RuntimeError(TOKEN))
    env.clock.now = NOW + 3600
    env.resolve()
    assert caplog.records and TOKEN not in caplog.text


def test_two_processes_share_one_mint_through_the_lock(tmp_path, broker):
    """Two OS processes of one profile: the second waits for the lock while the first mints, then takes its token."""
    home, marks = tmp_path / 'profile', tmp_path / 'marks'
    home.mkdir()
    marks.mkdir()

    def start():
        return subprocess.Popen([sys.executable, str(WORKER), str(home), str(broker), str(marks), POLICY, '3'],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    first = start()
    deadline = time.monotonic() + 30
    while not list(marks.iterdir()) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert list(marks.iterdir()), first.communicate()
    second = start()
    time.sleep(1)
    assert second.poll() is None  # Held by the lock while the first mints.
    outputs = [process.communicate(timeout=60) for process in (first, second)]
    assert [process.returncode for process in (first, second)] == [0, 0], outputs
    results = [json.loads(stdout)['GH_CONFIG_DIR'] for stdout, _stderr in outputs]
    assert results[0] == results[1] and Path(results[0]).parent == home / DIRECTORY
    assert len(list(marks.iterdir())) == 1 and hosts_token(results[0]) == TOKEN


def test_a_process_with_an_older_view_never_hands_out_a_token_over_a_refusal(env):
    env.resolve()
    other = env.make()
    env.child.policy = CHANGED
    env.child.reply = lambda request: REFUSAL
    assert other('s')['GH_CONFIG_DIR'] == REFUSED and len(env.child.calls) == 2
    assert env.resolve() == REFUSED and len(env.child.calls) == 2  # The refusal stands until its retry time.


@pytest.mark.parametrize('edit', [
    {'ok': False}, {'operationId': str(uuid.uuid4())}, {'operation': 'identity'}, {'runtime': 'codex'},
    {'repositories': 'example/project'}, {'token': 'ghs bad'}, {'token': ''}, {'token': 7}, {'expiresAt': 7},
    {'expiresAt': '2026-12-15 10:00:00Z'}, {'expiresAt': '2026-13-15T10:00:00Z'}, {'expiresAt': iso(NOW)},
    {'policyRevision': 'abc'}, {'policyRevision': POLICY.upper()}, {'policyRevision': None}, {'extra': 1},
])
def test_an_inconsistent_answer_is_no_token(edit):
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    assert read_token.parse(json.dumps(answer(request, **edit)).encode(), 0, request, 'claude', NOW) == DENIED


@pytest.mark.parametrize('error, expected', [
    ('policy-invalid', DENIED), ('policy-disabled', DENIED), ('auth-refused', DENIED), ('key-access-denied', DENIED),
    ('provider-refused', DENIED), ('transport-failed', None), ('broker-timeout', DENIED), (7, DENIED),
    (['x'], DENIED),
])
def test_only_transport_failed_is_transient(error, expected):
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    stdout = json.dumps({'ok': False, 'error': error}).encode()
    assert read_token.parse(stdout, 1, request, 'claude', NOW) == expected


@pytest.mark.parametrize('code, edit, expected', [
    (1, {}, None),
    (1, {'operationId': 'ID', 'runtime': 'claude', 'operation': 'token.read', 'cause': 'http-5xx'}, DENIED),
    (1, {'operationId': 'ID'}, DENIED), (1, {'cause': 'http-5xx'}, DENIED), (1, {'extra': 1}, DENIED),
    (2, {}, DENIED), (-1, {}, DENIED), (1, {'ok': 0}, DENIED), (1, {'error': 'Transport-failed'}, DENIED),
    (0, {}, DENIED), (2, {'ok': True}, DENIED), (1, {'ok': None}, DENIED), (1, {'ok': 'false'}, DENIED),
    (1, {'operationId': str(uuid.uuid4())}, DENIED), (1, {'runtime': 'codex'}, DENIED),
    (1, {'operation': 'identity'}, DENIED), (1, {'reason': 'no-such-reason'}, DENIED), (1, {'runtime': 7.5}, DENIED),
])
def test_a_transient_failure_needs_exit_one_and_exactly_the_broker_error(caplog, code, edit, expected):
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    edit = {key: request['operationId'] if value == 'ID' else value for key, value in edit.items()}
    stdout = json.dumps({'ok': False, 'error': 'transport-failed', **edit}).encode()
    assert read_token.parse(stdout, code, request, 'claude', NOW) == expected
    logged = 'token.read failed: transport-failed' if expected is None else 'token.read gave no valid answer'
    assert messages(caplog) == [f'github-broker: read_token: {logged}']
    assert read_token.parse(b'transport-failed', 1, request, 'claude', NOW) == DENIED
    assert read_token.parse(b'[]', 1, request, 'claude', NOW) == DENIED


def test_a_repeated_key_is_no_valid_answer(caplog):
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    twice = b'{"ok":false,"error":"provider-refused","error":"transport-failed"}'
    assert read_token.parse(twice, 1, request, 'claude', NOW) == DENIED
    assert read_token.parse(b'{"ok":false,"ok":false,"error":"transport-failed"}', 1, request, 'claude', NOW) == DENIED
    good = json.dumps(answer(request))
    assert read_token.parse(good[:-1].encode() + b',"token":"ghs_other"}', 0, request, 'claude', NOW) == DENIED
    assert messages(caplog) == ['github-broker: read_token: token.read gave no valid answer'] * 3


def test_a_token_answer_needs_exit_zero_and_one_json_object():
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    good = json.dumps(answer(request)).encode()
    assert read_token.parse(good, 0, request, 'claude', NOW) == (TOKEN, NOW + 3600, POLICY)
    assert read_token.parse(good, 1, request, 'claude', NOW) == DENIED
    for stdout in (b'[]', b'{', b'\xff', b'null'):
        assert read_token.parse(stdout, 0, request, 'claude', NOW) == DENIED
    del_field = {key: value for key, value in answer(request).items() if key != 'repositories'}
    assert read_token.parse(json.dumps(del_field).encode(), 0, request, 'claude', NOW) == DENIED


@pytest.mark.parametrize('settings', [{'identity': 'none'}, {'timeout_seconds': 0}, {'node_path': 'node'}])
def test_mint_starts_no_broker_without_valid_settings(config, broker, child, settings):
    assert read_token.mint(runner.settings(config(values(broker, **settings))), Clock()) == DENIED
    assert child.calls == []


def test_mint_without_an_entrypoint_starts_nothing(config, tmp_path, child):
    assert read_token.mint(runner.settings(config(values(tmp_path))), Clock()) == DENIED
    assert child.calls == []


@pytest.mark.parametrize('error, logged', [(runner.ChildFailed('broker-timeout'), 'broker-timeout'),
                                           (OSError('unavailable'), 'OSError')])
def test_mint_maps_a_failed_child_to_a_denial(config, broker, monkeypatch, caplog, error, logged):
    def run(*_args):
        raise error
    monkeypatch.setattr(runner, 'run_child', run)
    assert read_token.mint(runner.settings(config(values(broker))), Clock()) == DENIED
    assert messages(caplog) == [f'github-broker: read_token: token.read gave no answer ({logged})']


def test_private_refuses_files_links_and_foreign_owners_and_sets_exactly_0700(tmp_path, monkeypatch):
    directory = tmp_path / 'gh'
    directory.mkdir(mode=0o755)
    os.chmod(directory, 0o755)
    info = os.lstat(directory)
    key = (info.st_dev, info.st_ino)
    monkeypatch.setattr(os, 'geteuid', lambda: info.st_uid + 1, raising=False)
    with pytest.raises(Refused, match='^gh belongs to another account$'):
        read_token.private(directory, windows=False)
    monkeypatch.setattr(os, 'geteuid', lambda: info.st_uid, raising=False)
    assert read_token.private(directory, windows=False) == key
    if os.name != 'nt':
        assert stat.S_IMODE(os.lstat(directory).st_mode) == 0o700
    file = tmp_path / 'file'
    file.write_text('')
    with pytest.raises(Refused, match='^file is no real directory$'):
        read_token.private(file, windows=False)
    monkeypatch.setattr(read_token, 'reparse', lambda info: True)
    with pytest.raises(Refused):
        read_token.private(directory, windows=False)


def test_private_restricts_a_windows_directory_once_per_identity(tmp_path, monkeypatch):
    directory = tmp_path / 'gh'
    directory.mkdir()
    info = os.lstat(directory)
    key, calls = (info.st_dev, info.st_ino), []
    monkeypatch.setattr(read_token, 'restrict', calls.append)
    assert read_token.private(directory, windows=True) == key
    assert read_token.private(directory, windows=True, known=key) == key
    assert calls == [directory]
    assert read_token.private(directory, windows=True, known=(key[0], key[1] + 1)) == key
    assert calls == [directory, directory]


def test_a_windows_reparse_point_is_told_by_its_attribute():
    assert read_token.reparse(SimpleNamespace(st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)) is True
    assert read_token.reparse(SimpleNamespace(st_file_attributes=stat.FILE_ATTRIBUTE_DIRECTORY)) is False
    assert read_token.reparse(SimpleNamespace()) is False


@pytest.mark.parametrize('outcome, reason', [
    (SimpleNamespace(returncode=0, stdout='ok', stderr=''), None),
    (SimpleNamespace(returncode=1, stdout='refused:owner', stderr=''), 'gh: ACL refused:owner (exit 1)'),
    (SimpleNamespace(returncode=1, stdout='refused:System.UnauthorizedAccessException:-2147024891', stderr=''),
     'gh: ACL refused:System.UnauthorizedAccessException:-2147024891 (exit 1)'),
    (SimpleNamespace(returncode=1, stdout=r'refused:C:\Users\someone', stderr=''),
     'gh: ACL an unexpected answer (exit 1)'),
    (SimpleNamespace(returncode=0, stdout='ok', stderr='warning'), 'gh: ACL an unexpected answer (exit 0)'),
    (OSError('no powershell'), 'the ACL script did not run (OSError)'),
    (subprocess.TimeoutExpired('powershell', 60), 'the ACL script did not run (TimeoutExpired)'),
])
def test_restrict_runs_the_fixed_script_and_names_why_it_refused(monkeypatch, tmp_path, outcome, reason):
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        if isinstance(outcome, Exception):
            raise outcome
        return outcome
    monkeypatch.setattr(subprocess, 'run', run)
    directory = tmp_path / 'gh'
    if reason is None:
        assert read_token.restrict(directory) is None
    else:
        with pytest.raises(Refused) as refused:
            read_token.restrict(directory)
        assert str(refused.value) == reason
    [(argv, kwargs)] = calls
    assert argv == [read_token.POWERSHELL, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
                    read_token.RESTRICT_SCRIPT]
    assert argv[0] == 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    assert kwargs['input'] == str(directory) and set(kwargs['env']) == {'SystemRoot', 'WINDIR', 'PSModulePath'}


def stat_of(path: Path, **edit):
    real = os.lstat(path)
    fields = {name: getattr(real, name) for name in ('st_mode', 'st_nlink', 'st_uid', 'st_dev', 'st_ino')}
    return SimpleNamespace(**{**fields, **edit})


@pytest.mark.parametrize('edit, windows, readable', [
    ({'st_mode': stat.S_IFREG | 0o600}, False, True),
    ({'st_mode': stat.S_IFREG | 0o640}, False, False),
    ({'st_mode': stat.S_IFREG | 0o400}, False, False),
    ({'st_mode': stat.S_IFREG | 0o700}, False, False),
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


def test_replace_writes_a_new_0600_file_and_removes_its_temporary_file(tmp_path, monkeypatch):
    target = tmp_path / 'hosts.yml'
    if os.name != 'nt':
        monkeypatch.setattr(os, 'umask', os.umask)
        previous = os.umask(0o777)  # Even a umask that would leave no permission.
        try:
            read_token.replace(target, b'one')
        finally:
            os.umask(previous)
        assert stat.S_IMODE(os.stat(target).st_mode) == 0o600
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


def test_a_lock_that_cannot_be_taken_is_no_publication(env, monkeypatch, caplog):
    monkeypatch.setattr(read_token, 'lock', refuse)
    assert env.resolve() == REFUSED
    assert env.child.calls == []
    assert messages(caplog) == ['github-broker: read_token: publication failed (PermissionError)']


def test_load_takes_only_a_state_that_the_resolver_stored(tmp_path, monkeypatch):
    path = tmp_path / 'state.json'
    assert read_token.load(path) is None  # No file yet.
    name = 'g-' + '0' * 32
    state = {'current': name, 'live': {name: NOW}, 'retry': 0.0, 'revision': 'r'}

    def holding(data):
        monkeypatch.setattr(read_token, 'verified', lambda _path, _windows=False: data)
    holding(json.dumps(state).encode())
    assert read_token.load(path) == state
    for edit in ({'current': None}, {'live': {}, 'current': None}):
        holding(json.dumps({**state, **edit}).encode())
        assert read_token.load(path) == {**state, **edit}
    for data in (b'', b'[]', b'\xff', json.dumps({**state, 'extra': 1}), json.dumps({**state, 'revision': 7}),
                 json.dumps({**state, 'retry': 5}), json.dumps({**state, 'live': []}),
                 json.dumps({**state, 'live': {'../hosts': NOW}, 'current': None}),
                 json.dumps({**state, 'live': {name: 'soon'}}), json.dumps({**state, 'current': 'g-' + '1' * 32}),
                 json.dumps({**state, 'current': [name]}), json.dumps({key: state[key] for key in ('live', 'retry')})):
        holding(data.encode() if isinstance(data, str) else data)
        assert read_token.load(path) is None, data
    holding(None)
    assert read_token.load(path) is None
    holding(json.dumps(state).replace('0.0', 'NaN').encode())
    assert read_token.load(path) is None


def test_nothing_is_written_through_a_link_and_gh_gets_the_refused_path(env, tmp_path):
    target = tmp_path / 'operator-gh'
    target.mkdir()
    try:
        env.directory.symlink_to(target, target_is_directory=True)
    except OSError:  # Windows without the symlink privilege: a junction stands in for the link.
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(env.directory), str(target)], check=True, capture_output=True)
    assert env.resolve() == REFUSED
    assert list(target.iterdir()) == [] and env.child.calls == []


def test_a_directory_that_cannot_be_created_gets_the_refused_path(env):
    env.home.rmdir()
    env.home.write_text('')
    assert env.resolve() == REFUSED
    assert env.home.read_text() == ''


def test_nothing_is_handed_out_when_no_file_can_be_written(env, monkeypatch, caplog):
    monkeypatch.setattr(os, 'replace', refuse)
    assert env.resolve() == REFUSED
    assert generations(env) == [] and not (env.directory / read_token.STATE).exists()
    assert messages(caplog) == ['github-broker: read_token: publication failed (PermissionError)']


def test_a_generation_that_cannot_be_written_leaves_nothing_behind_and_waits_to_mint_again(env, monkeypatch, caplog):
    def unwritable(_token):
        raise OSError('disk full')
    monkeypatch.setattr(read_token, 'hosts', unwritable)
    assert env.resolve() == REFUSED and env.resolve() == REFUSED
    assert generations(env) == [] and stored(env)['current'] is None and len(env.child.calls) == 1
    assert messages(caplog) == ['github-broker: read_token: publication failed (OSError)']


def test_a_failed_identity_change_never_hands_out_the_old_identity(env, monkeypatch):
    first = env.resolve()
    env.settings['identity'] = 'codex'
    monkeypatch.setattr(os, 'replace', refuse)
    assert env.resolve() == REFUSED
    assert hosts_token(first) == TOKEN


@pytest.mark.parametrize('damage', [
    lambda generation: (generation / 'hosts.yml').write_text('github.com:\n', encoding='utf-8'),
    lambda generation: (generation / 'config.yml').unlink(),
    lambda generation: shutil.rmtree(generation),
])
def test_a_generation_that_does_not_read_back_is_never_handed_out_again(env, caplog, damage):
    caplog.set_level(logging.WARNING)
    generation = Path(env.resolve())
    damage(generation)
    assert env.resolve() == REFUSED
    assert stored(env)['current'] is None and env.resolve() == REFUSED and len(env.child.calls) == 1
    assert len(caplog.records) == 1 and TOKEN not in caplog.text
    env.clock.now = NOW + RETRY
    replacement = env.resolve()
    assert replacement != str(generation) and hosts_token(replacement) == TOKEN


def test_a_foreign_directory_gets_the_refused_path(env, monkeypatch, caplog):
    def foreign(directory, *_args):
        raise Refused(f'{directory.name} belongs to another account')
    monkeypatch.setattr(read_token, 'private', foreign)
    assert env.resolve() == REFUSED
    assert env.child.calls == []
    assert messages(caplog) == ['github-broker: read_token: github-broker-gh belongs to another account']


def windows_resolver(env, monkeypatch, restrict):
    """The resolver on its Windows path (ACL script `restrict`), the platform lock taken as held."""
    monkeypatch.setattr(read_token, 'restrict', restrict)
    monkeypatch.setattr(read_token, 'lock', lambda _descriptor, _windows: lambda: None)
    return SessionEnv(env.resolver._get_config, home=lambda: env.home, clock=env.clock,
                      policy=lambda: env.child.policy, windows=True)


def test_windows_checks_every_directory_once_and_hands_out_its_generation(env, monkeypatch):
    checked, made = [], []
    original = Path.mkdir

    def mkdir(path, mode=0o777, **kwargs):
        made.append((path.name, mode))
        return original(path, mode, **kwargs)
    monkeypatch.setattr(Path, 'mkdir', mkdir)
    resolver = windows_resolver(env, monkeypatch, lambda path: checked.append((path, sorted(os.listdir(path)))))
    generation = resolver('s')['GH_CONFIG_DIR']
    assert hosts_token(generation) == TOKEN and resolver('s')['GH_CONFIG_DIR'] == generation
    # The generation is restricted before its token is written and checked again, files included, before
    # its first hand-out; later calls of this process take it as checked.
    files = ['config.yml', 'hosts.yml']
    [temp] = [name for path, names in checked for name in names if name.endswith('.tmp')]
    assert re.fullmatch(r'\.hosts\.yml\.[0-9a-f]{32}\.tmp', temp)
    assert [(path, names) for path, names in checked if path != env.directory] == [
        (Path(generation), []), (Path(generation), sorted(['config.yml', temp])), (Path(generation), files)]
    assert checked[0][0] == env.directory
    # The generation inherits the directory's single rule: no mode that Python turns into an ACL of its own.
    assert (Path(generation).name, 0o777) in made



@pytest.mark.parametrize('windows', [False, True])
def test_create_restricts_a_windows_generation_before_its_token_is_written(tmp_path, monkeypatch, windows):
    seen = []

    def restrict(path):  # Every file it sees is still empty or holds no token.
        seen.append({name: (path / name).read_bytes() for name in sorted(os.listdir(path))})
    monkeypatch.setattr(read_token, 'restrict', restrict)
    name = read_token.create(tmp_path, TOKEN, windows)
    assert hosts_token(tmp_path / name) == TOKEN
    if windows:
        [empty, with_temp] = seen
        temp = (set(with_temp) - {'config.yml'}).pop()
        assert empty == {} and with_temp == {'config.yml': read_token.CONFIG, temp: b''}
    else:
        assert seen == []


def test_a_temporary_file_refused_by_its_acl_check_never_holds_the_token(tmp_path, monkeypatch):
    seen = []

    def refused(path):
        seen.append(sorted(os.listdir(path)))
        if len(seen) == 2:
            raise Refused(f'{path.name}: ACL refused:file-owner (exit 1)')
    monkeypatch.setattr(read_token, 'restrict', refused)
    with pytest.raises(Refused):
        read_token.create(tmp_path, TOKEN, windows=True)
    assert list(tmp_path.iterdir()) == [] and len(seen) == 2


def test_a_generation_whose_restriction_fails_is_removed_before_any_token_is_written(tmp_path, monkeypatch):
    def refused(path):
        raise Refused(f'{path.name}: ACL refused:owner (exit 1)')
    monkeypatch.setattr(read_token, 'restrict', refused)
    with pytest.raises(Refused):
        read_token.create(tmp_path, TOKEN, windows=True)
    assert list(tmp_path.iterdir()) == []

def test_a_generation_refused_by_its_acl_check_is_not_handed_out(env, monkeypatch, caplog):
    def refused(directory):
        if directory.name.startswith('g-'):
            raise Refused(f'{directory.name}: ACL refused:file-rule (exit 1)')
    resolver = windows_resolver(env, monkeypatch, refused)
    assert resolver('s')['GH_CONFIG_DIR'] == REFUSED
    [message] = messages(caplog)
    assert re.fullmatch(r'github-broker: read_token: g-[0-9a-f]{32}: ACL refused:file-rule \(exit 1\)', message)


def broken_settings(key, default=None):
    raise RuntimeError(TOKEN)


def claude_settings(key, default=None):
    return 'claude' if key == 'identity' else default


@pytest.mark.parametrize('get_config, home, logged', [
    (broken_settings, Path, 'reading the settings failed (RuntimeError)'),
    (claude_settings, refuse, 'finding the profile home failed (PermissionError)'),
])
def test_a_failure_before_the_publication_still_fails_closed(caplog, child, get_config, home, logged):
    result = SessionEnv(get_config, home=home)('s')
    assert result == {'GH_CONFIG_DIR': REFUSED, **dict.fromkeys(read_token.UNSET)}
    assert messages(caplog) == [f'github-broker: read_token: {logged}'] and child.calls == []


def gh(config_dir: str, *args: str, home=None) -> subprocess.CompletedProcess:
    process_env = {key: value for key, value in os.environ.items()
                   if key not in ('GH_TOKEN', 'GITHUB_TOKEN', *read_token.UNSET)}
    if home is not None:  # The same account, its home variables on an empty directory, no session bus.
        process_env.update({name: str(home) for name in ('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
                                                         'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME')})
        process_env.pop('DBUS_SESSION_BUS_ADDRESS', None)
    child_env = {**process_env, 'GH_CONFIG_DIR': config_dir, 'GH_NO_UPDATE_NOTIFIER': '1'}
    return subprocess.run([shutil.which('gh'), *args], env=child_env, capture_output=True, text=True, timeout=60,
                          check=False)


@pytest.mark.real_acl
def test_gh_reads_the_published_token_and_never_falls_through(env, tmp_path):
    """The real gh (on PATH; GitHub runners have it) resolves the published token, and nothing once it is refused."""
    result = gh(env.resolve(), 'auth', 'token', '--hostname', 'github.com')
    assert result.returncode == 0 and result.stdout.strip() == TOKEN
    env.clock.now = NOW + 3600
    env.child.reply = lambda request: REFUSAL
    result = gh(env.resolve(), 'auth', 'token', '--hostname', 'github.com')
    assert result.returncode != 0 and result.stdout == ''


def test_gh_cannot_start_with_the_refused_path(tmp_path):
    """An empty configuration directory falls back to gh's keyring; the refused path stops gh instead."""
    empty = tmp_path / 'empty'
    empty.mkdir()
    assert gh(str(empty), 'config', 'get', 'git_protocol').returncode == 0
    for args in (('config', 'get', 'git_protocol'), ('auth', 'token', '--hostname', 'github.com')):
        result = gh(REFUSED, *args)
        assert result.returncode != 0 and result.stdout == ''


KEYRING = 'operator-keyring-login'


def gh_credential(environment: dict):
    """The github.com token gh would choose (cli/cli ActiveToken): GH_TOKEN or GITHUB_TOKEN, then hosts.yml in
    GH_CONFIG_DIR, then the keyring. A configuration file that is missing counts as empty, as in gh; one that
    cannot be read for another reason stops gh (None)."""
    token = environment.get('GH_TOKEN') or environment.get('GITHUB_TOKEN')
    if token or not environment.get('GH_CONFIG_DIR'):
        return token or KEYRING
    texts = []
    for name in ('config.yml', 'hosts.yml'):
        try:
            texts.append((Path(environment['GH_CONFIG_DIR']) / name).read_text(encoding='utf-8'))
        except FileNotFoundError:
            texts.append('')
        except OSError:
            return None
    match = re.search(r'oauth_token: "([^"]+)"', texts[1])
    return match.group(1) if match else KEYRING


def test_the_gh_model_falls_back_exactly_where_gh_does(tmp_path):
    assert gh_credential({}) == KEYRING
    assert gh_credential({'GH_CONFIG_DIR': str(tmp_path / 'missing')}) == KEYRING
    assert gh_credential({'GH_CONFIG_DIR': str(tmp_path), 'GH_TOKEN': 'ghs_env'}) == 'ghs_env'
    assert gh_credential({'GH_CONFIG_DIR': REFUSED}) is None


def broken_publication(monkeypatch, env, failure):
    if failure == 'write':
        monkeypatch.setattr(os, 'replace', refuse)
    elif failure == 'acl':
        def acl(directory):
            raise Refused(f'{directory.name}: ACL refused:owner (exit 1)')
        return windows_resolver(env, monkeypatch, acl)
    elif failure == 'lock':
        monkeypatch.setattr(read_token, 'lock', refuse)
    elif failure == 'mint':
        env.child.reply = lambda request: (_ for _ in ()).throw(RuntimeError('broker'))
    else:
        monkeypatch.setattr(read_token, 'verified', lambda *_args: None)
    return env.resolver


@pytest.mark.parametrize('failure, logged', [
    ('write', r'publication failed \(PermissionError\)'), ('acl', r'github-broker-gh: ACL refused:owner \(exit 1\)'),
    ('lock', r'publication failed \(PermissionError\)'), ('mint', r'token\.read failed \(RuntimeError\)'),
    ('read-back', r'g-[0-9a-f]{32} does not read back'),
])
def test_a_failed_publication_reaches_no_credential_end_to_end(env, monkeypatch, caplog, failure, logged):
    """An injected failure flows through the resolver into the model of gh's choice of credential: none, never
    the keyring. No real gh is needed here."""
    resolver = broken_publication(monkeypatch, env, failure)
    session = {'GH_TOKEN': None, 'GITHUB_TOKEN': None, **resolver('s')}  # Hermes strips both tokens.
    environment = {key: value for key, value in session.items() if value is not None}
    assert environment == {'GH_CONFIG_DIR': REFUSED}
    assert gh_credential(environment) is None
    assert any(re.fullmatch(f'github-broker: read_token: {logged}', message) for message in messages(caplog))


def test_the_real_gh_finds_no_credential_on_the_refused_path_with_empty_home_variables(tmp_path):
    """The real gh (on PATH; GitHub runners have it) with the refused path, run as the same OS account with
    only its home variables (HOME, USERPROFILE, APPDATA, XDG_*) pointed at an empty directory."""
    account = tmp_path / 'account'
    account.mkdir()
    result = gh(REFUSED, 'auth', 'token', '--hostname', 'github.com', home=account)
    assert result.returncode != 0 and result.stdout == ''
