"""The agent's gh reads github.com with this profile's read-only App installation token instead of the
operator's login, within the scope of the README (github.com, inside Hermes sessions, supported start paths).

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
expiry, the next mint attempt and a revision of the settings and the broker's policy. A refresh first
writes it without a current generation, so a refusal is durable before any mint; when a write that clears
the current generation fails, that generation gets the placeholder at once, so it is never handed out again
(a generation holding the placeholder is refused). A generation whose token
expired RETIRE seconds ago gets the placeholder in place of its token; its directory stays, since a child
whose GH_CONFIG_DIR no longer existed would fall back to the keyring. On Windows a generation's ACL is
checked when it is created and when this process first hands it out, not at every hand-out.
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
# The keys of the broker's transport-failed answer to token.read (broker.mts: no operation ids, no cause).
TRANSIENT = frozenset({'ok', 'error'})
# Only transport-failed (a failure that may pass) keeps a still valid token. Every other outcome drops it at
# once: each other broker error (provider-refused: GitHub refused the mint), a malformed or missing answer,
# settings that start no broker and any unexpected failure of the mint.
DENIED = (None, 0.0, None)
# Version 1 of gh's config: gh runs no multi-account migration, which would move the token to the keyring.
CONFIG = b'version: "1"\n'
# The largest file read: the broker's own limit for policy.json (config.mts readProtected); a longer file is refused.
MAX_FILE = 65536
# The modes verified() takes: exactly 0600 for the resolver's own files; for the broker's policy.json any mode
# without group or other bits, as the broker reads it (key-access.mts).
PRIVATE = frozenset({0o600})
OWNER_ONLY = frozenset(range(0, 0o1000, 0o100))
NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
BINARY = getattr(os, 'O_BINARY', 0)
POWERSHELL = runner.SYSTEM_ROOT + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
# The script's answer on failure: a fixed step name, or an exception's type and HRESULT, never a message.
REASON = re.compile(r'refused:[A-Za-z0-9_.+:-]{1,200}')
# Fixed script, the directory on stdin: a real directory (no reparse point) whose owner and only access
# rule become this account, with inheritance cut, then read back; every file in it becomes owned by this
# account (an elevated account creates files owned by Administrators) and must read back so, holding that
# rule alone, inherited (the files written into it). It names the failing step, never
# a path or message. It reads and writes only the owner and access sections (GetAccessControl and
# SetAccessControl): Get-Acl and Set-Acl may touch the SACL, which needs SeSecurityPrivilege.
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
  $acl = (Get-Item -LiteralPath $path -Force).GetAccessControl('Owner, Access')
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me) { throw 'owner' }
  if (!$acl.AreAccessRulesProtected) { throw 'inherited' }
  if ($rules.Count -lt 1) { throw 'no-rule' }
  foreach ($rule in $rules) { if ($rule.IdentityReference.Value -ne $me -or [int]$rule.AccessControlType -ne 0) { throw 'foreign-rule' } }
  foreach ($file in @(Get-ChildItem -LiteralPath $path -Force -File)) {
    if (([int]$file.Attributes -band 1024) -ne 0) { throw 'file-reparse' }
    # A new object per file: SetAccessControl writes only the sections changed since the last write.
    $fileOwner = New-Object Security.AccessControl.FileSecurity
    $fileOwner.SetOwner([Security.Principal.SecurityIdentifier]$me)
    $file.SetAccessControl($fileOwner)
    $fileAcl = $file.GetAccessControl('Owner, Access')
    if ($fileAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me) { throw 'file-owner' }
    $fileRules = @($fileAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($fileRules.Count -lt 1) { throw 'file-no-rule' }
    foreach ($rule in $fileRules) { if (!$rule.IsInherited -or $rule.IdentityReference.Value -ne $me -or [int]$rule.AccessControlType -ne 0) { throw 'file-rule' } }
  }
  [Console]::Out.Write('ok')
  exit 0
} catch {
  $reason = $_.Exception.Message
  if ($reason -cnotin @('not-directory', 'owner', 'inherited', 'no-rule', 'foreign-rule', 'file-reparse', 'file-owner', 'file-no-rule', 'file-rule')) {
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
    """The active Hermes profile's home (``HERMES_HOME``), as Hermes resolves it for this session; Hermes'
    documented default only where its module does not exist. Any other failure (a missing name, a failing
    dependency) reaches the resolver's refusal."""
    try:
        from hermes_constants import get_hermes_home
    except ModuleNotFoundError as error:
        if error.name != 'hermes_constants':  # A dependency of Hermes, not Hermes, is missing.
            raise
        return Path(os.environ.get('HERMES_HOME') or Path.home() / '.hermes')
    return Path(get_hermes_home())


