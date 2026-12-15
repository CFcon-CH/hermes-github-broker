"""The plugin root loads as a package, as the Hermes loader does, and registers every tool."""
import importlib.util
import json
import logging
import sys

from conftest import ROOT
from plugin.schemas import TOOLS

PACKAGE = '_github_broker_plugin_fixture'


def load_root():
    spec = importlib.util.spec_from_file_location(PACKAGE, ROOT / '__init__.py',
                                                  submodule_search_locations=[str(ROOT)])
    module = importlib.util.module_from_spec(spec)
    sys.modules[PACKAGE] = module
    spec.loader.exec_module(module)
    return module


class Context:
    def __init__(self, settings):
        self.settings, self.tools = settings, {}

    def get_config(self, key, default=None):
        return self.settings.get(key, default)

    def register_tool(self, **kwargs):
        self.tools[kwargs['name']] = kwargs


class SessionContext(Context):
    """A Hermes context with ctx.register_session_env."""

    def __init__(self, settings):
        super().__init__(settings)
        self.session_env = []

    def register_session_env(self, names, resolver):
        self.session_env.append((names, resolver))


def test_register_adds_one_tool_per_operation():
    ctx = Context({})
    load_root().register(ctx)
    assert list(ctx.tools) == list(TOOLS)
    for name, entry in ctx.tools.items():
        assert entry['toolset'] == 'github_broker'
        assert entry['schema']['name'] == name


def test_registered_handlers_read_the_profile_settings_at_call_time():
    ctx = Context({})
    load_root().register(ctx)
    handle = ctx.tools['github_issue_create']['handler']
    assert json.loads(handle({'repository': 'example/project', 'title': 'x'})) == {
        'ok': False, 'error': 'identity-not-configured'}
    ctx.settings['identity'] = 'claude'
    assert json.loads(handle({'repository': 'example/project'}))['error'] == 'invalid-request'


def test_register_gives_gh_the_session_environment_where_hermes_offers_it():
    ctx = SessionContext({'read_token': False})
    module = load_root()
    module.register(ctx)
    [(names, resolver)] = ctx.session_env
    assert names == ['GH_CONFIG_DIR', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']
    assert type(resolver).__name__ == 'SessionEnv' and resolver('session') == {}
    assert list(ctx.tools) == list(TOOLS)


def test_read_token_without_the_session_hook_is_reported_as_unsupported(caplog):
    caplog.set_level(logging.WARNING)
    load_root().register(Context({'identity': 'claude'}))
    [record] = caplog.records
    assert record.levelno == logging.WARNING and 'unsupported mode' in record.getMessage()
    caplog.clear()
    load_root().register(Context({'identity': 'claude', 'read_token': False}))
    assert caplog.records == []
