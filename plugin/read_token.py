"""The agent's gh reads GitHub with this profile's read-only App installation token, never the operator's login.

Hermes gives a session's subprocesses what a plugin's ``ctx.register_session_env`` resolver returns, but
first strips every Tier 1 credential from it, GH_TOKEN and GITHUB_TOKEN included, and no env_passthrough
setting brings them back (Hermes terminal_backends/local.py ``_inject_session_context_env``). gh also takes
a token from ``hosts.yml`` in GH_CONFIG_DIR, before any keyring. So the resolver sets GH_CONFIG_DIR to a
generation directory of the profile whose ``hosts.yml`` holds the token of the broker's ``token.read``, and
unsets the enterprise variables that would point gh at another login.

Fail closed: gh falls back to the operator's keyring login when its configuration names no token, and so
does a gh without GH_CONFIG_DIR. So while read_token is on the resolver always sets GH_CONFIG_DIR, and only
to one of two places: a generation that holds a token valid now and reads back as private, or REFUSED, a
path gh cannot load at all (gh fails at start). Every failure on the way, an exception included, ends in
REFUSED and one log line with a fixed reason; the token is never logged or returned.

Generations are immutable: each mint writes a new ``g-<id>`` directory (``config.yml``, ``hosts.yml``) under
the profile's lock, and no later call changes it while its token is valid, so a running child keeps what it
was given. ``state.json`` beside them holds no secret: the current generation, each live generation's
expiry, the next mint attempt and a revision of the settings and the broker's policy. A generation whose
token expired RETIRE seconds ago gets the placeholder in place of its token; its directory stays, since a
child whose GH_CONFIG_DIR no longer existed would fall back to the keyring.
"""
import contextlib
import hashlib
import json
import logging
import math
import os
import re
import shutil
import stat
import subprocess
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path

from . import runner