def profile_directory(load=None) -> str:
    """Windows: the profile directory of this process's account, GetUserProfileDirectoryW of its token, which
    is what Node's os.userInfo().homedir reads (libuv uv_os_get_passwd), whatever USERPROFILE says."""
    import ctypes
    from ctypes import wintypes
    load = load or ctypes.WinDLL
    advapi32, userenv, kernel32 = (load(name, use_last_error=True)
                                   for name in ('advapi32', 'userenv', 'kernel32'))
    advapi32.OpenProcessToken.argtypes = (wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE))
    userenv.GetUserProfileDirectoryW.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD))
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    token, size = wintypes.HANDLE(), wintypes.DWORD(32768)
    buffer = ctypes.create_unicode_buffer(size.value)
    # -1 is GetCurrentProcess()'s pseudo handle; 8 is TOKEN_QUERY.
    if not advapi32.OpenProcessToken(wintypes.HANDLE(-1), 8, ctypes.byref(token)):
        raise OSError('OpenProcessToken failed')
    try:
        if not userenv.GetUserProfileDirectoryW(token, buffer, ctypes.byref(size)):
            raise OSError('GetUserProfileDirectoryW failed')
    finally:
        kernel32.CloseHandle(token)
    return buffer.value


def account_home(windows: bool = runner.WINDOWS) -> Path:
    """The OS account's home, where the broker keeps its root, as Node's os.userInfo().homedir resolves it:
    the password entry of the effective user (libuv uses geteuid), the account's profile on Windows."""
    if windows:
        return Path(profile_directory())
    import pwd
    return Path(pwd.getpwuid(os.geteuid()).pw_dir)


def policy_revision(home=account_home, windows: bool = runner.WINDOWS):
    """SHA-256 of the broker's policy.json, or None while it cannot be read as a regular, unlinked file of this
    account without group or other access (the broker's own check): a change drops the token."""
    try:
        data = verified(home() / '.hermes' / 'github-broker' / 'policy.json', windows, OWNER_ONLY)
    except (OSError, KeyError):
        return None
    return None if data is None else hashlib.sha256(data).hexdigest()


