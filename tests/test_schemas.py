"""Tool schemas follow the broker contract and the manifest."""
import json
import re
import uuid

import pytest

from conftest import ROOT
from plugin.schemas import FIELDS, MAX_BODY_BYTES, REPOSITORY, TOOLS, schema

OPERATIONS = {
    'identity', 'verify', 'issue.create', 'issue.comment', 'issue.update', 'branch.push', 'pr.create', 'pr.update',
    'pr.comment', 'pr.ready', 'pr.merge', 'run.rerun', 'run.cancel', 'branch.delete', 'tag.create',
}


def test_one_tool_per_operation():
    assert {operation for operation, *_ in TOOLS.values()} == OPERATIONS
    assert len(TOOLS) == len(OPERATIONS)


def test_manifest_declares_exactly_the_registered_tools():
    manifest = (ROOT / 'plugin.yaml').read_text(encoding='utf-8')
    block = manifest.split('provides_tools:\n', 1)[1].split('config_schema:', 1)[0]
    assert re.findall(r'^  - (\S+)$', block, re.MULTILINE) == list(TOOLS)


def test_schemas_are_closed_objects_with_required_repository():
    for name, (_operation, required, optional, _description) in TOOLS.items():
        parameters = schema(name)['parameters']
        assert schema(name)['name'] == name
        assert parameters['additionalProperties'] is False
        assert parameters['required'] == ['repository', *required]
        assert set(parameters['properties']) == {'repository', *required, *optional}
        assert all(key in FIELDS for key in (*required, *optional))


def test_contract_constraints():
    assert schema('github_issue_update')['parameters']['properties']['stateReason']['enum'] == [
        'completed', 'not_planned', 'reopened']
    assert schema('github_branch_push')['parameters']['required'] == ['repository', 'checkout', 'branch', 'sha']
    assert schema('github_identity')['parameters']['required'] == ['repository']


def matches(field, value) -> bool:
    return re.fullmatch(field['pattern'], value) is not None


@pytest.mark.parametrize('tool', ['github_pr_merge', 'github_pr_ready', 'github_branch_push', 'github_branch_delete'])
@pytest.mark.parametrize('value, expected', [
    ('a' * 40, True), ('a' * 64, True), ('a' * 39, False), ('a' * 41, False),
    ('a' * 63, False), ('a' * 65, False), ('A' * 64, False), ('a' * 64 + '\n', False),
])
def test_tool_accepts_only_full_lowercase_object_ids(tool, value, expected):
    field = schema(tool)['parameters']['properties']['sha']
    assert matches(field, value) is expected


@pytest.mark.parametrize('value, expected', [
    ('example/project', True), ('a_b-c/d.e', True), ('-x/y', True), ('.x/y', False), ('x/.y', False),
    ('x' * 100 + '/y', True), ('x' * 101 + '/y', False), ('x/y/z', False), ('x', False),
])
def test_repository_matches_the_broker_slug(value, expected):
    assert matches(REPOSITORY, value) is expected


# The same list tests the broker's refName() (broker/contract.test.mts).
BRANCH_NAMES = json.loads((ROOT / 'tests' / 'branch-names.json').read_text(encoding='utf-8'))['cases']


@pytest.mark.parametrize('value, expected', BRANCH_NAMES)
def test_branch_matches_the_broker_ref_name(value, expected):
    field = FIELDS['branch']
    assert (matches(field, value) and field['minLength'] <= len(value) <= field['maxLength']) is expected


def test_branch_length_is_the_brokers():
    assert (FIELDS['branch']['minLength'], FIELDS['branch']['maxLength']) == (1, 200)
    assert matches(FIELDS['branch'], 'x' * 201), 'the pattern leaves the length to maxLength'


def test_the_body_limit_is_counted_in_utf8_bytes_by_the_runner():
    assert FIELDS['body']['maxLength'] == MAX_BODY_BYTES == 32768
    assert 'UTF-8' in FIELDS['body']['description']


@pytest.mark.parametrize('value, expected', [
    (str(uuid.uuid4()), True), (str(uuid.uuid4()).upper(), True), (str(uuid.uuid1()), True),
    ('550e8400-e29b-01d4-a716-446655440000', False), ('550e8400-e29b-41d4-c716-446655440000', False),
    ('550e8400-e29b-61d4-a716-446655440000', False), ('not-a-uuid', False),
])
def test_operation_id_matches_the_broker_uuid(value, expected):
    assert matches(FIELDS['operationId'], value) is expected
