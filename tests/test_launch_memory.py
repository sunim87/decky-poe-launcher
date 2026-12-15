import os
import unittest
from unittest.mock import patch

import launch_memory as memory


class LaunchMemoryTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop(memory.MARKER, None)
        self.command = [os.path.abspath("Proton 10.0/proton"), "run", "Path of Exile.exe", "--no-lmdb"]

    def test_policy_is_reversed_for_the_game_and_arguments_are_preserved(self):
        with patch.object(memory, "change_pages", return_value=True) as change, patch("os.execv") as execute:
            memory.run("launcher", self.command)
            change.assert_called_once_with(True)
            self.assertEqual(os.environ[memory.MARKER], "1")
            execute.assert_called_once_with(self.command[0], self.command)
            memory.run("game", self.command)
            change.assert_called_with(False)
            self.assertNotIn(memory.MARKER, os.environ)
            execute.assert_called_with(self.command[0], self.command)

    def test_keep_parent_policy_and_fall_back_on_failure(self):
        for mode in [1, 3, -1, 0]:
            with self.subTest(mode=mode), patch("sys.platform", "linux"), patch("ctypes.CDLL") as lib, patch("os.execv") as execute:
                prctl = lib.return_value.prctl
                prctl.side_effect = [mode, -1]
                memory.run("launcher", self.command)
                memory.run("game", self.command)
                self.assertEqual(prctl.call_count, 2 if mode == 0 else 1)
                self.assertNotIn(memory.MARKER, os.environ)
                self.assertEqual(execute.call_count, 2)

    def test_unavailable_prctl_does_not_block_launch(self):
        with patch("sys.platform", "linux"), patch("ctypes.CDLL", side_effect=OSError), patch("os.execv") as execute:
            memory.run("launcher", self.command)
            self.assertNotIn(memory.MARKER, os.environ)
            execute.assert_called_once_with(self.command[0], self.command)

    def test_never_enable_pages_without_an_owned_change(self):
        with patch.object(memory, "change_pages") as change, patch("os.execv"):
            memory.run("game", self.command)
            change.assert_not_called()

    def test_bad_helper_arguments_never_exec(self):
        with patch("os.execv") as execute:
            for mode, args in [("other", self.command), ("game", []), ("launcher", ["proton"])]:
                with self.assertRaises(SystemExit):
                    memory.run(mode, args)
            execute.assert_not_called()
