"""The agent's gh reads GitHub with this profile's read-only App installation token, never the operator's login.

Hermes gives a session's subprocesses what a plugin's ``ctx.register_session_env`` resolver returns, but
first strips every Tier 1 credential from it, GH_TOKEN and GITHUB_TOKEN included, and no env_passthrough
setting brings them back (Hermes terminal_backends/local.py ``_inject_session_context_env``). gh also takes
a token from ``hosts.yml`` in GH_CONFIG_DIR, before any keyring. So the resolver sets GH_CONFIG_DIR to a
profile-owned directory whose ``hosts.yml`` holds the token of the broker's ``token.read``, minted again five
minutes before it expires, and unsets the enterprise variables that would point gh at another login.

Fail closed: without a valid token ``hosts.yml`` holds a fixed placeholder that is no credential, never
nothing, because gh falls back to the operator's keyring login when the config names no token; gh then
fails with HTTP 401. The token stays in memory and in that owner-only file; it is never logged or returned.
"""
import contextlib
import json
import os
import re
import stat
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path

from . import runner

# The variables the resolver sets; None unsets a name in the child.
NAMES = ('GH_CONFIG_DIR', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN')
UNSET = NAMES[1:]
# <profile home>/github-broker-gh: beside, never inside, the broker's private root (~/.hermes/github-broker).
DIRECTORY = 'github-broker-gh'
REFRESH = 300  # Seconds before expiry when the token is minted again.
RETRY = 60  # Seconds after a failed mint before the next attempt.
MINT_TIMEOUT = 60  # Upper bound of one mint, below the broker's timeout_seconds when that is lower.
PLACEHOLDER = 'hermes-github-broker-no-token'
TOKEN = re.compile(r'[-A-Za-z0-9_.]{1,4096}')
ISO = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z')
FIELDS = frozenset({'ok', 'operationId', 'operation', 'runtime', 'token', 'expiresAt', 'repositories'})
# Version 1 of gh's config: gh runs no multi-account migration, which would move the token to the keyring.
CONFIG = b'version: "1"\n'
JUNCTION = getattr(os.path, 'isjunction', lambda _path: False)


def enabled(get_config) -> bool:
    """read_token: default on when the profile has an identity; any value but false counts as on."""
    setting = get_config('read_token', None)
    if setting is None:
        return get_config('identity', 'none') in runner.IDENTITIES
    return setting is not False


def profile_home() -> Path:
    """The active Hermes profile's home (``HERMES_HOME``), as Hermes resolves it for this session."""
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:  # noqa: BLE001 - outside Hermes, fall back to its documented default
        return Path(os.environ.get('HERMES_HOME') or Path.home() / '.hermes')


def parse(stdout: bytes, code: int, request: dict, identity: str, now: float):
    """(token, expiry in epoch seconds) of a complete, unexpired token.read answer to `request`, or None."""
    try:
        answer = json.loads(stdout.decode('utf-8'))
    except ValueError:
        return None
    if not (code == 0 and isinstance(answer, dict) and set(answer) == FIELDS and answer['ok'] is True
            and answer['operationId'] == request['operationId'] and answer['operation'] == 'token.read'
            and answer['runtime'] == identity and isinstance(answer['repositories'], list)
            and isinstance(answer['token'], str) and TOKEN.fullmatch(answer['token'])
            and isinstance(answer['expiresAt'], str) and ISO.fullmatch(answer['expiresAt'])):
        return None
    try:
        expires = datetime.fromisoformat(answer['expiresAt'][:-1] + '+00:00').timestamp()
    except ValueError:
        return None  # ISO-shaped, yet no date (a 13th month).
    return (answer['token'], expires) if expires > now else None


def mint(configured: tuple, now: float):
    """(token, expiry) from the broker's token.read under `configured` (runner.settings), or None."""
    identity, node_setting, broker_setting, timeout, roots = configured
    if identity not in runner.IDENTITIES or not runner.valid_settings(node_setting, broker_setting, timeout, roots):
        return None
    located = runner.broker_argv(identity, node_setting, broker_setting)
    if located is None:
        return None
    argv, broker_dir = located
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    try:
        code, stdout = runner.run_child(argv, json.dumps(request).encode('utf-8'), str(broker_dir),
                                        min(timeout, MINT_TIMEOUT))
    except (runner.ChildFailed, OSError):
        return None
    return parse(stdout, code, request, identity, now)


def private(directory: Path, windows: bool = runner.WINDOWS) -> bool:
    """`directory` is a real directory (no link or junction) and, on POSIX, owned by this account and owner-only.

    On Windows the directory inherits the profile home's ACL (README). A POSIX directory of this account
    with wider modes is narrowed to 0700; one of another account is refused.
    """
    info = os.lstat(directory)
    if not stat.S_ISDIR(info.st_mode) or JUNCTION(directory):
        return False
    if windows:
        return True
    if info.st_uid != os.geteuid():
        return False
    if stat.S_IMODE(info.st_mode) != 0o700:
        os.chmod(directory, 0o700)
    return True


def replace(target: Path, data: bytes) -> None:
    """Write `data` to `target` atomically through an owner-only file, unless it already holds it."""
    with contextlib.suppress(OSError):
        if target.read_bytes() == data:
            return
    temp = target.with_name(f'.{target.name}.{uuid.uuid4().hex}.tmp')
    descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_BINARY', 0), 0o600)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(data)
        os.replace(temp, target)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temp)


def hosts(token: str) -> bytes:
    """gh's hosts.yml with `token` for github.com (a JSON string is a YAML string)."""
    return f'github.com:\n    oauth_token: {json.dumps(token)}\n    git_protocol: https\n'.encode('utf-8')


def publish(directory: Path, token, windows: bool = runner.WINDOWS) -> None:
    """gh's configuration in `directory`: the token, or the placeholder when there is none.

    Nothing is written into a directory that is not private (a link could lead to another config).
    """
    try:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not private(directory, windows):
            return
        replace(directory / 'config.yml', CONFIG)
        replace(directory / 'hosts.yml', hosts(token or PLACEHOLDER))
    except OSError:
        return  # gh keeps the last state; a failed write never widens it.


class SessionEnv:
    """The ``ctx.register_session_env`` resolver of one profile; it never raises and never logs."""

    def __init__(self, get_config, home=profile_home, clock=time.time):
        self._get_config, self._home, self._clock = get_config, home, clock
        self._lock = threading.Lock()
        self._configured, self._token, self._expires, self._retry = None, None, 0.0, 0.0

    def __call__(self, _session_id) -> dict:
        if not enabled(self._get_config):
            return {}
        directory = self._home() / DIRECTORY
        publish(directory, self.token())
        return {'GH_CONFIG_DIR': str(directory), **dict.fromkeys(UNSET)}

    def token(self):
        """The cached token, minted again within REFRESH seconds of its expiry; None while none is valid.

        A failed mint keeps a still valid token and waits RETRY seconds; changed settings drop the cache.
        """
        configured = runner.settings(self._get_config)
        with self._lock:
            now = self._clock()
            if configured != self._configured:
                self._configured, self._token, self._expires, self._retry = configured, None, 0.0, 0.0
            if now >= self._expires - REFRESH and now >= self._retry:
                try:
                    minted = mint(configured, now)
                except Exception:  # noqa: BLE001 - a resolver that raises would leave gh on the operator's login
                    minted = None
                if minted is None:
                    self._retry = now + RETRY
                else:
                    self._token, self._expires = minted
            return self._token if now < self._expires else None
