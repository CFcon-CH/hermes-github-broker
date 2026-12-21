"""Run one broker operation as this profile's identity and return the broker's receipt."""
import json
import uuid
from pathlib import Path

from .child_process import SYSTEM_ROOT, WINDOWS, ChildFailed, run_child
from .local_paths import checkout_path, inside, local_absolute, local_path
from .schemas import MAX_BODY_BYTES, TOOLS

IDENTITIES = ('claude', 'codex', 'qwen')
DEFAULT_BROKER_DIR = Path(__file__).resolve().parent.parent / 'broker'
DEFAULT_TIMEOUT = 300
# The broker refuses a request over 64 KiB of UTF-8; the plugin refuses it before starting Node.
MAX_REQUEST = 65536
# The receipt fields the broker documents; any other field is dropped, never passed on.
PUBLIC_FIELDS = (
    'ok', 'error', 'reason', 'cause', 'operationId', 'runtime', 'repository', 'operation', 'name', 'email',
    'issueNumber', 'branch', 'sha', 'prNumber', 'targetId', 'runId', 'attempt', 'mergeSha', 'result', 'tag',
    'status', 'attribution', 'bot',
)
# Receipt fields that, when present, must repeat the request's value.
ECHOED = ('repository', 'operation', 'branch', 'tag', 'sha', 'prNumber', 'runId', 'issueNumber')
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
    'tag.create': (*VERIFIED, 'operation', 'tag', 'sha'),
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


def refusal(error: str, **extra) -> str:
    """A fixed plugin-side error in the broker's failure shape."""
    return json.dumps({'ok': False, 'error': error, **extra})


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
        return refusal('invalid-request', reason='checkout-not-allowed')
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
