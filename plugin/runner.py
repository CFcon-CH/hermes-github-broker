"""Run one broker operation as this profile's identity and return the broker's receipt."""
import json
import os
import subprocess
import uuid
from pathlib import Path

from .schemas import TOOLS

IDENTITIES = ('claude', 'codex', 'qwen')
DEFAULT_BROKER_DIR = Path(__file__).resolve().parent.parent / 'broker'
DEFAULT_TIMEOUT = 300
# Ambient GitHub credentials never reach the broker; it has no fallback to them anyway.
STRIPPED_ENV = frozenset({'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'})


def refusal(error: str, **extra) -> str:
    """A fixed plugin-side error in the broker's failure shape."""
    return json.dumps({'ok': False, 'error': error, **extra})


def settings(get_config) -> tuple:
    """(identity, node, broker directory, timeout) from this profile's plugin settings."""
    identity = get_config('identity', 'none')
    node = get_config('node_path', 'node') or 'node'
    broker_dir = Path(get_config('broker_dir', '') or DEFAULT_BROKER_DIR)
    timeout = get_config('timeout_seconds', DEFAULT_TIMEOUT)
    return identity, str(node), broker_dir, timeout


def child_env() -> dict:
    """The plugin process environment without GitHub tokens (case-insensitive for Windows)."""
    return {key: value for key, value in os.environ.items() if key.upper() not in STRIPPED_ENV}


def build_request(operation: str, args: dict) -> dict:
    """The broker request: a fresh operationId for every write; verify names the earlier one."""
    fields = {key: value for key, value in args.items() if key != 'checkout'}
    if operation != 'verify':
        fields['operationId'] = str(uuid.uuid4())
    return {**fields, 'operation': operation}


def invoke(tool: str, args, get_config) -> str:
    """Validate the call, run `node <broker_dir>/github-<identity>.mts` with the request on stdin."""
    identity, node, broker_dir, timeout = settings(get_config)
    if identity not in IDENTITIES:
        return refusal('identity-not-configured')
    operation, required, optional, _description = TOOLS[tool]
    allowed = {'repository', *required, *optional}
    if not isinstance(args, dict) or not allowed.issuperset(args) or not all(key in args for key in ('repository', *required)):
        return refusal('invalid-request')
    if not isinstance(timeout, int) or isinstance(timeout, bool) or not 1 <= timeout <= 3600:
        return refusal('invalid-settings')
    cwd = broker_dir
    if 'checkout' in allowed:
        checkout = args['checkout']
        if not isinstance(checkout, str) or not os.path.isabs(checkout) or not os.path.isdir(checkout):
            return refusal('invalid-request')
        cwd = Path(checkout)
    script = broker_dir / f'github-{identity}.mts'
    if not script.is_file():
        return refusal('broker-unavailable')
    request = build_request(operation, args)
    ids = {'operationId': request['operationId']} if operation != 'identity' else {}
    try:
        # List argv, no shell: the same call on Windows and POSIX. The broker refuses any argument.
        completed = subprocess.run([node, str(script)], input=json.dumps(request).encode('utf-8'), capture_output=True,
                                   cwd=str(cwd), env=child_env(), timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return refusal('broker-timeout', **ids)
    except OSError:
        return refusal('broker-unavailable')
    return receipt(completed.stdout, ids)


def receipt(stdout: bytes, ids: dict) -> str:
    """The broker's one-line JSON receipt verbatim, or a fixed error when there is none."""
    text = stdout.decode('utf-8', errors='replace').strip()
    try:
        parsed = json.loads(text)
    except ValueError:
        return refusal('broker-failed', **ids)
    if not isinstance(parsed, dict) or not isinstance(parsed.get('ok'), bool):
        return refusal('broker-failed', **ids)
    return text


def handler(tool: str, get_config):
    """A Hermes tool handler for one broker operation. It never raises."""
    def handle(args, **_kwargs) -> str:
        try:
            return invoke(tool, args, get_config)
        except Exception:  # noqa: BLE001 - a tool handler returns JSON, never an exception
            return refusal('plugin-error')
    handle.__name__ = tool
    return handle
