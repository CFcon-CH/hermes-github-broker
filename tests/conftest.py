"""Shared test helpers: the repository root and a settings reader."""
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def config_reader(values: dict):
    """A ctx.get_config stand-in over a flat settings mapping."""
    def get_config(key, default=None):
        return values.get(key, default)
    return get_config


@pytest.fixture
def config():
    return config_reader
