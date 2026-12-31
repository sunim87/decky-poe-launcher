"""One-shot capture tests. Do not connect to a running display or read a real clipboard."""
import ctypes
import os
import subprocess
import unittest
from unittest.mock import Mock, call, patch
from unicodedata import normalize

from exiledeck import capture


SAMPLE = "아이템 종류: 중첩 가능 화폐\n아이템 희귀도: 화폐\n신성한 오브\n--------\n중첩 개수: 2/10"


def fake_screen():
    screen = object.__new__(capture._Screen)
    screen.d, screen.pid, screen.root, screen.clip, screen.event_type = 101, 321, 2, 20, 77
    screen.c = ctypes
    screen.x = Mock()
    screen.display = b":0"
    screen.x.XOpenDisplay.return_value = 202
    screen.xt = Mock()
    screen.xt.XTestFakeKeyEvent.return_value = 1
    codes = {0xffe3: 37, 0x63: 54, 0xffe4: 105, 0xffe1: 50, 0xffe2: 62,
             0xffe9: 64, 0xffea: 108, 0xffeb: 133, 0xffec: 134, 0xfe03: 92}
    screen.x.XKeysymToKeycode.side_effect = lambda d, sym: codes.get(sym, 0)
    screen.x.XQueryKeymap.return_value = 1
    screen.x.XInternAtom.side_effect = lambda d, name, create: {
        b"_NET_WM_PID": 10, b"_NET_WM_NAME": 11, b"UTF8_STRING": 12, b"EXILEDECK": 13,
    }[name]
    screen.x.XGetSelectionOwner.return_value = 42
    screen.x.XCreateSimpleWindow.return_value = 777
    screen.x.XGetInputFocus.side_effect = lambda d, win, mode: setattr(win._obj, "value", 8)
    screen.watch_clipboard = Mock()
    screen.event = Mock(side_effect=[
        [77, 0, 0, 101, 2, 0, 42, 20],  # XFixesSelectionNotify
        [31, 0, 1, 101, 777, 20, 12, 13],  # SelectionNotify
    ])
    screen.prop = Mock(side_effect=lambda w, k, size, *args: {
        10: 321, 11: "패스 오브 엑자일 2".encode(), 13: SAMPLE.encode(),
    }[k])
    return screen


