"""One Hermes process of a profile for test_read_token: resolves once, with a synthetic broker whose mint is slow.

Arguments: profile home, broker directory, marks directory, policy revision, mint seconds. Each mint leaves a
file in the marks directory (``minting-<pid>`` when it starts); the resolver's answer goes to stdout.
"""
import json
import os
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from plugin import read_token, runner  # noqa: E402 - after the repository root is on the path

TOKEN = 'ghs_syntheticReadOnly.0'


def main() -> None:
    home, broker, marks, policy, seconds = sys.argv[1:6]

    def run_child(_argv, data, _cwd, _timeout):
        request = json.loads(data)
        (Path(marks) / f'minting-{os.getpid()}-{uuid.uuid4().hex}').write_text('', encoding='utf-8')
        time.sleep(float(seconds))
        expires = datetime.fromtimestamp(time.time() + 3600, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')
        return 0, json.dumps({'ok': True, 'operationId': request['operationId'], 'operation': 'token.read',
                              'runtime': 'claude', 'token': TOKEN, 'expiresAt': expires,
                              'repositories': ['example/project'], 'policyRevision': policy}).encode()
    runner.run_child = run_child
    read_token.restrict = lambda _path: None  # The real ACL script has tests of its own.
    settings = {'identity': 'claude', 'node_path': sys.executable, 'broker_dir': broker}
    resolver = read_token.SessionEnv(lambda key, default=None: settings.get(key, default), home=lambda: Path(home),
                                     policy=lambda: policy)
    print(json.dumps(resolver('worker')))


if __name__ == '__main__':
    main()
