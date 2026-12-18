"""Resolve only absolute local paths, optionally confined to approved checkout roots."""
import ntpath
import os
import posixpath
import re
from pathlib import Path

from .child_process import WINDOWS

# Two leading separators name a UNC share or a device (\\server\share, \\?\, \\.\, //server):
# refused before any filesystem call could reach the network.
UNC = re.compile(r'^[\\/]{2}')
WINDOWS_ABSOLUTE = re.compile(r'^[A-Za-z]:[\\/]')


def local_absolute(value, windows: bool = WINDOWS) -> bool:
    """A string that is an absolute local path: on Windows with a drive letter, never UNC, device or relative."""
    if not isinstance(value, str) or '\0' in value or UNC.match(value):
        return False
    return bool(WINDOWS_ABSOLUTE.match(value)) if windows else value.startswith('/')


def inside(path: str, root: str, windows: bool = WINDOWS) -> bool:
    """`path` is `root` or below it, compared as strings; case-insensitively on Windows."""
    module = ntpath if windows else posixpath
    path, root = (module.normcase(module.normpath(value)) for value in (path, root))
    return path == root or path.startswith(root.rstrip(module.sep) + module.sep)


def local_path(value, kind: str):
    """The real path of a directory or file (kind 'dir' or 'file'), or None.

    Every caller has checked `value` with local_absolute before this first filesystem access;
    the resolved path is checked again, so a link that leads to a share is refused as well.
    """
    try:
        real = os.path.realpath(value, strict=True)
    except (OSError, ValueError):
        return None
    if not local_absolute(real) or not (os.path.isdir(real) if kind == 'dir' else os.path.isfile(real)):
        return None
    return Path(real)


def checkout_path(value, roots: list):
    """The real checkout directory, inside one of `roots` when roots are configured, or None.

    Without roots any local absolute directory counts. A '..' component is refused before any
    filesystem access: the OS resolves it after the links, changing where the path points. A
    relative path and a path outside the configured roots are refused before filesystem access.
    """
    if (not local_absolute(value) or '..' in re.split(r'[\\/]', value)
            or roots and not any(inside(value, root) for root in roots)):
        return None
    real = local_path(value, 'dir')
    if real is None or not roots:
        return real
    real_roots = (local_path(root, 'dir') for root in roots)
    return real if any(root and inside(str(real), str(root)) for root in real_roots) else None
