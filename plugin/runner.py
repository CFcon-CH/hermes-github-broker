"""Run one broker operation as this profile's identity and return the broker's receipt."""
import json
import os
import re
import shutil
import signal
import subprocess
import threading
import uuid
from pathlib import Path

from .schemas import TOOLS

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


class OutputTooLarge(Exception):
    """The child wrote more than MAX_OUTPUT bytes to stdout."""


def refusal(error: str, **extra) -> str:
    """A fixed plugin-side error in the broker's failure shape."""
    return json.dumps({'ok': False, 'error': error, **extra})


def local_absolute(value, windows: bool = WINDOWS) -> bool:
    """A string that is an absolute local path: on Windows with a drive letter, never UNC, device or relative."""
    if not isinstance(value, str) or '\0' in value or UNC.match(value):
        return False
    return bool(WINDOWS_ABSOLUTE.match(value)) if windows else value.startswith('/')


def local_path(value, kind: str):
    """The real path of a local absolute directory or file (kind 'dir' or 'file'), or None.

    The string is checked before any filesystem access, and the resolved path again, so a link
    that leads to a share is refused as well.
    """
    if not local_absolute(value):
        return None
    try:
        real = os.path.realpath(value, strict=True)
    except (OSError, ValueError):
        return None
    if not local_absolute(real) or not (os.path.isdir(real) if kind == 'dir' else os.path.isfile(real)):
        return None
    return Path(real)


DEFAULT_NODE = (None, '', 'node')


def resolve_node(value):
    """The absolute Node executable: the setting's absolute path, or `node` looked up on PATH once here."""
    if value in DEFAULT_NODE:
        value = shutil.which('node')
    return local_path(value, 'file')


def settings(get_config) -> tuple:
    """(identity, node setting, broker directory setting, timeout) from this profile's plugin settings."""
    identity = get_config('identity', 'none')
    node = get_config('node_path', 'node')
    broker_dir = get_config('broker_dir', '') or str(DEFAULT_BROKER_DIR)
    timeout = get_config('timeout_seconds', DEFAULT_TIMEOUT)
    return identity, node, broker_dir, timeout


def child_env(windows: bool = WINDOWS) -> dict:
    """The broker's environment, constructed and never inherited.

    Node needs no variable to run the broker on POSIX: the broker takes its home from the OS
    account (os.userInfo), finds git at fixed paths and builds every git child's environment
    itself. Windows programs need SystemRoot (Winsock, crypto); WINDIR goes with it, as the
    broker sets both for git and PowerShell. Nothing else reaches Node: no NODE_OPTIONS or
    loader, no proxy, CA or TLS setting, no GitHub token.
    """
    return {'SystemRoot': SYSTEM_ROOT, 'WINDIR': SYSTEM_ROOT} if windows else {}


def build_request(operation: str, args: dict) -> dict:
    """The broker request: a fresh operationId for every write; verify names the earlier one."""
    fields = {key: value for key, value in args.items() if key != 'checkout'}
    if operation != 'verify':
        fields['operationId'] = str(uuid.uuid4())
    return {**fields, 'operation': operation}


def kill_tree(process, windows: bool = WINDOWS) -> None:
    """Stops the child and every process it started: its process group, on Windows its process tree."""
    try:
        if windows:
            subprocess.run([TASKKILL, '/T', '/F', '/PID', str(process.pid)], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=False)
        else:
            os.killpg(process.pid, SIGKILL)
    except (OSError, subprocess.SubprocessError):
        pass  # Already gone, or taskkill unavailable: the direct child is still killed below.
    process.kill()


def run_child(argv: list, data: bytes, cwd: str, timeout: int, windows: bool = WINDOWS) -> tuple:
    """(exit code, stdout) of the broker child, in its own process group, stderr discarded.

    Raises TimeoutExpired or OutputTooLarge after stopping the whole process tree.
    """
    group = {'creationflags': CREATE_NEW_PROCESS_GROUP} if windows else {'start_new_session': True}
    # List argv, no shell: the same call on Windows and POSIX. The broker refuses any argument.
    process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               cwd=cwd, env=child_env(windows), **group)
    chunks, oversized = [], threading.Event()

    def read() -> None:
        size = 0
        with process.stdout:
            while chunk := process.stdout.read1(4096):
                size += len(chunk)
                if size > MAX_OUTPUT:
                    oversized.set()
                    kill_tree(process, windows)
                    return
                chunks.append(chunk)

    def write() -> None:
        try:
            with process.stdin:
                process.stdin.write(data)
        except OSError:
            pass  # The child exited without reading its request; its exit code tells.
    threads = [threading.Thread(target=read, daemon=True), threading.Thread(target=write, daemon=True)]
    for thread in threads:
        thread.start()
    try:
        code = process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_tree(process, windows)
        process.wait()
        raise
    finally:
        # A process that kept the pipe open after the child exited cannot hold the call.
        threads[0].join(timeout=5)
    if oversized.is_set():
        raise OutputTooLarge
    return code, b''.join(chunks)


