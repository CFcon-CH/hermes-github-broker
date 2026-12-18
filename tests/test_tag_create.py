"""Release-tag tool registration, schema, and broker request/receipt handling."""
import json
import re
import sys

import pytest

from plugin import runner
from plugin.schemas import schema
from test_register import Context, load_root

REPOSITORY = 'example/project'
TAG = 'v1.2.3-rc.1'


@pytest.mark.parametrize('value, valid', [
    ('v0.0.0', True), ('v1.2.3-0.01a.X-y', True), ('v1.2.3-' + 'a' * 193, True),
    ('v1.2.3-' + 'a' * 194, False), ('v01.2.3', False), ('v1.2.3-01', False),
    ('v1.2.3+meta', False), ('v1.2.3-b..2', False), ('v1.2.3\n', False), ('1.2.3', False),
])
def test_tag_schema_has_a_closed_request_and_strict_version_pattern(value, valid):
    params = schema('github_tag_create')['parameters']
    assert params['required'] == ['repository', 'tag', 'sha']
    assert params['additionalProperties'] is False
    field = params['properties']['tag']
    assert (len(value) <= field['maxLength'] and bool(re.search(field['pattern'], value))) is valid


@pytest.mark.parametrize('size', [40, 64])
def test_registered_tag_tool_sends_and_returns_the_exact_targets(monkeypatch, size):
    sha = 'a' * size
    sent = []

    def run(_argv, data, cwd, _timeout):
        assert cwd == str(runner.DEFAULT_BROKER_DIR)
        request = json.loads(data)
        sent.append(request)
        result = {**request, 'ok': True, 'runtime': 'codex', 'status': 'verified',
                  'attribution': 'authenticated-installation', 'bot': 'fixture[bot]', 'unlisted': 'drop'}
        return 0, json.dumps(result).encode()

    ctx = Context({'identity': 'codex', 'node_path': sys.executable, 'read_token': False})
    load_root().register(ctx)
    # The root loader imports a distinct plugin package; patch the runner of its registered closure.
    registered_runner = sys.modules[ctx.tools['github_tag_create']['handler'].__module__]
    monkeypatch.setattr(registered_runner, 'run_child', run)
    create = ctx.tools['github_tag_create']['handler']
    targets = {'repository': REPOSITORY, 'sha': sha, 'tag': TAG}
    result = json.loads(create(targets))
    assert result['ok'] is True and result['tag'] == TAG and result['sha'] == sha
    assert 'unlisted' not in result
    assert sent == [{**targets, 'operationId': result['operationId'], 'operation': 'tag.create'}]
    assert json.loads(create({**targets, 'checkout': '.'}))['error'] == 'invalid-request'
    assert json.loads(create({'repository': REPOSITORY, 'tag': TAG}))['error'] == 'invalid-request'
    assert len(sent) == 1


@pytest.mark.parametrize('tag_result', [None, 'v1.2.4'])
def test_tag_receipt_must_echo_the_requested_tag(tag_result):
    request = {'operationId': 'a53efc04-bd70-4e79-814f-d2e319635fac', 'repository': REPOSITORY,
               'operation': 'tag.create', 'tag': TAG, 'sha': 'a' * 40}
    result = {**request, 'ok': True, 'runtime': 'codex', 'status': 'verified',
              'attribution': 'authenticated-installation', 'bot': 'fixture[bot]'}
    if tag_result is None:
        del result['tag']
    else:
        result['tag'] = tag_result
    assert runner.receipt(json.dumps(result).encode(), 0, request, 'codex') is None