class CaptureTests(unittest.TestCase):
    def test_korean_clipboard_and_parser_agree_on_normalization_and_spaces(self):
        from exiledeck.items import parse
        text = SAMPLE.replace("--------", "--------   ").replace("희귀도:", "희귀도\t:")
        raw = normalize("NFD", text).encode()
        self.assertEqual(parse(capture._item(raw))["stack"], 2)
        self.assertEqual(capture._item(SAMPLE.encode()), SAMPLE)

    def test_korean_and_english_items_only(self):
        samples = [SAMPLE, "아이템 종류: 반지\n등급: 희귀\n빛의 조각\n황금 반지\n--------",
                   "Rarity: Rare\nFire Mark\nGold Ring\n--------\nMods"]
        for sample in samples:
            raw = ("\ufeff" + sample.replace("\n", "\r\n") + "\r\n").encode()
            self.assertEqual(capture._item(raw), sample)
        for raw in (b"", b"private", b"Rarity: Rare\nSecret", b"\xff", SAMPLE.encode() + b"\x00",
                    SAMPLE.encode() + b"\x1b", SAMPLE.encode() + b"A" * 16000):
            with self.assertRaisesRegex(ValueError, capture._ITEM):
                capture._item(raw)

    @patch("exiledeck.capture.subprocess.run")
    def test_isolated_helper_is_local_bounded_and_redacts_failures(self, run):
        for pid, name in [(1, ":1"), (True, ":1"), ("321", ":1"), (321, ":1\n"),
                          (321, "host:1"), (321, "localhost:10.0"), (321, ":0;pwd")]:
            with self.assertRaises(ValueError):
                capture.capture_item(pid, name)
        run.assert_not_called()
        run.return_value = subprocess.CompletedProcess([], 0, SAMPLE.encode())
        with patch.dict(os.environ, {"DISPLAY": "invalid.host:0", "PRIVATE": "private"}):
            self.assertEqual(capture.capture_item(321), SAMPLE)
        args, options = run.call_args
        self.assertEqual(args[0][-3:], ["321", ":0", ":1"])
        self.assertNotIn("PRIVATE", options["env"])
        self.assertLess(options["timeout"], 3)
        self.assertIs(options["stderr"], subprocess.DEVNULL)
        run.return_value = subprocess.CompletedProcess([], -11, b"private")
        with self.assertRaisesRegex(ValueError, capture._X11):
            capture.capture_item(321, ":1.0")
        run.return_value = subprocess.CompletedProcess([], 24, b"private")
        with self.assertRaisesRegex(ValueError, capture._HELD):
            capture.capture_item(321)
        for exc in (OSError("private"), subprocess.TimeoutExpired("private", 2)):
            run.side_effect = exc
            with self.assertRaisesRegex(ValueError, capture._X11):
                capture.capture_item(321)

    def test_only_one_copy_and_one_read_after_fresh_event(self):
        screen = fake_screen()
        with patch.object(capture, "_Screen", return_value=screen) as open_screen:
            self.assertEqual(capture._run(321, [":1", ":0"]), SAMPLE)
        open_screen.assert_called_once_with(321, ":1")
        self.assertEqual(screen.xt.XTestFakeKeyEvent.call_args_list, [
            call(202, 37, 1, 0), call(202, 54, 1, 25),
            call(202, 54, 0, 100), call(202, 37, 0, 0),
        ])
        self.assertEqual(screen.x.XSync.call_args_list, [call(101, 1), call(202, 0)])
        screen.x.XConvertSelection.assert_called_once_with(101, 20, 12, 13, 777, 0)
        self.assertEqual(screen.prop.call_args_list.count(call(777, 13, 16000, 12)), 1)
        self.assertEqual(screen.x.XCloseDisplay.call_args_list, [call(202), call(101)])

    def test_wrong_pid_or_title_cannot_trigger_copy(self):
        for pid, title in [(322, b"Path of Exile 2"), (321, b"Path of Exile"),
                           (321, b"Path of Exile 2 - Browser")]:
            screen = fake_screen()
            screen.prop.side_effect = [pid, title]
            with patch.object(capture, "_Screen", return_value=screen):
                with self.assertRaisesRegex(ValueError, capture._FOCUS):
                    capture._run(321, [":0"])
            screen.xt.XTestFakeKeyEvent.assert_not_called()
            screen.x.XConvertSelection.assert_not_called()

    def test_focus_loss_before_and_during_selection(self):
        for sequence in ([9], [8, None], [8, 8, 9]):
            screen = fake_screen()
            screen.game_window = Mock(side_effect=sequence)
            with self.assertRaisesRegex(ValueError, capture._FOCUS):
                capture._capture(screen, 8)
            screen.prop.assert_not_called()
            if len(sequence) < 3:
                screen.x.XConvertSelection.assert_not_called()

    def test_focus_switch_while_opening_sender_does_not_send_keys(self):
        screen = fake_screen()
        screen.game_window = Mock(return_value=8)

        def open_sender(display):
            screen.game_window.return_value = 9
            return 202

        screen.x.XOpenDisplay.side_effect = open_sender
        with self.assertRaisesRegex(ValueError, capture._FOCUS):
            capture._capture(screen, 8)
        screen.xt.XTestFakeKeyEvent.assert_not_called()
        screen.x.XCloseDisplay.assert_called_once_with(202)

    def test_rejects_target_change_before_or_during_selection_read(self):
        for phase in ("before", "during"):
            for changed in ("focus", "owner"):
                with self.subTest(phase=phase, changed=changed):
                    self.check_selection_change(phase, changed)

    def check_selection_change(self, phase, changed):
        screen = fake_screen()
        screen.game_window = Mock(return_value=8)

        def switch(*args):
            if changed == "focus":
                screen.game_window.return_value = 9
            else:
                screen.x.XGetSelectionOwner.return_value = 99
            return 777 if phase == "before" else SAMPLE.encode()

        target = screen.x.XCreateSimpleWindow if phase == "before" else screen.prop
        target.side_effect = switch
        with self.assertRaisesRegex(ValueError, capture._FOCUS if changed == "focus" else capture._COPY):
            capture._capture(screen, 8)
        if phase == "before":
            screen.x.XConvertSelection.assert_not_called()
        self.assertEqual(screen.prop.call_count, int(phase == "during"))
        screen.x.XCloseDisplay.assert_called_once_with(202)

    def test_stale_synthetic_or_changed_owner_cannot_read_item(self):
        for event in ([77, 0, 1, 101, 2, 0, 42, 20], [77, 0, 0, 101, 2, 0, 41, 20],
                      [77, 0, 0, 101, 2, 0, 0, 20], [77, 0, 0, 101, 2, 0, 42, 21],
                      ValueError(capture._COPY)):
            screen = fake_screen()
            screen.event.side_effect = [event, ValueError(capture._COPY)]
            with self.assertRaisesRegex(ValueError, capture._COPY):
                capture._capture(screen, 8)
            screen.x.XConvertSelection.assert_not_called()
        screen = fake_screen()
        screen.x.XGetSelectionOwner.side_effect = [42, 99]
        with self.assertRaisesRegex(ValueError, capture._COPY):
            capture._capture(screen, 8)
        self.assertNotIn(call(777, 13, 16000, 12), screen.prop.call_args_list)

    def test_wine_releases_old_selection_before_copy(self):
        screen = fake_screen()
        screen.event.side_effect = [[77, 0, 0, 101, 2, 0, 0, 20], *screen.event.side_effect]
        self.assertEqual(capture._capture(screen, 8), SAMPLE)
        screen.x.XConvertSelection.assert_called_once()

    def test_held_modifiers_and_copy_key_are_left_alone(self):
        for code in [37, 54, 105, 50, 62, 64, 108, 133, 134, 92]:
            screen = fake_screen()
            screen.x.XQueryKeymap.side_effect = lambda d, buf: buf.__setitem__(code // 8, 1 << (code % 8)) or 1
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, "키"):
                capture._capture(screen, 8)
            screen.xt.XTestFakeKeyEvent.assert_not_called()
            screen.x.XConvertSelection.assert_not_called()

    def test_failed_control_does_not_type_c_and_failed_c_releases_control(self):
        ctrl, key, release = call(202, 37, 1, 0), call(202, 54, 1, 25), call(202, 37, 0, 0)
        key_up = call(202, 54, 0, 100)
        for replies, expected in [([0, 1, 1, 1], [ctrl]), ([1, 0, 1, 1], [ctrl, key, release]),
                                  ([1, 1, 0, 0, 1], [ctrl, key, key_up, key_up, release]),
                                  ([1, 1, 1, 0, 0], [ctrl, key, key_up, release, release])]:
            screen = fake_screen()
            screen.xt.XTestFakeKeyEvent.side_effect = replies
            with self.assertRaisesRegex(ValueError, capture._X11):
                capture._capture(screen, 8)
            self.assertEqual(screen.xt.XTestFakeKeyEvent.call_args_list, expected)
            screen.x.XConvertSelection.assert_not_called()

    def test_rejected_keyup_retries_only_the_release(self):
        screen = fake_screen()
        screen.xt.XTestFakeKeyEvent.side_effect = [1, 1, 0, 1, 0, 1]
        self.assertEqual(capture._capture(screen, 8), SAMPLE)
        self.assertEqual(screen.xt.XTestFakeKeyEvent.call_args_list, [
            call(202, 37, 1, 0), call(202, 54, 1, 25),
            call(202, 54, 0, 100), call(202, 54, 0, 100),
            call(202, 37, 0, 0), call(202, 37, 0, 0)])

    def test_layout_with_only_copy_keys_and_colliding_keycodes(self):
        screen = fake_screen()
        screen.x.XKeysymToKeycode.side_effect = lambda d, sym: {0xffe3: 37, 0x63: 54}.get(sym, 0)
        self.assertEqual(capture._capture(screen, 8), SAMPLE)
        for code in (0, 37):
            screen = fake_screen()
            screen.x.XKeysymToKeycode.side_effect = lambda d, sym: 37 if sym == 0xffe3 else code
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, capture._X11):
                capture._capture(screen, 8)
            screen.xt.XTestFakeKeyEvent.assert_not_called()

    def test_missing_x_libraries(self):
        with patch("ctypes.CDLL", side_effect=OSError("missing")):
            with self.assertRaises(OSError):
                capture._run(321, [":0"])


if __name__ == "__main__":
    unittest.main()
