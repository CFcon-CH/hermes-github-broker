"""Run one broker operation as this profile's identity and return the broker's receipt."""
import json
import ntpath
import os
import posixpath
import re
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path

from .schemas import MAX_BODY_BYTES, TOOLS

IDENTITIES = ('claude', 'codex', 'qwen')
DEFAULT_BROKER_DIR = Path(__file__).resolve().parent.parent / 'broker'
DEFAULT_TIMEOUT = 300
WINDOWS = os.name == 'nt'
# The broker fixes C:\Windows for every program it starts; the plugin uses the same fixed root.
SYSTEM_ROOT = 'C:\\Windows'
TASKKILL = SYSTEM_ROOT + '\\System32\\taskkill.exe'
CREATE_NEW_PROCESS_GROUP = 0x00000200
SIGKILL = getattr(signal, 'SIGKILL', 9)
# One receipt is one short JSON line; anything longer is not a receipt.
MAX_OUTPUT = 65536
# The broker refuses a request over 64 KiB of UTF-8; the plugin refuses it before starting Node.
MAX_REQUEST = 65536
# Seconds the teardown waits for the killed child and for the reader to see the pipe close.
GRACE = 5
# Two leading separators name a UNC share or a device (\\server\share, \\?\, \\.\, //server):
# refused before any filesystem call could reach the network.
UNC = re.compile(r'^[\\/]{2}')
WINDOWS_ABSOLUTE = re.compile(r'^[A-Za-z]:[\\/]')
# The receipt fields the broker documents; any other field is dropped, never passed on.
PUBLIC_FIELDS = (
    'ok', 'error', 'reason', 'cause', 'operationId', 'runtime', 'repository', 'operation', 'name', 'email',
    'issueNumber', 'branch', 'sha', 'prNumber', 'targetId', 'runId', 'attempt', 'mergeSha', 'result',
    'status', 'attribution', 'bot',
)
# Receipt fields that, when present, must repeat the request's value.
ECHOED = ('repository', 'operation', 'branch', 'sha', 'prNumber', 'runId', 'issueNumber')
# What a successful receipt of each operation names besides ok, operationId, runtime and repository
# (broker.mts: done() with the handler's ids; identity its commit identity).
VERIFIED = ('status', 'attribution', 'bot')
ISSUE = (*VERIFIED, 'issueNumber', 'targetId')
PULL = (*VERIFIED, 'operation', 'prNumber', 'targetId')
RUN = (*VERIFIED, 'operation', 'runId', 'attempt')
SUCCESS_FIELDS = {
    'identity': ('operation', 'name', 'email', 'bot'),
    # verify names the earlier write's targets, which the request does not tell.
    'verify': VERIFIED,
    'issue.create': ISSUE, 'issue.comment': ISSUE, 'issue.update': ISSUE,
    'branch.push': (*VERIFIED, 'operation', 'branch', 'sha'),
    'pr.create': PULL, 'pr.update': PULL, 'pr.comment': PULL, 'pr.merge': PULL,
    'pr.ready': (*PULL, 'sha'),
    'run.rerun': RUN, 'run.cancel': RUN,
    'branch.delete': (*VERIFIED, 'operation', 'branch', 'sha', 'prNumber', 'result'),
}
# Number.MAX_SAFE_INTEGER: the broker takes a number only as a positive safe integer.
MAX_SAFE = 2**53 - 1
# The request's numeric targets; a receipt's numeric fields.
NUMBERS = ('issueNumber', 'prNumber', 'runId')
POSITIVE = (*NUMBERS, 'targetId', 'attempt')
# The broker's fixed codes (shared with its tests): a receipt's error, reason, cause and result take no
# other value. The plugin's own errors (broker-timeout, broker-failed, ...) never come from a receipt.
CODES = json.loads((DEFAULT_BROKER_DIR / 'receipt-codes.json').read_text(encoding='utf-8'))
CODE_FIELDS = {
    'error': frozenset(CODES['errors']),
    'reason': frozenset(CODES['reasons']),
    'cause': frozenset(CODES['errors'] + CODES['reasons'] + CODES['details'] + CODES['causes']),
    'result': frozenset(CODES['results']),
}


class ChildFailed(Exception):
    """The child gave no complete receipt. `error` is the plugin's code; `cause` names an incomplete teardown."""

    def __init__(self, error: str, cause=None):
        super().__init__(error)
        self.error, self.cause = error, cause


