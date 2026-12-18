"""The broker child process: constructed environment, bounded output to a clean EOF, process-tree teardown.

These tests start real child processes (the Python running the tests stands in for Node), so
they hold on POSIX and on Windows alike.
"""
import os
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest

from plugin import child_process as runner
from plugin.child_process import MAX_OUTPUT, ChildFailed, kill_tree, read_to_eof, run_child

PYTHON = os.path.realpath(sys.executable)
RECEIPT = '{"ok":true}'


def python(code: str) -> list:
    return [PYTHON, '-I', '-c', code]


def failure(argv, timeout, tmp_path) -> ChildFailed:
    with pytest.raises(ChildFailed) as failed:
        run_child(argv, b'', str(tmp_path), timeout)
    return failed.value


def test_the_child_reads_stdin_and_only_stdout_comes_back(tmp_path):
    code = ('import sys;data=sys.stdin.buffer.read();sys.stderr.write("x"*1000000);'
            'sys.stdout.write(str(len(data)));sys.exit(3)')
    assert run_child(python(code), b'abc', str(tmp_path), 30) == (3, b'3')


def test_a_child_that_never_reads_its_request_still_reports_its_exit(tmp_path):
    assert run_child(python('import sys;sys.exit(1)'), b'x' * (4 * 1024 * 1024), str(tmp_path), 30) == (1, b'')


def test_oversized_output_stops_the_child_at_once(tmp_path):
    code = f'import sys,time;sys.stdout.write("x"*{MAX_OUTPUT + 1});sys.stdout.flush();time.sleep(60)'
    started = time.monotonic()
    failed = failure(python(code), 60, tmp_path)
    assert (failed.error, failed.cause) == ('broker-failed', None)
    assert time.monotonic() - started < 30


def test_a_child_that_closes_stdout_but_keeps_running_times_out(tmp_path):
    """A clean EOF alone is no receipt: the child must also exit within the deadline."""
    code = f'import os,sys,time;sys.stdout.write({RECEIPT!r});sys.stdout.flush();os.close(1);time.sleep(60)'
    failed = failure(python(code), 2, tmp_path)
    assert (failed.error, failed.cause) == ('broker-timeout', None)


def heartbeat(beat) -> str:
    """A grandchild that appends to `beat` every 50 ms for at most 40 s, so none outlives the suite."""
    return f'import time\nfor _ in range(800):\n    open({str(beat)!r},"a").write("x")\n    time.sleep(0.05)\n'


def assert_stopped(beat) -> None:
    assert beat.exists(), 'the grandchild ran'
    time.sleep(1)
    size = beat.stat().st_size
    time.sleep(1)
    assert beat.stat().st_size == size, 'the grandchild outlived the call'


def test_a_timeout_stops_the_whole_process_tree(tmp_path):
    """The child starts a grandchild that keeps writing a heartbeat; after the timeout it must stop."""
    beat = tmp_path / 'beat'
    code = (f'import subprocess,sys,time;subprocess.Popen([sys.executable,"-I","-c",{heartbeat(beat)!r}],stdout=subprocess.DEVNULL);'
            f'time.sleep(60)')
    failed = failure(python(code), 3, tmp_path)
    assert (failed.error, failed.cause) == ('broker-timeout', None)
    assert_stopped(beat)


def test_a_grandchild_that_keeps_stdout_open_after_the_broker_exits_is_no_receipt(tmp_path):
    """The child writes a complete receipt and exits 0, but its grandchild inherited stdout and
    keeps it open: without a clean EOF within the deadline the receipt is never parsed."""
    beat = tmp_path / 'beat'
    code = (f'import subprocess,sys;subprocess.Popen([sys.executable,"-I","-c",{heartbeat(beat)!r}],stdout=sys.stdout);'
            f'sys.stdout.write({RECEIPT!r});sys.stdout.flush();sys.exit(0)')
    started = time.monotonic()
    failed = failure(python(code), 3, tmp_path)
    assert time.monotonic() - started < 3 + 3 * runner.GRACE + 30
    if runner.WINDOWS:
        # taskkill /T finds no tree under a parent that already exited: the grandchild keeps the
        # pipe, which is reported and never parsed.
        assert (failed.error, failed.cause) == ('broker-timeout', 'teardown-incomplete')
    else:
        # The grandchild is in the child's process group: killpg stops it and the pipe closes.
        assert (failed.error, failed.cause) == ('broker-timeout', None)
        assert_stopped(beat)


