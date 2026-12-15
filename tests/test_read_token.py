"""The session environment that gives the agent's gh the App's read-only token and never the operator's login."""
import json
import logging
import os
import shutil
import stat
import subprocess
import sys
import types
import uuid
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from plugin import read_token, runner
from plugin.read_token import DIRECTORY, PLACEHOLDER, REFRESH, RETRY, SessionEnv

TOKEN = 'ghs_syntheticReadOnly.0'
NOW = 1_800_000_000.0
NODE = sys.executable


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
def env(tmp_path, broker, child, config):
    """A resolver over mutable settings, a profile home under tmp_path and a settable clock."""
    settings, clock, home = values(broker), Clock(), tmp_path / 'profile'
    home.mkdir()
    resolver = SessionEnv(config(settings), home=lambda: home, clock=clock)
    return SimpleNamespace(resolver=resolver, settings=settings, clock=clock, home=home, child=child,
                           directory=home / DIRECTORY, hosts=home / DIRECTORY / 'hosts.yml')


def hosts_token(path: Path) -> str:
    text = path.read_text(encoding='utf-8')
    assert text.startswith('github.com:\n    oauth_token: ') and text.endswith('\n    git_protocol: https\n')
    return json.loads(text.splitlines()[1].split(': ', 1)[1])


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
    env.child.reply = lambda request: (1, b'{"ok":false,"error":"transport-failed"}')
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


def test_a_failed_mint_fails_closed_with_the_placeholder(env):
    env.child.reply = lambda request: (1, b'{"ok":false,"error":"policy-invalid"}')
    assert env.resolver('s')['GH_CONFIG_DIR'] == str(env.directory)
    assert hosts_token(env.hosts) == PLACEHOLDER


def test_a_mint_that_raises_fails_closed(env):
    def boom(request):
        raise RuntimeError(TOKEN)
    env.child.reply = boom
    assert env.resolver('s')['GH_CONFIG_DIR'] == str(env.directory)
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


@pytest.mark.parametrize('edit', [
    {'ok': False}, {'operationId': str(uuid.uuid4())}, {'operation': 'identity'}, {'runtime': 'codex'},
    {'repositories': 'example/project'}, {'token': 'ghs bad'}, {'token': ''}, {'token': 7}, {'expiresAt': 7},
    {'expiresAt': '2026-12-15 10:00:00Z'}, {'expiresAt': '2026-13-15T10:00:00Z'}, {'expiresAt': iso(NOW)},
    {'extra': 1},
])
def test_an_inconsistent_answer_is_no_token(edit):
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    assert read_token.parse(json.dumps(answer(request, **edit)).encode(), 0, request, 'claude', NOW) is None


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
    assert read_token.mint(runner.settings(config(values(broker, **settings))), NOW) is None
    assert child.calls == []


def test_mint_without_an_entrypoint_starts_nothing(config, tmp_path, child):
    assert read_token.mint(runner.settings(config(values(tmp_path))), NOW) is None
    assert child.calls == []


@pytest.mark.parametrize('error', [runner.ChildFailed('broker-timeout'), OSError('unavailable')])
def test_mint_maps_a_failed_child_to_no_token(config, broker, monkeypatch, error):
    def run(*_args):
        raise error
    monkeypatch.setattr(runner, 'run_child', run)
    assert read_token.mint(runner.settings(config(values(broker))), NOW) is None


def test_private_refuses_links_and_foreign_owners_and_narrows_wide_modes(tmp_path, monkeypatch):
    directory = tmp_path / 'gh'
    directory.mkdir(mode=0o755)
    os.chmod(directory, 0o755)
    owner = os.lstat(directory).st_uid
    monkeypatch.setattr(os, 'geteuid', lambda: owner + 1, raising=False)
    assert read_token.private(directory, windows=False) is False
    monkeypatch.setattr(os, 'geteuid', lambda: owner, raising=False)
    assert read_token.private(directory, windows=False) is True
    if os.name != 'nt':
        assert stat.S_IMODE(os.lstat(directory).st_mode) == 0o700
    assert read_token.private(directory, windows=False) is True
    assert read_token.private(directory, windows=True) is True
    file = tmp_path / 'file'
    file.write_text('')
    assert read_token.private(file, windows=True) is False
    monkeypatch.setattr(read_token, 'JUNCTION', lambda path: True)
    assert read_token.private(directory, windows=True) is False


def test_nothing_is_written_through_a_link(tmp_path):
    target = tmp_path / 'operator-gh'
    target.mkdir()
    link = tmp_path / 'link'
    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError:  # Windows without the symlink privilege: a junction stands in for the link.
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(target)], check=True, capture_output=True)
    read_token.publish(link, TOKEN)
    assert list(target.iterdir()) == []


def test_publish_leaves_a_directory_it_cannot_create(tmp_path):
    blocker = tmp_path / 'file'
    blocker.write_text('')
    read_token.publish(blocker / 'gh', TOKEN)
    assert blocker.read_text() == ''


def test_replace_skips_unchanged_content_and_removes_its_temporary_file(tmp_path, monkeypatch):
    target = tmp_path / 'hosts.yml'
    read_token.replace(target, b'one')
    before = os.stat(target)
    read_token.replace(target, b'one')
    assert os.stat(target).st_ino == before.st_ino and target.read_bytes() == b'one'

    def refuse(_source, _target):
        raise PermissionError('busy')
    monkeypatch.setattr(os, 'replace', refuse)
    with pytest.raises(PermissionError):
        read_token.replace(target, b'two')
    assert sorted(path.name for path in tmp_path.iterdir()) == ['hosts.yml'] and target.read_bytes() == b'one'


def test_publish_swallows_a_failed_write(env, monkeypatch):
    env.resolver('s')
    monkeypatch.setattr(os, 'replace', lambda *_args: (_ for _ in ()).throw(PermissionError('busy')))
    env.clock.now = NOW + 3600
    env.child.reply = lambda request: (1, b'{"ok":false,"error":"policy-invalid"}')
    assert env.resolver('s')['GH_CONFIG_DIR'] == str(env.directory)
    assert hosts_token(env.hosts) == TOKEN  # The last state stays; the next spawn writes again.


def test_gh_reads_the_published_token_and_never_falls_through(env, tmp_path):
    """The real gh (on PATH; GitHub runners have it) resolves the published token, and the placeholder when there is none."""
    process_env = {key: value for key, value in os.environ.items()
                   if key not in ('GH_TOKEN', 'GITHUB_TOKEN', *read_token.UNSET)}

    def gh_token():
        result = env.resolver('s')
        child_env = {**process_env, 'GH_CONFIG_DIR': result['GH_CONFIG_DIR'], 'GH_NO_UPDATE_NOTIFIER': '1'}
        return subprocess.run([shutil.which('gh'), 'auth', 'token', '--hostname', 'github.com'], env=child_env,
                              capture_output=True, text=True, timeout=60, check=True).stdout.strip()
    assert gh_token() == TOKEN
    env.clock.now = NOW + 3600
    env.child.reply = lambda request: (1, b'{"ok":false,"error":"auth-refused"}')
    assert gh_token() == PLACEHOLDER