def unique(pairs: list) -> dict:
    """json.loads' object_pairs_hook: an object, unless a key repeats (ValueError: no valid answer)."""
    keys = [key for key, _value in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError('a repeated key')
    return dict(pairs)


def decode(stdout: bytes):
    """The JSON of `stdout`, or None when it is none or names a key twice."""
    try:
        return json.loads(stdout.decode('utf-8'), object_pairs_hook=unique)
    except ValueError:
        return None


def parse(stdout: bytes, code: int, request: dict, identity: str, now: float):
    """(token, expiry in epoch seconds, policy revision) of a complete, unexpired token.read answer to
    `request`; None only for exit status 1 with exactly the broker's transport-failed answer to token.read,
    {"ok":false,"error":"transport-failed"} (transient); DENIED for anything else, a repeated key included."""
    if code != 0:
        failure = decode(stdout)
        if (code == 1 and isinstance(failure, dict) and set(failure) == TRANSIENT and failure['ok'] is False
                and failure['error'] == 'transport-failed'):
            note('token.read failed: transport-failed')
            return None
        error = (runner.receipt(stdout, code, request, identity) or {}).get('error')
        known = error and error != 'transport-failed'  # An extended transport-failed answer is no valid one.
        note(f'token.read failed: {error}' if known else 'token.read gave no valid answer')
        return DENIED
    answer = decode(stdout)
    if not (isinstance(answer, dict) and set(answer) == FIELDS and answer['ok'] is True
            and answer['operationId'] == request['operationId'] and answer['operation'] == 'token.read'
            and answer['runtime'] == identity and isinstance(answer['repositories'], list)
            and isinstance(answer['token'], str) and TOKEN.fullmatch(answer['token'])
            and isinstance(answer['policyRevision'], str) and REVISION.fullmatch(answer['policyRevision'])
            and isinstance(answer['expiresAt'], str) and ISO.fullmatch(answer['expiresAt'])):
        note('token.read gave no valid answer')
        return DENIED
    try:
        expires = datetime.fromisoformat(answer['expiresAt'][:-1] + '+00:00').timestamp()
    except ValueError:
        expires = now  # ISO-shaped, yet no date (a 13th month).
    if expires <= now:
        note('token.read gave an expired token')
        return DENIED
    return answer['token'], expires, answer['policyRevision']


def mint(configured: tuple, clock):
    """parse() of the broker's token.read under `configured` (runner.settings), judged at `clock()` after
    the broker returned; DENIED when no broker starts or none answers."""
    identity, node_setting, broker_setting, timeout, roots = configured
    located = None
    if identity in runner.IDENTITIES and runner.valid_settings(node_setting, broker_setting, timeout, roots):
        located = runner.broker_argv(identity, node_setting, broker_setting)
    if located is None:
        note('no broker to start for these settings')
        return DENIED
    argv, broker_dir = located
    request = {'operationId': str(uuid.uuid4()), 'operation': 'token.read'}
    try:
        code, stdout = runner.run_child(argv, json.dumps(request).encode('utf-8'), str(broker_dir),
                                        min(timeout, MINT_TIMEOUT))
    except (runner.ChildFailed, OSError) as error:
        note(f'token.read gave no answer ({getattr(error, "error", type(error).__name__)})')
        return DENIED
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


def private(directory: Path, windows: bool = runner.WINDOWS, known=None):
    """(device, inode) of `directory` once it is a real directory that only this account can use; else Refused.

    POSIX: owned by this account, then set to exactly 0700; another account's directory is refused. Windows:
    owned by this account with its only access rule, every file in it owned by this account and inheriting
    that rule alone (restrict); a directory whose identity is still `known`, the one checked earlier at this
    path, is not checked again, so PowerShell runs once per directory and process.
    """
    info = os.lstat(directory)
    key = (info.st_dev, info.st_ino)
    if not stat.S_ISDIR(info.st_mode) or reparse(info):
        raise Refused(f'{directory.name} is no real directory')
    if windows:
        if key != known:
            restrict(directory)
        return key
    if info.st_uid != os.geteuid():
        raise Refused(f'{directory.name} belongs to another account')
    os.chmod(directory, 0o700)  # Owner-only whatever it was: this account owns it.
    return key


def verified(path: Path, windows: bool = runner.WINDOWS, modes=PRIVATE):
    """The content of `path` when it is a regular, unlinked file of at most MAX_FILE bytes that only this
    account can read (POSIX: its own, its mode one of `modes`), else None."""
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or reparse(info):
        return None
    if not windows and (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) not in modes):
        return None
    with os.fdopen(os.open(path, os.O_RDONLY | NOFOLLOW | BINARY), 'rb') as stream:
        data = stream.read(MAX_FILE + 1)
    return data if len(data) <= MAX_FILE else None


