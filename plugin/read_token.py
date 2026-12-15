"""The agent's gh reads GitHub with this profile's read-only App installation token, never the operator's login.

Hermes gives a session's subprocesses what a plugin's ``ctx.register_session_env`` resolver returns, but
first strips every Tier 1 credential from it, GH_TOKEN and GITHUB_TOKEN included, and no env_passthrough
setting brings them back (Hermes terminal_backends/local.py ``_inject_session_context_env``). gh also takes
a token from ``hosts.yml`` in GH_CONFIG_DIR, before any keyring. So the resolver sets GH_CONFIG_DIR to a
profile-owned directory whose ``hosts.yml`` holds the token of the broker's ``token.read``, minted again five
minutes before it expires, and unsets the enterprise variables that would point gh at another login.

Fail closed: gh falls back to the operator's keyring login when its configuration names no token, and so
does a gh without GH_CONFIG_DIR. So the resolver always sets GH_CONFIG_DIR, and only to one of two places:
the profile's directory once this call has written it and read it back as private and holding either a
valid token or a fixed placeholder that is no credential (gh fails with HTTP 401), or REFUSED, a path gh
cannot load at all (gh fails at start). The token stays in memory and in that owner-only file; it is never
logged or returned.

``hosts.yml`` is also the cache that every Hermes process of the profile shares: its first line, a YAML
comment, records the token's expiry, the next mint attempt and a revision of the settings and the broker's
policy. A process reads, mints and writes it under one lock held across processes, so none writes an older
token over a newer one or over the placeholder, and a changed policy or a refusal reaches every process.
"""
import contextlib
import hashlib
import json
import math
import os
import re
import stat
import subprocess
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
# A GH_CONFIG_DIR that gh cannot read, so it stops instead of falling back: below /dev/null, which is no
# directory (ENOTDIR), and on Windows a name with '|', which no Windows path may hold (ERROR_INVALID_NAME).
REFUSED = runner.SYSTEM_ROOT + '\\github-broker-gh|refused' if runner.WINDOWS else os.devnull + '/github-broker-gh'
LOCK = '.lock'
REFRESH = 300  # Seconds before expiry when the token is minted again.
RETRY = 60  # Seconds after a failed or refused mint before the next attempt.
MINT_TIMEOUT = 60  # Upper bound of one mint, below the broker's timeout_seconds when that is lower.
PLACEHOLDER = 'hermes-github-broker-no-token'
TOKEN = re.compile(r'[-A-Za-z0-9_.]{1,4096}')
ISO = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z')
FIELDS = frozenset({'ok', 'operationId', 'operation', 'runtime', 'token', 'expiresAt', 'repositories'})
# Every broker error but transport-failed is a refusal: it drops the token at once. transport-failed and a
# broker that gives no answer keep a still valid token until the next attempt.
REFUSALS = runner.CODE_FIELDS['error'] - {'transport-failed'}
DENIED = (None, 0.0)
# Version 1 of gh's config: gh runs no multi-account migration, which would move the token to the keyring.
CONFIG = b'version: "1"\n'
HEADER = '# hermes-github-broker '
MAX_FILE = 65536
NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
BINARY = getattr(os, 'O_BINARY', 0)
POWERSHELL = runner.SYSTEM_ROOT + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
# Fixed script, the directory on stdin: a real directory (no reparse point) whose owner and only access
# rule become this account, with inheritance cut, then read back. New files inherit that rule alone.
RESTRICT_SCRIPT = r'''
$ErrorActionPreference = 'Stop'
try {
  $path = [Console]::In.ReadToEnd()
  $item = Get-Item -LiteralPath $path -Force
  if (!$item.PSIsContainer -or ([int]$item.Attributes -band 1024) -ne 0) { throw 'refused' }
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $wanted = New-Object Security.AccessControl.DirectorySecurity
  $wanted.SetSecurityDescriptorSddlForm("O:${me}D:P(A;OICI;FA;;;${me})", 'Owner, Access')
  Set-Acl -LiteralPath $path -AclObject $wanted
  $acl = Get-Acl -LiteralPath $path
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me -or !$acl.AreAccessRulesProtected -or $rules.Count -lt 1) { throw 'refused' }
  foreach ($rule in $rules) { if ($rule.IdentityReference.Value -ne $me -or [int]$rule.AccessControlType -ne 0) { throw 'refused' } }
  [Console]::Out.Write('ok')
  exit 0
} catch {
  [Console]::Out.Write('refused')
  exit 1
}
'''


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