def refusal(error: str, **extra) -> str:
    """A fixed plugin-side error in the broker's failure shape."""
    return json.dumps({'ok': False, 'error': error, **extra})


def local_absolute(value, windows: bool = WINDOWS) -> bool:
    """A string that is an absolute local path: on Windows with a drive letter, never UNC, device or relative."""
    if not isinstance(value, str) or '\0' in value or UNC.match(value):
        return False
    return bool(WINDOWS_ABSOLUTE.match(value)) if windows else value.startswith('/')


def inside(path: str, root: str, windows: bool = WINDOWS) -> bool:
    """`path` is `root` or below it, compared as strings; case-insensitively on Windows."""
    module = ntpath if windows else posixpath
    path, root = (module.normcase(module.normpath(value)) for value in (path, root))
    return path == root or path.startswith(root.rstrip(module.sep) + module.sep)


def local_path(value, kind: str):
    """The real path of a directory or file (kind 'dir' or 'file'), or None.

    Every caller has checked `value` with local_absolute before this first filesystem access;
    the resolved path is checked again, so a link that leads to a share is refused as well.
    """
    try:
        real = os.path.realpath(value, strict=True)
    except (OSError, ValueError):
        return None
    if not local_absolute(real) or not (os.path.isdir(real) if kind == 'dir' else os.path.isfile(real)):
        return None
    return Path(real)


def checkout_path(value, roots: list):
    """The real checkout directory, inside one of `roots` when roots are configured, or None.

    Without roots any local absolute directory counts. A '..' component is refused before any
    filesystem access: the OS resolves it after the links before it, the string check before them.
    With roots the string must lie inside one before any filesystem access, and the resolved path
    inside a resolved root after it.
    """
    if (not local_absolute(value) or '..' in re.split(r'[\\/]', value)
            or roots and not any(inside(value, root) for root in roots)):
        return None
    real = local_path(value, 'dir')
    if real is None or not roots:
        return real
    real_roots = (local_path(root, 'dir') for root in roots)
    return real if any(root and inside(str(real), str(root)) for root in real_roots) else None


def settings(get_config) -> tuple:
    """(identity, node, broker directory, timeout, checkout roots) from this profile's plugin settings."""
    identity = get_config('identity', 'none')
    node = get_config('node_path', '')
    broker_dir = get_config('broker_dir', '') or str(DEFAULT_BROKER_DIR)
    timeout = get_config('timeout_seconds', DEFAULT_TIMEOUT)
    roots = get_config('checkout_roots', None) or []
    return identity, node, broker_dir, timeout, roots


def valid_settings(node, broker_dir, timeout, roots) -> bool:
    """Every path setting is an absolute local path, judged from the string alone; the timeout 1 to 3600."""
    return (isinstance(timeout, int) and not isinstance(timeout, bool) and 1 <= timeout <= 3600
            and local_absolute(node) and local_absolute(broker_dir)
            and isinstance(roots, list) and all(local_absolute(root) for root in roots))


def child_env(windows: bool = WINDOWS) -> dict:
    """The broker's environment, constructed and never inherited.

    Node needs no variable to run the broker on POSIX: the broker takes its home from the OS
    account (os.userInfo), finds git at fixed paths and builds every git child's environment
    itself. Windows programs need SystemRoot (Winsock, crypto); WINDIR goes with it, as the
    broker sets both for git and PowerShell. Nothing else reaches Node: no NODE_OPTIONS or
    loader, no proxy, CA or TLS setting, no GitHub token.
    """
    return {'SystemRoot': SYSTEM_ROOT, 'WINDIR': SYSTEM_ROOT} if windows else {}


def positive(value) -> bool:
    """A positive safe integer, never a bool or a float."""
    return type(value) is int and 1 <= value <= MAX_SAFE


def number(value):
    """A request number as the broker reads it: a positive safe integer, an integral float (7.0) as 7; else None."""
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return value if positive(value) else None


def build_request(operation: str, args: dict) -> dict:
    """The broker request: a fresh operationId for every write; verify names the earlier one."""
    fields = {key: value for key, value in args.items() if key != 'checkout'}
    if operation != 'verify':
        fields['operationId'] = str(uuid.uuid4())
    return {**fields, 'operation': operation}