def replace(target: Path, data: bytes, check=None) -> None:
    """Write `data` to `target` atomically through a new 0600 file (on Windows it inherits the directory's ACL);
    `check`, when given, runs once the new file exists and before anything is written into it."""
    temp = target.with_name(f'.{target.name}.{uuid.uuid4().hex}.tmp')
    descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW | BINARY, 0o600)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            if check is not None:
                check()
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

    On Windows the generation takes the default mode (Python 3.13 turns mode 0o700 into its own ACL, which
    also grants administrators and SYSTEM), and restrict() makes this account its owner and only grantee
    before the token is written, so its files inherit that single rule. restrict() runs again once the empty
    temporary file of hosts.yml exists and before the token is written into it; the files are checked again
    before the generation is first handed out (SessionEnv.current).
    """
    name = f'g-{uuid.uuid4().hex}'
    generation = directory / name
    generation.mkdir(mode=0o777 if windows else 0o700)
    try:
        if windows:
            restrict(generation)
        replace(generation / 'config.yml', CONFIG)
        replace(generation / 'hosts.yml', hosts(token), (lambda: restrict(generation)) if windows else None)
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


def encode(state: dict) -> bytes:
    return json.dumps(state, sort_keys=True).encode('utf-8')


def real(path: Path, kind) -> bool:
    """Whether `path` itself, never a link's target, is of `kind` (stat.S_ISDIR, stat.S_ISREG) and no reparse point."""
    info = os.lstat(path)
    return kind(info.st_mode) and not reparse(info)


def placeholder(directory: Path, name: str) -> bool:
    """Whether generation `name` holds no token any more: its hosts.yml now holds the placeholder, or the
    generation is gone (nothing to replace). False after any other failure, so the next call tries again;
    nothing is written through a generation or hosts.yml that is a link or reparse point."""
    generation = directory / name
    try:
        if not (real(generation, stat.S_ISDIR) and real(generation / 'hosts.yml', stat.S_ISREG)):
            note(f'{name} is no real generation; nothing is written through it')
            return False
        replace(generation / 'hosts.yml', hosts(PLACEHOLDER))
    except FileNotFoundError:
        note(f'{name} is gone; nothing to retire')
    except OSError as error:
        note(f'{name} keeps its expired token ({type(error).__name__})')
        return False
    return True


