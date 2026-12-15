"""Hermes tools for the GitHub App broker: one tool per broker operation."""
import logging

from .read_token import NAMES, SessionEnv, enabled
from .runner import handler
from .schemas import TOOLS, schema

TOOLSET = 'github_broker'
LOGGER = logging.getLogger(__name__)
UNSUPPORTED = ('github-broker: read_token is on, but this Hermes has no ctx.register_session_env: unsupported mode, '
               "the agent's gh keeps whatever login it finds (README, Read access for gh)")


def register(ctx) -> None:
    """Register every broker tool and the session environment that gives gh the App's read-only token.

    Settings are read per call, so each profile uses its own identity. A Hermes without
    ``register_session_env`` gets the tools only; with read_token on that is an unsupported mode,
    reported once as a warning, since gh then keeps whatever login it finds (README).
    """
    for name in TOOLS:
        ctx.register_tool(name=name, toolset=TOOLSET, schema=schema(name), handler=handler(name, ctx.get_config))
    register_session_env = getattr(ctx, 'register_session_env', None)
    if register_session_env is not None:
        register_session_env(list(NAMES), SessionEnv(ctx.get_config))
    elif enabled(ctx.get_config):
        LOGGER.warning(UNSUPPORTED)