def encode_request(request: dict):
    """The request as the broker measures it (UTF-8 JSON), or None when it exceeds a broker limit."""
    try:
        data = json.dumps(request, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    except UnicodeEncodeError:
        return None  # A lone surrogate is no UTF-8 text.
    body = request.get('body')
    if len(data) > MAX_REQUEST or isinstance(body, str) and len(body.encode('utf-8')) > MAX_BODY_BYTES:
        return None
    return data


def kill_tree(process, windows: bool = WINDOWS) -> bool:
    """Stops the child and every process it started: its process group, on Windows its process tree.

    True when the tree was stopped. When taskkill or killpg fails, only the direct child is
    killed and the answer is False.
    """
    try:
        if windows:
            stopped = subprocess.run([TASKKILL, '/T', '/F', '/PID', str(process.pid)], stdin=subprocess.DEVNULL,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
                                     check=False).returncode == 0
        else:
            os.killpg(process.pid, SIGKILL)
            stopped = True
    except ProcessLookupError:
        stopped = True  # The group has no process left.
    except (OSError, subprocess.SubprocessError):
        stopped = False
    if not stopped:
        try:
            process.kill()
        except OSError:
            pass  # Already reported: the answer is False, the teardown incomplete.
    return stopped


def read_to_eof(stream, outcome: list) -> None:
    """Reads `stream` and closes it; appends its bytes on a clean EOF, else 'overflow' or 'read-error'."""
    chunks, size = [], 0
    try:
        with stream:
            while chunk := stream.read1(4096):
                size += len(chunk)
                if size > MAX_OUTPUT:
                    outcome.append('overflow')
                    return
                chunks.append(chunk)
    except (OSError, ValueError):
        outcome.append('read-error')
        return
    outcome.append(b''.join(chunks))


def write_request(stream, data: bytes) -> None:
    try:
        with stream:
            stream.write(data)
    except OSError:
        pass  # The child exited without reading its request; its exit code tells.


def stop(process, reader, error: str, windows: bool) -> ChildFailed:
    """Stops the process tree and waits a bounded time for the child and the reader to end."""
    complete = kill_tree(process, windows)
    try:
        process.wait(timeout=GRACE)
    except subprocess.TimeoutExpired:
        complete = False
    # The reader closes stdout when it ends. A process that left the tree and still holds the
    # pipe keeps that daemon thread blocked: the pipe is then reported, never parsed.
    reader.join(GRACE)
    return ChildFailed(error, None if complete and not reader.is_alive() else 'teardown-incomplete')


def run_child(argv: list, data: bytes, cwd: str, timeout: int, windows: bool = WINDOWS) -> tuple:
    """(exit code, stdout) of the broker child, in its own process group, stderr discarded.

    stdout counts only when its reader reached a clean EOF within the deadline and the child
    then exited within it. Otherwise the whole process tree is stopped and ChildFailed raised:
    broker-timeout past the deadline (a descendant that holds the pipe open included),
    broker-failed for oversized output or a read error.
    """
    group = {'creationflags': CREATE_NEW_PROCESS_GROUP} if windows else {'start_new_session': True}
    # List argv, no shell: the same call on Windows and POSIX. The broker refuses any argument.
    process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               cwd=cwd, env=child_env(windows), **group)
    deadline = time.monotonic() + timeout
    outcome = []
    reader = threading.Thread(target=read_to_eof, args=(process.stdout, outcome), daemon=True)
    reader.start()
    threading.Thread(target=write_request, args=(process.stdin, data), daemon=True).start()
    reader.join(timeout)
    if not outcome:
        raise stop(process, reader, 'broker-timeout', windows)
    if not isinstance(outcome[0], bytes):
        raise stop(process, reader, 'broker-failed', windows)
    try:
        code = process.wait(timeout=max(0.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        raise stop(process, reader, 'broker-timeout', windows) from None
    return code, outcome[0]


def broker_argv(identity: str, node_setting: str, broker_setting: str):
    """([node, entrypoint], broker directory) of an identity, both resolved to existing local paths, or None."""
    broker_dir, node = local_path(broker_setting, 'dir'), local_path(node_setting, 'file')
    script = broker_dir and local_path(str(broker_dir / f'github-{identity}.mts'), 'file')
    if not script or not node:
        return None
    return [str(node), str(script)], broker_dir


def prepare(tool: str, args, get_config):
    """(argv, working directory, identity, request, its bytes, timeout) of a valid call, or the plugin's refusal."""
    identity, node_setting, broker_setting, timeout, roots = settings(get_config)
    if identity not in IDENTITIES:
        return refusal('identity-not-configured')
    operation, required, optional, _description = TOOLS[tool]
    allowed = {'repository', *required, *optional}
    if not isinstance(args, dict) or not allowed.issuperset(args) or not all(key in args for key in ('repository', *required)):
        return refusal('invalid-request')
    # Every path setting is absolute, resolved before any working directory applies; Node is
    # never looked up on PATH.
    if not valid_settings(node_setting, broker_setting, timeout, roots):
        return refusal('invalid-settings')
    numbers = {key: number(args[key]) for key in NUMBERS if key in args}
    if None in numbers.values():
        return refusal('invalid-request')
    request = build_request(operation, {**args, **numbers})
    data = encode_request(request)
    if data is None:
        return refusal('invalid-request')
    checkout = checkout_path(args['checkout'], roots) if 'checkout' in allowed else None
    if 'checkout' in allowed and checkout is None:
        return refusal('invalid-request')
    located = broker_argv(identity, node_setting, broker_setting)
    if located is None:
        return refusal('broker-unavailable')
    argv, broker_dir = located
    return argv, str(checkout or broker_dir), identity, request, data, timeout


def invoke(tool: str, args, get_config) -> str:
    """Validate the call, run `<node> <broker_dir>/github-<identity>.mts` with the request on stdin."""
    prepared = prepare(tool, args, get_config)
    if isinstance(prepared, str):
        return prepared
    argv, cwd, identity, request, data, timeout = prepared
    ids = {'operationId': request['operationId'].lower()} if request['operation'] != 'identity' else {}
    try:
        code, stdout = run_child(argv, data, cwd, timeout)
    except ChildFailed as failed:
        return refusal(failed.error, **ids, **({'cause': failed.cause} if failed.cause else {}))
    except OSError:
        return refusal('broker-unavailable')
    public = receipt(stdout, code, request, identity)
    return refusal('broker-failed', **ids) if public is None else json.dumps(public, separators=(',', ':'), ensure_ascii=False)


def same(left, right) -> bool:
    """Equal values of one type: a receipt's true is no request's 1."""
    return type(left) is type(right) and left == right


def receipt(stdout: bytes, code: int, request: dict, runtime: str):
    """The broker's receipt reduced to its public fields, or None when it is no consistent receipt.

    A receipt is one JSON object whose `ok` agrees with the exit code (0 exactly when ok), whose
    `operationId` is this request's (the broker reports it in lowercase) and required whenever ok,
    whose `runtime` is this profile's identity, whose repository, operation and targets repeat the
    request's where it names them, which names an error code whenever not ok, every field a
    success of its operation names whenever ok, and whose public fields are plain values: numbers
    positive safe integers, error, reason, cause and result one of the broker's fixed codes.
    """
    try:
        parsed = json.loads(stdout.decode('utf-8'))
    except ValueError:
        return None
    if not isinstance(parsed, dict) or not isinstance(parsed.get('ok'), bool) or parsed['ok'] != (code == 0):
        return None
    ok = parsed['ok']
    public = {key: parsed[key] for key in PUBLIC_FIELDS if key in parsed}
    required = ('operationId', 'runtime', 'repository', *SUCCESS_FIELDS[request['operation']]) if ok else ('error',)
    if not all(key in public for key in required) or not all(isinstance(value, (str, int, bool)) for value in public.values()):
        return None
    if not all(positive(public[key]) for key in POSITIVE if key in public) or not all(
            public[key] in codes for key, codes in CODE_FIELDS.items() if key in public):
        return None
    expected = {**request, 'operationId': request['operationId'].lower(), 'runtime': runtime}
    if not all(same(public[key], expected[key]) for key in ('operationId', 'runtime', *ECHOED) if key in public and key in expected):
        return None
    return public if not ok or public.get('status', 'verified') == 'verified' else None


def handler(tool: str, get_config):
    """A Hermes tool handler for one broker operation. It never raises."""
    def handle(args, **_kwargs) -> str:
        try:
            return invoke(tool, args, get_config)
        except Exception:  # noqa: BLE001 - a tool handler returns JSON, never an exception
            return refusal('plugin-error')
    handle.__name__ = tool
    return handle