LOGGER = logging.getLogger(__name__)
# The variables the resolver sets; None unsets a name in the child.
NAMES = ('GH_CONFIG_DIR', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN')
UNSET = NAMES[1:]
# <profile home>/github-broker-gh: beside, never inside, the broker's private root (~/.hermes/github-broker).
DIRECTORY = 'github-broker-gh'
# A GH_CONFIG_DIR that gh cannot read, so it stops instead of falling back: below /dev/null, which is no
# directory (ENOTDIR), and on Windows a name with '|', which no Windows path may hold (ERROR_INVALID_NAME).
REFUSED = runner.SYSTEM_ROOT + '\\github-broker-gh|refused' if runner.WINDOWS else os.devnull + '/github-broker-gh'
LOCK = '.lock'
STATE = 'state.json'
STATE_KEYS = frozenset({'current', 'live', 'retry', 'revision'})
GENERATION = re.compile(r'g-[0-9a-f]{32}')
REFRESH = 300  # Seconds before expiry when the token is minted again.
RETRY = 60  # Seconds after a mint attempt before the next one.
RETIRE = 300  # Seconds after a token's expiry before its generation loses it.
MINT_TIMEOUT = 60  # Upper bound of one mint, below the broker's timeout_seconds when that is lower.
PLACEHOLDER = 'hermes-github-broker-no-token'
TOKEN = re.compile(r'[-A-Za-z0-9_.]{1,4096}')
HOSTS = re.compile(rb'github\.com:\n    oauth_token: "[-A-Za-z0-9_.]{1,4096}"\n    git_protocol: https\n')
ISO = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z')
REVISION = re.compile(r'[0-9a-f]{64}')
FIELDS = frozenset({'ok', 'operationId', 'operation', 'runtime', 'token', 'expiresAt', 'repositories',
                    'policyRevision'})
# Every broker error but transport-failed is a refusal (provider-refused: GitHub refused the mint): it drops
# the token at once. transport-failed and a broker that gives no answer keep a still valid token.
ERRORS = runner.CODE_FIELDS['error']
REFUSALS = ERRORS - {'transport-failed'}
DENIED = (None, 0.0, None)
# Version 1 of gh's config: gh runs no multi-account migration, which would move the token to the keyring.
CONFIG = b'version: "1"\n'
MAX_FILE = 65536
NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
BINARY = getattr(os, 'O_BINARY', 0)
POWERSHELL = runner.SYSTEM_ROOT + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
# The script's answer on failure: a fixed step name, or an exception's type and HRESULT, never a message.
REASON = re.compile(r'refused:[A-Za-z0-9_.+:-]{1,200}')
# Fixed script, the directory on stdin: a real directory (no reparse point) whose owner and only access
# rule become this account, with inheritance cut, then read back; every file in it must hold that rule
# alone, inherited (the files written into it). It names the failing step, never a path or message.
RESTRICT_SCRIPT = r'''
$ErrorActionPreference = 'Stop'
try {
  $path = [Console]::In.ReadToEnd()
  $item = Get-Item -LiteralPath $path -Force
  if (!$item.PSIsContainer -or ([int]$item.Attributes -band 1024) -ne 0) { throw 'not-directory' }
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $wanted = New-Object Security.AccessControl.DirectorySecurity
  $wanted.SetSecurityDescriptorSddlForm("O:${me}D:P(A;OICI;FA;;;${me})", 'Owner, Access')
  # Not Set-Acl: it rewrites the whole descriptor, SACL included, and needs SeSecurityPrivilege, which a
  # standard account lacks. SetAccessControl writes only the owner and access sections set above.
  $item.SetAccessControl($wanted)
  $acl = Get-Acl -LiteralPath $path
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me) { throw 'owner' }
  if (!$acl.AreAccessRulesProtected) { throw 'inherited' }
  if ($rules.Count -lt 1) { throw 'no-rule' }
  foreach ($rule in $rules) { if ($rule.IdentityReference.Value -ne $me -or [int]$rule.AccessControlType -ne 0) { throw 'foreign-rule' } }
  foreach ($file in @(Get-ChildItem -LiteralPath $path -Force -File)) {
    if (([int]$file.Attributes -band 1024) -ne 0) { throw 'file-reparse' }
    $fileRules = @((Get-Acl -LiteralPath $file.FullName).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($fileRules.Count -lt 1) { throw 'file-no-rule' }
    foreach ($rule in $fileRules) { if (!$rule.IsInherited -or $rule.IdentityReference.Value -ne $me -or [int]$rule.AccessControlType -ne 0) { throw 'file-rule' } }
  }
  [Console]::Out.Write('ok')
  exit 0
} catch {
  $reason = $_.Exception.Message
  if ($reason -cnotin @('not-directory', 'owner', 'inherited', 'no-rule', 'foreign-rule', 'file-reparse', 'file-no-rule', 'file-rule')) {
    $reason = $_.Exception.GetType().FullName + ':' + $_.Exception.HResult
  }
  [Console]::Out.Write("refused:$reason")
  exit 1
}
'''


class Refused(Exception):
    """A publication step that failed; its message is a fixed reason without any secret."""


def note(reason: str) -> None:
    """Log one fixed, non-secret reason of the resolver."""
    LOGGER.warning('github-broker: read_token: %s', reason)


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
    """(token, expiry in epoch seconds, policy revision) of a complete, unexpired token.read answer to
    `request`, DENIED for the broker's refusal, or None for anything else."""
    try:
        answer = json.loads(stdout.decode('utf-8'))
    except ValueError:
        answer = None
    error = answer.get('error') if isinstance(answer, dict) and answer.get('ok') is False else None
    if isinstance(error, str) and error in ERRORS:
        note(f'token.read failed: {error}')
        return DENIED if error in REFUSALS else None
    if not (code == 0 and isinstance(answer, dict) and set(answer) == FIELDS and answer['ok'] is True
            and answer['operationId'] == request['operationId'] and answer['operation'] == 'token.read'
            and answer['runtime'] == identity and isinstance(answer['repositories'], list)
            and isinstance(answer['token'], str) and TOKEN.fullmatch(answer['token'])
            and isinstance(answer['policyRevision'], str) and REVISION.fullmatch(answer['policyRevision'])
            and isinstance(answer['expiresAt'], str) and ISO.fullmatch(answer['expiresAt'])):
        note('token.read gave no valid answer')
        return None
    try:
        expires = datetime.fromisoformat(answer['expiresAt'][:-1] + '+00:00').timestamp()
    except ValueError:
        expires = now  # ISO-shaped, yet no date (a 13th month).
    if expires <= now:
        note('token.read gave an expired token')
        return None
    return answer['token'], expires, answer['policyRevision']


def mint(configured: tuple, clock):
    """parse() of the broker's token.read under `configured` (runner.settings), judged at `clock()` after
    the broker returned; None when no broker starts or none answers."""
    identity, node_setting, broker_setting, timeout, roots = configured
    located = None
    if identity in runner.IDENTITIES and runner.valid_settings(node_setting, broker_setting, timeout, roots):
        located = runner.broker_argv(identity, node_setting, broker_setting)
    if located is None:
        note('no broker to start for these settings')
        return None
    argv, broker_dir = located
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    try:
        code, stdout = runner.run_child(argv, json.dumps(request).encode('utf-8'), str(broker_dir),
                                        min(timeout, MINT_TIMEOUT))
    except (runner.ChildFailed, OSError) as error:
        note(f'token.read gave no answer ({getattr(error, "error", type(error).__name__)})')
        return None
    return parse(stdout, code, request, identity, clock())


def reparse(info) -> bool:
    """A Windows reparse point: a link or junction even where lstat names its target's type."""
    return bool(getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def restrict(directory: Path) -> None:
    """Windows: make this account the owner and only grantee of `directory`, inheritance cut, and check that
    every file in it holds that rule alone (RESTRICT_SCRIPT); Refused with the script's reason otherwise."""
    try:
        result = subprocess.run(
            [POWERSHELL, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', RESTRICT_SCRIPT],
            input=str(directory), capture_output=True, text=True, errors='replace', timeout=60, check=False,
            env={'SystemRoot': runner.SYSTEM_ROOT, 'WINDIR': runner.SYSTEM_ROOT,
                 'PSModulePath': runner.SYSTEM_ROOT + '\\System32\\WindowsPowerShell\\v1.0\\Modules'})
    except (OSError, subprocess.SubprocessError) as error:
        raise Refused(f'the ACL script did not run ({type(error).__name__})') from None
    if result.returncode != 0 or result.stdout != 'ok' or result.stderr:
        reason = result.stdout if REASON.fullmatch(result.stdout) else 'an unexpected answer'
        raise Refused(f'{directory.name}: ACL {reason} (exit {result.returncode})')


def private(directory: Path, windows: bool = runner.WINDOWS, restricted=frozenset()):
    """(device, inode) of `directory` once it is a real directory that only this account can use; else Refused.

    POSIX: owned by this account, then set to exactly 0700; another account's directory is refused. Windows:
    owned by this account with its only access rule, every file in it inheriting that rule alone (restrict);
    a directory checked earlier is known by its identity in `restricted`, so PowerShell runs once per
    directory and process.
    """
    info = os.lstat(directory)
    key = (info.st_dev, info.st_ino)
    if not stat.S_ISDIR(info.st_mode) or reparse(info):
        raise Refused(f'{directory.name} is no real directory')
    if windows:
        if key not in restricted:
            restrict(directory)
        return key
    if info.st_uid != os.geteuid():
        raise Refused(f'{directory.name} belongs to another account')
    os.chmod(directory, 0o700)  # Owner-only whatever it was: this account owns it.
    return key


def verified(path: Path, windows: bool = runner.WINDOWS):
    """The content of `path` when it is a regular, unlinked file that only this account can read (POSIX:
    its own, mode exactly 0600), else None."""
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or reparse(info):
        return None
    if not windows and (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600):
        return None
    with os.fdopen(os.open(path, os.O_RDONLY | NOFOLLOW | BINARY), 'rb') as stream:
        return stream.read(MAX_FILE)


def replace(target: Path, data: bytes) -> None:
    """Write `data` to `target` atomically through a new 0600 file (on Windows it inherits the directory's ACL)."""
    temp = target.with_name(f'.{target.name}.{uuid.uuid4().hex}.tmp')
    descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW | BINARY, 0o600)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(data)
        os.chmod(temp, 0o600)  # Exactly 0600 whatever the umask left.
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


def hosts(token: str) -> bytes:
    """gh's hosts.yml with `token` for github.com."""
    return f'github.com:\n    oauth_token: {json.dumps(token)}\n    git_protocol: https\n'.encode('utf-8')


def create(directory: Path, token: str, windows: bool = runner.WINDOWS) -> str:
    """The name of a new generation in `directory` that holds gh's configuration with `token`; nothing of it
    stays when it cannot be written whole.

    On Windows the generation takes the default mode, so it and its files inherit the restricted directory's
    single rule: Python 3.13 turns mode 0o700 into its own ACL, which also grants administrators and SYSTEM.
    """
    name = f'g-{uuid.uuid4().hex}'
    generation = directory / name
    generation.mkdir(mode=0o777 if windows else 0o700)
    try:
        replace(generation / 'config.yml', CONFIG)
        replace(generation / 'hosts.yml', hosts(token))
    except Exception:
        shutil.rmtree(generation, ignore_errors=True)
        raise
    return name


def finite(value) -> bool:
    return isinstance(value, float) and math.isfinite(value)


def load(path: Path, windows: bool = runner.WINDOWS):
    """The state in a private `path` as the resolver stores it, else None. It holds no secret."""
    try:
        state = json.loads(verified(path, windows))
        live = state['live']
        valid = (set(state) == STATE_KEYS and isinstance(state['revision'], str) and finite(state['retry'])
                 and isinstance(live, dict)
                 and all(GENERATION.fullmatch(name) and finite(expires) for name, expires in live.items())
                 and (state['current'] is None or state['current'] in live))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None
    return state if valid else None


class SessionEnv:
    """The ``ctx.register_session_env`` resolver of one profile; it never raises and never logs a secret."""

    def __init__(self, get_config, home=profile_home, clock=time.time, policy=policy_revision,
                 windows=runner.WINDOWS):
        self._get_config, self._home, self._clock, self._policy = get_config, home, clock, policy
        self._windows, self._restricted = windows, set()
        self._lock = threading.Lock()

    def __call__(self, _session_id) -> dict:
        step = 'reading the settings'
        try:
            if not enabled(self._get_config):
                return {}
            step = 'finding the profile home'
            directory = self._home() / DIRECTORY
            step = 'publication'
            with self._lock:
                generation = self.publish(directory)
        except Exception as error:  # noqa: BLE001 - a resolver that raises would leave gh on the operator's login
            note(str(error) if isinstance(error, Refused) else f'{step} failed ({type(error).__name__})')
            generation = None
        return {'GH_CONFIG_DIR': str(generation or REFUSED), **dict.fromkeys(UNSET)}

    def private(self, directory: Path) -> None:
        self._restricted.add(private(directory, self._windows, self._restricted))

    def publish(self, directory: Path):
        """The generation gh may use now, or None: brought up to date under the profile's lock."""
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.private(directory)
        with exclusive(directory, self._windows):
            configured = runner.settings(self._get_config)
            policy = self._policy()
            revision = hashlib.sha256(repr((configured, policy)).encode('utf-8')).hexdigest()
            state = load(directory / STATE, self._windows) or {'current': None, 'live': {}, 'retry': 0.0,
                                                                 'revision': revision}
            if state['revision'] != revision:  # Other settings or another policy: the generation is not theirs.
                state.update(current=None, retry=0.0, revision=revision)
            now = self._clock()
            try:
                if now >= state['live'].get(state['current'], 0.0) - REFRESH and now >= state['retry']:
                    self.renew(directory, state, configured, policy)
                self.retire(directory, state)
                return self.current(directory, state)
            except Exception:
                state['current'] = None  # A generation that failed is never handed out again.
                raise
            finally:  # Also after a failure, so the next mint waits RETRY seconds.
                replace(directory / STATE, json.dumps(state, sort_keys=True).encode('utf-8'))

    def renew(self, directory: Path, state: dict, configured: tuple, policy) -> None:
        """Mint, at most once in RETRY seconds: a new generation for a token checked against `policy`, none
        after a refusal or a policy that changed during the mint; no answer keeps the current one."""
        try:
            minted = mint(configured, self._clock)
        except Exception as error:  # noqa: BLE001 - an unexpected failure counts as no answer
            note(f'token.read failed ({type(error).__name__})')
            minted = None
        state['retry'] = self._clock() + RETRY
        if minted is None:
            return
        token, expires, used = minted
        if token is not None and used != policy:
            note('the policy changed during token.read; its token is not used')
            token = None
        state['current'] = None
        if token is not None:
            state['current'] = create(directory, token, self._windows)
            state['live'][state['current']] = expires

    def retire(self, directory: Path, state: dict) -> None:
        """Replace the token of every generation RETIRE seconds past its expiry by the placeholder. The
        directory stays: a child still pointed at it fails with HTTP 401 and never reaches the keyring."""
        now = self._clock()
        for name, expires in list(state['live'].items()):
            if now >= expires + RETIRE:
                del state['live'][name]
                try:
                    replace(directory / name / 'hosts.yml', hosts(PLACEHOLDER))
                except OSError as error:
                    note(f'{name} keeps its expired token ({type(error).__name__})')
        if state['current'] not in state['live']:
            state['current'] = None

    def current(self, directory: Path, state: dict):
        """The current generation once it reads back as written and private and its token is still valid
        after that check, else None."""
        name = state['current']
        if name is None:
            return None
        generation = directory / name
        self.private(generation)
        if (verified(generation / 'config.yml', self._windows) != CONFIG
                or not HOSTS.fullmatch(verified(generation / 'hosts.yml', self._windows) or b'')):
            raise Refused(f'{name} does not read back')
        return generation if self._clock() < state['live'][name] else None
