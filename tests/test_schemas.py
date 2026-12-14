"""Tool schemas follow the broker contract and the manifest."""
import re

from conftest import ROOT
from plugin.schemas import FIELDS, TOOLS, schema

OPERATIONS = {
    'identity', 'verify', 'issue.create', 'issue.comment', 'issue.update', 'branch.push', 'pr.create', 'pr.update',
    'pr.comment', 'pr.ready', 'pr.merge', 'run.rerun', 'run.cancel', 'branch.delete',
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
    assert schema('github_pr_merge')['parameters']['properties']['sha']['pattern'] == '^[0-9a-f]{40}$'
    assert schema('github_issue_update')['parameters']['properties']['stateReason']['enum'] == [
        'completed', 'not_planned', 'reopened']
    assert schema('github_branch_push')['parameters']['required'] == ['repository', 'checkout', 'branch', 'sha']
    assert schema('github_identity')['parameters']['required'] == ['repository']
