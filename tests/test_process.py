"""The broker child process: constructed environment, bounded output, process-tree teardown.

These tests start real child processes (the Python running the tests stands in for Node), so
they hold on POSIX and on Windows alike.
"""
import os
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest

from plugin import runner
from plugin.runner import MAX_OUTPUT, OutputTooLarge, kill_tree, run_child

PYTHON = os.path.realpath(sys.executable)


def python(code: str) -> list:
    return [PYTHON, '-I', '-c', code]


def test_the_child_reads_stdin_and_only_stdout_comes_back(tmp_path):
    code = ('import sys;data=sys.stdin.buffer.read();sys.stderr.write("x"*1000000);'
            'sys.stdout.write(str(len(data)));sys.exit(3)')
    assert run_child(python(code), b'abc', str(tmp_path), 30) == (3, b'3')


def test_a_child_that_never_reads_its_request_still_reports_its_exit(tmp_path):
    assert run_child(python('import sys;sys.exit(1)'), b'x' * (4 * 1024 * 1024), str(tmp_path), 30) == (1, b'')


def test_oversized_output_stops_the_child_at_once(tmp_path):
    code = f'import sys,time;sys.stdout.write("x"*{MAX_OUTPUT + 1});sys.stdout.flush();time.sleep(60)'
    started = time.monotonic()
    with pytest.raises(OutputTooLarge):
        run_child(python(code), b'', str(tmp_path), 60)
    assert time.monotonic() - started < 30


def test_a_timeout_stops_the_whole_process_tree(tmp_path):
    """The child starts a grandchild that keeps writing a heartbeat; after the timeout it must stop."""
    beat = tmp_path / 'beat'
    grandchild = f'import time\nwhile True:\n    open({str(beat)!r},"a").write("x")\n    time.sleep(0.05)\n'
    code = (f'import subprocess,sys,time;subprocess.Popen([sys.executable,"-I","-c",{grandchild!r}]);'
            f'time.sleep(60)')
    with pytest.raises(subprocess.TimeoutExpired):
        run_child(python(code), b'', str(tmp_path), 3)
    assert beat.exists(), 'the grandchild ran'
    time.sleep(1)
    size = beat.stat().st_size
    time.sleep(1)
    assert beat.stat().st_size == size, 'the grandchild outlived the timeout'


@pytest.mark.parametrize('windows', [False, True])
def test_the_child_environment_is_constructed(windows):
    expected = {'SystemRoot': 'C:\\Windows', 'WINDIR': 'C:\\Windows'} if windows else {}
    assert runner.child_env(windows) == expected


class Child:
    """A stand-in for the Popen object kill_tree receives."""

    def __init__(self):
        self.pid, self.killed = 4242, 0

    def kill(self):
        self.killed += 1


def test_posix_teardown_kills_the_process_group(monkeypatch):
    signals = []
    monkeypatch.setattr(os, 'killpg', lambda pid, sig: signals.append((pid, sig)), raising=False)
    child = Child()
    kill_tree(child, windows=False)
    assert signals == [(4242, runner.SIGKILL)] and child.killed == 1


def test_posix_teardown_of_a_finished_group_still_kills_the_child(monkeypatch):
    def gone(_pid, _sig):
        raise ProcessLookupError
    monkeypatch.setattr(os, 'killpg', gone, raising=False)
    child = Child()
    kill_tree(child, windows=False)
    assert child.killed == 1


@pytest.mark.parametrize('outcome', [None, subprocess.TimeoutExpired('taskkill', 30), FileNotFoundError('taskkill')])
def test_windows_teardown_kills_the_process_tree(monkeypatch, outcome):
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        if outcome:
            raise outcome
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(subprocess, 'run', run)
    child = Child()
    kill_tree(child, windows=True)
    [(argv, kwargs)] = calls
    assert argv == ['C:\\Windows\\System32\\taskkill.exe', '/T', '/F', '/PID', '4242']
    assert kwargs['check'] is False and 'shell' not in kwargs
    assert child.killed == 1