def prepare(tool: str, args, get_config):
    """(argv, working directory, request, timeout) of a valid call, or the plugin's refusal as a string."""
    identity, node_setting, broker_setting, timeout = settings(get_config)
    if identity not in IDENTITIES:
        return refusal('identity-not-configured')
    operation, required, optional, _description = TOOLS[tool]
    allowed = {'repository', *required, *optional}
    if not isinstance(args, dict) or not allowed.issuperset(args) or not all(key in args for key in ('repository', *required)):
        return refusal('invalid-request')
    if not isinstance(timeout, int) or isinstance(timeout, bool) or not 1 <= timeout <= 3600:
        return refusal('invalid-settings')
    # Both settings must be absolute local paths, resolved before any working directory applies.
    if not local_absolute(broker_setting) or (node_setting not in DEFAULT_NODE and not local_absolute(node_setting)):
        return refusal('invalid-settings')
    checkout = local_path(args['checkout'], 'dir') if 'checkout' in allowed else None
    if 'checkout' in allowed and checkout is None:
        return refusal('invalid-request')
    broker_dir, node = local_path(broker_setting, 'dir'), resolve_node(node_setting)
    script = broker_dir and local_path(str(broker_dir / f'github-{identity}.mts'), 'file')
    if not script or not node:
        return refusal('broker-unavailable')
    return [str(node), str(script)], str(checkout or broker_dir), build_request(operation, args), timeout


def invoke(tool: str, args, get_config) -> str:
    """Validate the call, run `<node> <broker_dir>/github-<identity>.mts` with the request on stdin."""
    prepared = prepare(tool, args, get_config)
    if isinstance(prepared, str):
        return prepared
    argv, cwd, request, timeout = prepared
    # The broker reports the operationId in lowercase.
    operation_id = str(request['operationId']).lower()
    ids = {'operationId': operation_id} if request['operation'] != 'identity' else {}
    try:
        code, stdout = run_child(argv, json.dumps(request).encode('utf-8'), cwd, timeout)
    except subprocess.TimeoutExpired:
        return refusal('broker-timeout', **ids)
    except OutputTooLarge:
        return refusal('broker-failed', **ids)
    except OSError:
        return refusal('broker-unavailable')
    public = receipt(stdout, code, operation_id)
    return refusal('broker-failed', **ids) if public is None else json.dumps(public, separators=(',', ':'), ensure_ascii=False)


def receipt(stdout: bytes, code: int, operation_id: str):
    """The broker's receipt reduced to its public fields, or None when it is no consistent receipt.

    A receipt is one JSON object whose `ok` agrees with the exit code (0 exactly when ok), whose
    `operationId`, when present, is this request's, which names an operationId whenever ok, which
    names an error code whenever not ok, and whose public fields are plain values.
    """
    try:
        parsed = json.loads(stdout.decode('utf-8'))
    except ValueError:
        return None
    if not isinstance(parsed, dict) or not isinstance(parsed.get('ok'), bool) or parsed['ok'] != (code == 0):
        return None
    ok = parsed['ok']
    public = {key: parsed[key] for key in PUBLIC_FIELDS if key in parsed}
    consistent = (parsed.get('operationId', None if ok else operation_id) == operation_id
                  and (ok or isinstance(parsed.get('error'), str))
                  and all(isinstance(value, (str, int, bool)) for value in public.values()))
    return public if consistent else None


def handler(tool: str, get_config):
    """A Hermes tool handler for one broker operation. It never raises."""
    def handle(args, **_kwargs) -> str:
        try:
            return invoke(tool, args, get_config)
        except Exception:  # noqa: BLE001 - a tool handler returns JSON, never an exception
            return refusal('plugin-error')
    handle.__name__ = tool
    return handle
