"""Start the broker in an isolated process group and collect a bounded answer."""
import os
import signal
import subprocess
import threading
import time

WINDOWS = os.name == 'nt'
# The broker fixes C:\Windows for every program it starts; the plugin uses the same fixed root.
SYSTEM_ROOT = 'C:\\Windows'
TASKKILL = SYSTEM_ROOT + '\\System32\\taskkill.exe'
CREATE_NEW_PROCESS_GROUP = 0x00000200
SIGKILL = getattr(signal, 'SIGKILL', 9)
# One receipt is one short JSON line; anything longer is not a receipt.
MAX_OUTPUT = 65536
# Seconds the teardown waits for the killed child and for the reader to see the pipe close.
GRACE = 5


class ChildFailed(Exception):
    """The child gave no complete receipt. `error` is the plugin's code; `cause` names an incomplete teardown."""

    def __init__(self, error: str, cause=None):
        super().__init__(error)
        self.error, self.cause = error, cause


def child_env(windows: bool = WINDOWS) -> dict:
    """The broker's environment, constructed and never inherited.

    Node needs no variable to run the broker on POSIX: the broker takes its home from the OS
    account (os.userInfo), finds git at fixed paths and builds every git child's environment
    itself. Windows programs need SystemRoot (Winsock, crypto); WINDIR goes with it, as the
    broker sets both for git and PowerShell. Nothing else reaches Node: no NODE_OPTIONS or
    loader, no proxy, CA or TLS setting, no GitHub token.
    """
    return {'SystemRoot': SYSTEM_ROOT, 'WINDIR': SYSTEM_ROOT} if windows else {}


def kill_tree(process, windows: bool = WINDOWS) -> bool:
    """Stops the child and every process it started: its process group, on Windows its process tree.

    True when the tree was stopped. When taskkill or killpg fails, only the direct child is
    killed and the answer is False.
    """
    try:
        if windows:
            stopped = subprocess.run([TASKKILL, '/T', '/F', '/PID', str(process.pid)], stdin=subprocess.DEVNULL,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
                                     check=False).returncode == 0
        else:
            os.killpg(process.pid, SIGKILL)
            stopped = True
    except ProcessLookupError:
        stopped = True  # The group has no process left.
    except (OSError, subprocess.SubprocessError):
        stopped = False
    if not stopped:
        try:
            process.kill()
        except OSError:
            pass  # Already reported: the teardown incomplete.
    return stopped


def read_to_eof(stream, outcome: list) -> None:
    """Reads `stream` and closes it; appends its bytes on a clean EOF, else 'overflow' or 'read-error'."""
    chunks, size = [], 0
    try:
        with stream:
            while chunk := stream.read1(4096):
                size += len(chunk)
                if size > MAX_OUTPUT:
                    outcome.append('overflow')
                    return
                chunks.append(chunk)
    except (OSError, ValueError):
        outcome.append('read-error')
        return
    outcome.append(b''.join(chunks))


def write_request(stream, data: bytes) -> None:
    try:
        with stream:
            stream.write(data)
    except OSError:
        pass  # The child exited without reading its request; its exit code tells.


def stop(process, reader, error: str, windows: bool) -> ChildFailed:
    """Stops the process tree and waits a bounded time for the child and the reader to end."""
    complete = kill_tree(process, windows)
    try:
        process.wait(timeout=GRACE)
    except subprocess.TimeoutExpired:
        complete = False
    # The reader closes stdout when it ends. A process that left the tree and still holds the
    # pipe keeps that daemon thread blocked: the pipe is then reported, never parsed.
    reader.join(GRACE)
    return ChildFailed(error, None if complete and not reader.is_alive() else 'teardown-incomplete')


def run_child(argv: list, data: bytes, cwd: str, timeout: int, windows: bool = WINDOWS) -> tuple:
    """(exit code, stdout) of the broker child, in its own process group, stderr discarded.

    stdout counts only when its reader reached a clean EOF within the deadline and the child
    then exited within it. Otherwise the whole process tree is stopped and ChildFailed raised:
    broker-timeout past the deadline (a descendant that holds the pipe open included),
    broker-failed for oversized output or a read error.
    """
    group = {'creationflags': CREATE_NEW_PROCESS_GROUP} if windows else {'start_new_session': True}
    # List argv, no shell: the same call on Windows and POSIX. The broker refuses any argument.
    process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               cwd=cwd, env=child_env(windows), **group)
    deadline = time.monotonic() + timeout
    outcome = []
    reader = threading.Thread(target=read_to_eof, args=(process.stdout, outcome), daemon=True)
    reader.start()
    threading.Thread(target=write_request, args=(process.stdin, data), daemon=True).start()
    reader.join(timeout)
    if not outcome:
        raise stop(process, reader, 'broker-timeout', windows)
    if not isinstance(outcome[0], bytes):
        raise stop(process, reader, 'broker-failed', windows)
    try:
        code = process.wait(timeout=max(0.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        raise stop(process, reader, 'broker-timeout', windows) from None
    return code, outcome[0]