def account_home(windows: bool = runner.WINDOWS) -> Path:
    """The OS account's home, where the broker keeps its root (Node's os.userInfo().homedir)."""
    if windows:
        return Path.home()
    import pwd
    return Path(pwd.getpwuid(os.geteuid()).pw_dir)


def policy_revision(home=account_home):
    """SHA-256 of the broker's policy.json, or None while it cannot be read: a change drops the token."""
    try:
        return hashlib.sha256((home() / '.hermes' / 'github-broker' / 'policy.json').read_bytes()).hexdigest()
    except (OSError, KeyError):
        return None


def parse(stdout: bytes, code: int, request: dict, identity: str, now: float):
    """(token, expiry in epoch seconds) of a complete, unexpired token.read answer to `request`, DENIED for
    the broker's refusal, or None for anything else."""
    try:
        answer = json.loads(stdout.decode('utf-8'))
    except ValueError:
        return None
    if isinstance(answer, dict) and answer.get('ok') is False and answer.get('error') in REFUSALS:
        return DENIED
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


def mint(configured: tuple, clock):
    """parse() of the broker's token.read under `configured` (runner.settings), judged at `clock()` after
    the broker returned; None when no broker starts or none answers."""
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
    return parse(stdout, code, request, identity, clock())


def reparse(info) -> bool:
    """A Windows reparse point: a link or junction even where lstat names its target's type."""
    return bool(getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def restrict(directory: Path) -> bool:
    """Windows: make this account the owner and only grantee of `directory`, inheritance cut (RESTRICT_SCRIPT)."""
    try:
        result = subprocess.run(
            [POWERSHELL, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', RESTRICT_SCRIPT],
            input=str(directory), capture_output=True, text=True, timeout=60, check=False,
            env={'SystemRoot': runner.SYSTEM_ROOT, 'WINDIR': runner.SYSTEM_ROOT,
                 'PSModulePath': runner.SYSTEM_ROOT + '\\System32\\WindowsPowerShell\\v1.0\\Modules'})
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0 and result.stdout == 'ok' and not result.stderr


def private(directory: Path, windows: bool = runner.WINDOWS, restricted=None):
    """(device, inode) of `directory` once it is a real directory that only this account can use, else None.

    POSIX: owned by this account, then set to 0700; another account's directory is refused. Windows: owned
    by this account with its only access rule (restrict); a directory restricted earlier is known by its
    identity `restricted`, so PowerShell runs once per directory and process.
    """
    info = os.lstat(directory)
    key = (info.st_dev, info.st_ino)
    if not stat.S_ISDIR(info.st_mode) or reparse(info):
        return None
    if windows:
        return key if key == restricted or restrict(directory) else None
    if info.st_uid != os.geteuid():
        return None
    os.chmod(directory, 0o700)  # Owner-only whatever it was: this account owns it.
    return key


def verified(path: Path, windows: bool = runner.WINDOWS):
    """The content of `path` when it is a regular, unlinked file that only this account can read, else None."""
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or reparse(info):
        return None
    if not windows and (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o077):
        return None
    with os.fdopen(os.open(path, os.O_RDONLY | NOFOLLOW | BINARY), 'rb') as stream:
        return stream.read(MAX_FILE)


def replace(target: Path, data: bytes) -> None:
    """Write `data` to `target` atomically through a new owner-only file (it inherits the directory's ACL)."""
    temp = target.with_name(f'.{target.name}.{uuid.uuid4().hex}.tmp')
    descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW | BINARY, 0o600)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(data)
        os.replace(temp, target)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temp)


def lock(descriptor: int, windows: bool):
    """Take the exclusive lock on the open lock file; returns its release."""
    if windows:
        import msvcrt
        msvcrt.locking(descriptor, msvcrt.LK_LOCK, 1)  # Retries for about 10 s, then raises OSError.
        return lambda: msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
    import fcntl
    fcntl.flock(descriptor, fcntl.LOCK_EX)
    return lambda: fcntl.flock(descriptor, fcntl.LOCK_UN)