class SessionEnv:
    """The ``ctx.register_session_env`` resolver of one profile; it never raises and never logs a secret."""

    def __init__(self, get_config, home=profile_home, clock=time.time, policy=policy_revision,
                 windows=runner.WINDOWS):
        self._get_config, self._home, self._clock, self._policy = get_config, home, clock, policy
        self._windows, self._checked = windows, {}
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
        """private() of `directory`, remembering its identity so this process checks it once (Windows)."""
        self._checked[directory] = private(directory, self._windows, self._checked.get(directory))

    def publish(self, directory: Path):
        """The generation gh may use now, or None: brought up to date under the profile's lock.

        A refresh first writes state.json without a current generation, so a refusal stands even when the
        final write fails; only that final write makes a generation current again. state.json is written
        only when it changed.
        """
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.private(directory)
        with exclusive(directory, self._windows):
            configured = runner.settings(self._get_config)
            policy = self._policy()
            revision = hashlib.sha256(repr((configured, policy)).encode('utf-8')).hexdigest()
            state = load(directory / STATE, self._windows)
            written = state and encode(state)
            state = state or {'current': None, 'live': {}, 'retry': 0.0, 'revision': revision}
            if state['revision'] != revision:  # Other settings or another policy: the generation is not theirs.
                state.update(current=None, retry=0.0, revision=revision)
            created = None
            try:
                if self.due(state):
                    previous, state['current'] = state['current'], None
                    written = self.commit(directory, state, written)  # No mint unless the denial is durable.
                    created = self.renew(directory, state, configured, policy, previous)
                self.retire(directory, state)
                name = self.current(directory, state, policy)
            except Exception:
                state['current'] = None  # A generation that failed is never handed out again.
                raise
            finally:  # Also after a failure, so the next mint waits RETRY seconds.
                written = self.commit(directory, state, written, created)
            try:
                return self.valid(directory, state, name, policy)
            except Refused:
                state['current'] = None  # Durable: a later call with the stored revision mints again.
                self.commit(directory, state, written)
                raise

    def due(self, state: dict) -> bool:
        """Whether to mint now: the current generation is within REFRESH of its expiry (or there is none),
        and the last attempt is RETRY seconds past."""
        now = self._clock()
        return now >= state['live'].get(state['current'], 0.0) - REFRESH and now >= state['retry']

    def commit(self, directory: Path, state: dict, written, created=None) -> bytes:
        """Write `state` unless `written` already holds it; returns what state.json now holds. When it cannot
        be written, the generation `created` in this call is removed: no state names it, no child has it.
        And a write that would have cleared the generation state.json still names makes that generation's
        refusal durable another way: its hosts.yml gets the placeholder, so no resolver hands it out again,
        whatever revision comes back."""
        data = encode(state)
        if data != written:
            try:
                replace(directory / STATE, data)
            except Exception:
                if created is not None:
                    shutil.rmtree(directory / created, ignore_errors=True)
                named = json.loads(written)['current'] if written else None
                if named is not None and named != state['current'] and not placeholder(directory, named):
                    note(f'{named} could not be withdrawn after a failed state write')
                raise
        return data

    def renew(self, directory: Path, state: dict, configured: tuple, policy, previous):
        """Mint, at most once in RETRY seconds; returns the name of the new generation, else None.

        A token becomes a new current generation only when the broker checked it against `policy` and the
        policy still hashes to it after the mint. transport-failed alone gives `previous` back, while it is
        still valid and the policy unchanged; every other outcome leaves no current generation.
        """
        try:
            minted = mint(configured, self._clock)
        except Exception as error:  # noqa: BLE001 - an unexpected failure drops the token like a refusal
            note(f'token.read failed ({type(error).__name__})')
            minted = DENIED
        state['retry'] = self._clock() + RETRY
        unchanged = self._policy() == policy
        if minted is None:
            if unchanged and self._clock() < state['live'].get(previous, 0.0):
                state['current'] = previous
            return None
        token, expires, used = minted
        if token is None:
            return None
        if not unchanged or used != policy:
            note('the policy changed during token.read; its token is not used')
            return None
        state['current'] = create(directory, token, self._windows)
        state['live'][state['current']] = expires
        return state['current']

    def retire(self, directory: Path, state: dict) -> None:
        """Replace the token of every generation RETIRE seconds past its expiry by the placeholder; a
        generation stays listed until that succeeded. The directory stays: a child still pointed at it
        fails with HTTP 401 and never reaches the keyring. Forget the identity of unlisted generations."""
        now = self._clock()
        for name, expires in list(state['live'].items()):
            if now >= expires + RETIRE and placeholder(directory, name):
                del state['live'][name]
        if state['current'] not in state['live']:
            state['current'] = None
        self._checked = {path: key for path, key in self._checked.items()
                         if path == directory or path.name in state['live']}

    def current(self, directory: Path, state: dict, policy):
        """The name of the current generation once it reads back as written and private and the policy
        still hashes to `policy`, else None (Refused when it does not read back or the policy changed)."""
        name = state['current']
        if name is None:
            return None
        generation = directory / name
        self.private(generation)
        content = verified(generation / 'hosts.yml', self._windows) or b''
        if (verified(generation / 'config.yml', self._windows) != CONFIG or not HOSTS.fullmatch(content)
                or content == hosts(PLACEHOLDER)):  # A withdrawn generation holds no token.
            raise Refused(f'{name} does not read back')
        if self._policy() != policy:
            raise Refused('the policy changed before the hand-out')
        return name

    def valid(self, directory: Path, state: dict, name, policy):
        """The generation `name` while its token is valid now and the policy still hashes to `policy`, both
        checked after the final state write, right before it is returned; else None (Refused on a policy
        change: the next call sees another revision and mints again). A token valid here may still expire
        before gh first uses it."""
        if name is None:
            return None
        if self._policy() != policy:
            raise Refused('the policy changed before the hand-out')
        return directory / name if self._clock() < state['live'][name] else None
