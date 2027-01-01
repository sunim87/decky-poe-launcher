"""Exercise the actual Linux wait loop with a stand-in for Proton and two clients."""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


@unittest.skipUnless(sys.platform == "linux" and hasattr(os, "pidfd_open"), "Linux pidfd")
class ReturnTests(unittest.TestCase):
    def test_marker_reader_handles_legacy_empty_files_and_ignores_invalid_files(self):
        import launch_memory as helper
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "committed"
            self.assertIsNone(helper.read_marker(file, 32))
            file.touch()
            self.assertEqual(helper.read_marker(file, 32), b"")
            file.write_bytes(b"x"*32)
            link = file.with_name("other")
            link.symlink_to(file)
            self.assertIsNone(helper.read_marker(link, 32))
            self.assertEqual(helper.read_marker(file, 32), b"x"*32)
            file.write_bytes(b"x"*33)
            self.assertIsNone(helper.read_marker(file, 32))
            self.assertIsNone(helper.read_marker(file.parent, 32))
            file.unlink()
            os.mkfifo(file)
            self.assertIsNone(helper.read_marker(file, 32))

    def test_poll_supports_descriptors_beyond_fd_setsize(self):
        import fcntl
        import launch_memory as helper
        import resource
        if resource.getrlimit(resource.RLIMIT_NOFILE)[0] <= 1024:
            self.skipTest("low fd limit")
        r, w = os.pipe()
        try:
            high = fcntl.fcntl(r, fcntl.F_DUPFD_CLOEXEC, 1024)
            try:
                self.assertEqual(helper.readable(high, timeout=0), set())
                os.write(w, b"x")
                self.assertEqual(helper.readable(high, timeout=0), {high})
            finally:
                os.close(high)
        finally:
            os.close(r)
            os.close(w)

    def test_only_abandoned_private_sessions_are_pruned(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("helper", Path(__file__).resolve().parents[1] / "launch_memory.py")
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        with tempfile.TemporaryDirectory() as tmp:
            folders = [Path(tmp) / f".poe-sleep-{n:08d}" for n in range(6)]
            for folder in folders:
                folder.mkdir(mode=0o700)
                (folder / "managed-v2").touch()
                (folder / "reports.json").touch()
            (folders[2] / "not-owned").touch()
            (folders[3] / "managed-v2").unlink()
            (folders[4] / "request").symlink_to(folders[1] / "reports.json")
            folders[5].chmod(0o755)
            live = helper.lock_folder(folders[1])
            try:
                helper.prune_abandoned(tmp)
                self.assertFalse(folders[0].exists())
                for folder in folders[1:]:
                    self.assertTrue((folder / "reports.json").exists())
            finally:
                os.close(live)

    def test_abrupt_exit_then_recovery_preserves_live_sessions(self):
        import launch_memory as helper
        import select
        child = """
import os, sys
from pathlib import Path
from launch_memory import lock_folder
folder = Path(sys.argv[1])
fd = lock_folder(folder)
for name in ('managed-v2', 'reports.json', 'ready.tmp', 'pid.tmp'):
    (folder / name).touch()
print('ready', flush=True)
sys.stdin.read()
"""
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / ".poe-sleep-test1234"
            folder.mkdir(mode=0o700)
            with subprocess.Popen([sys.executable, "-B", "-c", child, str(folder)],
                                  cwd=Path(helper.__file__).parent,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE) as owner:
                try:
                    self.assertTrue(select.select([owner.stdout], [], [], 4)[0])
                    self.assertEqual(owner.stdout.readline(), b"ready\n")
                    helper.prune_abandoned(tmp)
                    self.assertTrue((folder / "reports.json").is_file())
                finally:
                    owner.kill()
                    owner.wait(timeout=4)
            helper.prune_abandoned(tmp)
            self.assertFalse(folder.exists())
            helper.prune_abandoned(tmp)

    def test_return_twice_then_quit(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "run").write_text(r"""
from pathlib import Path
import os, sys, subprocess, time
folder = Path(os.environ['POE_SLEEP_DIR'])
pad = Path(os.environ['POE_GAMEPAD_STATE'] + '.paused')
count = Path("runs")
n = len(count.read_text()) if count.exists() else 0
assert not pad.exists() and not (folder/'ready').exists()
assert bool(int(os.environ['POE_RETURN'])) == bool(n)
with count.open("a") as f:
    f.write("x")
if n == 2:
    sys.exit(17)
pad.touch()
assert os.environ['POE_HANDOFF_VERSION'] == '2'
def start_client(name):
    # Popen can return before /proc/<pid>/cmdline is populated on a busy
    # host. Wait for the stand-in to execute before announcing its PID.
    client = subprocess.Popen([name], executable="/bin/cat", stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    client.stdin.write(b"!")
    client.stdin.flush()
    assert client.stdout.read(1) == b"!"
    return client
def publish(value):
    (folder/"pid.tmp").write_text(value)
    (folder/"pid.tmp").replace(folder/"request")
if n:
    # Rejected pid, cancelled handoff and immediate relaunch in one session.
    publish(str(os.getpid()) + " " + "1" * 32)
    time.sleep(.05)
    assert not (folder/"ready").exists()
    # Avoid racing a timed sleep against CPU scheduling: the old client
    # stays alive until the simulated launcher explicitly cancels it.
    previous = start_client("PathOfExile.exe")
    publish(str(previous.pid) + " " + "a" * 32)
    for _ in range(200):
        if (folder/"ready").exists() and (folder/"ready").read_text() == "a" * 32:
            break
        time.sleep(.01)
    assert (folder/"ready").read_text() == "a" * 32
    (folder/"request").unlink()
    (folder/"ready").unlink()
    (folder/"ready").symlink_to(count)
    previous.communicate(timeout=2)
game = start_client("PathOfExile_KG.exe")
ticket = "b" * 32 if n else ""
publish(str(game.pid) + (" " + ticket if ticket else ""))
for i in range(200):
    if (folder/"ready").exists() and (folder/"ready").read_text() == ticket: break
    time.sleep(.01)
assert (folder/"ready").read_text() == ticket and game.poll() is None
(folder/"committed").write_text(ticket)
game.communicate(timeout=2)
""")
            result = subprocess.run([
                sys.executable, "-I", "-S", str(Path(__file__).resolve().parents[1] / "launch_memory.py"),
                "launcher", sys.executable, "run", "POE2 Unofficial Launcher.exe"
            ], env=dict(os.environ, POE_LAUNCHER_BASE=tmp, POE_GAMEPAD_STATE=str(base/"pad")),
                cwd=tmp, timeout=20)
            self.assertEqual(result.returncode, 17)
            self.assertEqual((base / "runs").read_text(), "xxx")
            self.assertFalse(list(base.glob(".poe-sleep-*")))