@contextlib.contextmanager
def exclusive(directory: Path, windows: bool = runner.WINDOWS):
    """Hold the lock of `directory` against every thread and process that publishes into it."""
    descriptor = os.open(directory / LOCK, os.O_RDWR | os.O_CREAT | NOFOLLOW | BINARY, 0o600)
    try:
        release = lock(descriptor, windows)
        try:
            yield
        finally:
            release()
    finally:
        os.close(descriptor)


def document(token, expires: float, retry: float, revision: str) -> bytes:
    """gh's hosts.yml with `token` (or the placeholder) for github.com, after a comment with the cache state."""
    state = json.dumps({'expires': expires, 'retry': retry, 'revision': revision, 'token': token}, sort_keys=True)
    return (f'{HEADER}{state}\ngithub.com:\n    oauth_token: {json.dumps(token or PLACEHOLDER)}\n'
            '    git_protocol: https\n').encode('utf-8')


def load(path: Path, windows: bool = runner.WINDOWS):
    """The cache state of a private hosts.yml exactly as document() writes it, else None."""
    try:
        data = verified(path, windows)
        state = json.loads(data.split(b'\n', 1)[0].decode('utf-8').removeprefix(HEADER))
        valid = ((state['token'] is None or TOKEN.fullmatch(state['token']))
                 and all(isinstance(state[key], float) and math.isfinite(state[key]) for key in ('expires', 'retry'))
                 and document(**state) == data)
    except (OSError, AttributeError, ValueError, TypeError, KeyError):
        return None
    return state if valid else None


class SessionEnv:
    """The ``ctx.register_session_env`` resolver of one profile; it never raises and never logs."""

    def __init__(self, get_config, home=profile_home, clock=time.time, policy=policy_revision,
                 windows=runner.WINDOWS):
        self._get_config, self._home, self._clock, self._policy = get_config, home, clock, policy
        self._windows, self._restricted = windows, None
        self._lock = threading.Lock()

    def __call__(self, _session_id) -> dict:
        if not enabled(self._get_config):
            return {}
        directory = self._home() / DIRECTORY
        with self._lock:
            try:
                published = self.publish(directory)
            except Exception:  # noqa: BLE001 - a resolver that raises would leave gh on the operator's login
                published = False
        return {'GH_CONFIG_DIR': str(directory) if published else REFUSED, **dict.fromkeys(UNSET)}

    def publish(self, directory: Path) -> bool:
        """Bring `directory` up to date under its lock and read it back; False unless it is private and
        holds exactly what this call wrote."""
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        key = private(directory, self._windows, self._restricted)
        if key is None:
            return False
        self._restricted = key
        hosts = directory / 'hosts.yml'
        with exclusive(directory, self._windows):
            wanted = document(**self.refresh(load(hosts, self._windows)))
            replace(directory / 'config.yml', CONFIG)
            replace(hosts, wanted)
            return (verified(directory / 'config.yml', self._windows) == CONFIG
                    and verified(hosts, self._windows) == wanted
                    and private(directory, self._windows, key) == key)

    def refresh(self, state) -> dict:
        """The next cache state from `state` (any process's): minted again within REFRESH seconds of the
        expiry, at most once in RETRY seconds; the placeholder once the token expired or was refused.

        A state of other settings or another policy is dropped; a mint that gives no answer keeps a
        still valid token.
        """
        configured = runner.settings(self._get_config)
        revision = hashlib.sha256(repr((configured, self._policy())).encode('utf-8')).hexdigest()
        if state is None or state['revision'] != revision:
            state = {'token': None, 'expires': 0.0, 'retry': 0.0, 'revision': revision}
        now = self._clock()
        if now >= state['expires'] - REFRESH and now >= state['retry']:
            try:
                minted = mint(configured, self._clock)
            except Exception:  # noqa: BLE001 - an unexpected failure counts as no answer
                minted = None
            state['retry'] = self._clock() + RETRY
            if minted is not None:
                state['token'], state['expires'] = minted
        if self._clock() >= state['expires']:
            state['token'], state['expires'] = DENIED
        return state