@pytest.mark.parametrize('chunks, expected', [
    ([b'a', b'b', b''], [b'ab']),
    ([b'x' * MAX_OUTPUT, b'y'], ['overflow']),
    ([b'a', OSError('broken pipe')], ['read-error']),
    ([ValueError('closed')], ['read-error']),
])
def test_the_reader_reports_its_own_outcome_and_closes_the_stream(chunks, expected):
    class Stream:
        closed = False

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            self.closed = True

        def read1(self, _size):
            chunk = chunks.pop(0)
            if isinstance(chunk, Exception):
                raise chunk
            return chunk
    stream, outcome = Stream(), []
    read_to_eof(stream, outcome)
    assert outcome == expected and stream.closed


@pytest.mark.parametrize('windows', [False, True])
def test_the_child_environment_is_constructed(windows):
    expected = {'SystemRoot': 'C:\\Windows', 'WINDIR': 'C:\\Windows'} if windows else {}
    assert runner.child_env(windows) == expected


class Child:
    """A stand-in for the Popen object kill_tree and stop receive."""

    def __init__(self, exits=True, kill_error=None):
        self.pid, self.killed, self.exits, self.kill_error = 4242, 0, exits, kill_error

    def kill(self):
        self.killed += 1
        if self.kill_error:
            raise self.kill_error

    def wait(self, timeout=None):
        if not self.exits:
            raise subprocess.TimeoutExpired('node', timeout)
        return -9


def test_posix_teardown_kills_the_process_group(monkeypatch):
    signals = []
    monkeypatch.setattr(os, 'killpg', lambda pid, sig: signals.append((pid, sig)), raising=False)
    child = Child()
    assert kill_tree(child, windows=False) is True
    assert signals == [(4242, runner.SIGKILL)] and child.killed == 0


@pytest.mark.parametrize('error, stopped', [(ProcessLookupError, True), (PermissionError, False)])
def test_posix_teardown_of_a_gone_or_foreign_group(monkeypatch, error, stopped):
    def killpg(_pid, _sig):
        raise error
    monkeypatch.setattr(os, 'killpg', killpg, raising=False)
    child = Child()
    assert kill_tree(child, windows=False) is stopped
    assert child.killed == (0 if stopped else 1), 'the direct child is killed when the group could not be'


@pytest.mark.parametrize('outcome, stopped', [
    (0, True), (128, False), (subprocess.TimeoutExpired('taskkill', 30), False), (FileNotFoundError('taskkill'), False),
])
def test_windows_teardown_checks_taskkill_and_falls_back_to_the_child(monkeypatch, outcome, stopped):
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        if isinstance(outcome, Exception):
            raise outcome
        return SimpleNamespace(returncode=outcome)
    monkeypatch.setattr(subprocess, 'run', run)
    child = Child()
    assert kill_tree(child, windows=True) is stopped
    [(argv, kwargs)] = calls
    assert argv == ['C:\\Windows\\System32\\taskkill.exe', '/T', '/F', '/PID', '4242']
    assert kwargs['check'] is False and kwargs['timeout'] == 30 and 'shell' not in kwargs
    assert child.killed == (0 if stopped else 1)


class Reader:
    def __init__(self, alive):
        self.alive, self.joined = alive, []

    def join(self, timeout=None):
        self.joined.append(timeout)

    def is_alive(self):
        return self.alive


@pytest.mark.parametrize('stopped, exits, alive, cause', [
    (True, True, False, None),
    (False, True, False, 'teardown-incomplete'),
    (True, False, False, 'teardown-incomplete'),
    (True, True, True, 'teardown-incomplete'),
])
def test_stop_waits_a_bounded_time_and_reports_an_incomplete_teardown(monkeypatch, stopped, exits, alive, cause):
    monkeypatch.setattr(runner, 'kill_tree', lambda process, windows: stopped)
    reader = Reader(alive)
    failed = runner.stop(Child(exits), reader, 'broker-timeout', False)
    assert (failed.error, failed.cause) == ('broker-timeout', cause)
    assert reader.joined == [runner.GRACE]


@pytest.mark.parametrize('windows', [False, True])
def test_a_fallback_kill_that_raises_reports_an_incomplete_teardown(monkeypatch, windows):
    """The group kill fails and so does the direct child's: the call still ends as broker-timeout
    with teardown-incomplete (invoke adds the operationId), never as an unavailable broker."""
    def killpg(_pid, _sig):
        raise PermissionError
    monkeypatch.setattr(os, 'killpg', killpg, raising=False)
    monkeypatch.setattr(subprocess, 'run', lambda argv, **kwargs: SimpleNamespace(returncode=1))
    child = Child(kill_error=PermissionError('access denied'))
    assert kill_tree(child, windows) is False and child.killed == 1
    reader = Reader(False)
    failed = runner.stop(Child(kill_error=OSError('gone')), reader, 'broker-timeout', windows)
    assert (failed.error, failed.cause) == ('broker-timeout', 'teardown-incomplete')
