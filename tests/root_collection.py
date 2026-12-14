"""Pytest plugin: collect the repository root as a plain directory, not as a package.

The root holds the Hermes plugin's __init__.py, and its directory name (hermes-github-broker)
is no Python identifier, so pytest would import that file as a top-level module named
__init__ and fail on its relative import. The tests load the root as a package themselves.
"""
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


@pytest.hookimpl(tryfirst=True)
def pytest_collect_directory(path, parent):
    if Path(path).resolve() == ROOT:
        return pytest.Dir.from_parent(parent, path=path)
    return None
