"""Hermes tools for the GitHub App broker: one tool per broker operation."""
from .runner import handler
from .schemas import TOOLS, schema

TOOLSET = 'github_broker'


def register(ctx) -> None:
    """Register every broker tool. Settings are read per call, so each profile uses its own identity."""
    for name in TOOLS:
        ctx.register_tool(name=name, toolset=TOOLSET, schema=schema(name), handler=handler(name, ctx.get_config))
