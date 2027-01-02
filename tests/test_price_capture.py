"""One-shot capture tests. Do not connect to a running display or read a real clipboard."""
import ctypes
import os
import subprocess
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call, patch
from unicodedata import normalize

from price_check import capture


SAMPLE = "아이템 종류: 중첩 가능 화폐\n아이템 희귀도: 화폐\n신성한 오브\n--------\n중첩 개수: 2/10"


def fake_screen():
    screen = object.__new__(capture._Screen)
    screen.d, screen.pid, screen.root, screen.clip, screen.event_type = 101, 321, 2, 20, 77
    screen.c = ctypes
    screen.relay = 0
    screen.x = Mock()
    screen.display = b":0"
    screen.x.XOpenDisplay.return_value = 202
    screen.xt = Mock()
    screen.xt.XTestFakeKeyEvent.return_value = 1
    codes = {0xffe3: 37, 0x63: 54, 0xffe4: 105, 0xffe1: 50, 0xffe2: 62,
             0xffe9: 64, 0xffea: 108, 0xffeb: 133, 0xffec: 134, 0xfe03: 92}
    screen.x.XKeysymToKeycode.side_effect = lambda d, sym: codes.get(sym, 0)
    screen.x.XQueryKeymap.return_value = 1
    screen.x.XCheckTypedEvent.return_value = 0
    screen.x.XInternAtom.side_effect = lambda d, name, create: {
        b"_NET_WM_PID": 10, b"_NET_WM_NAME": 11, b"UTF8_STRING": 12, b"POE_PRICE_CHECK": 13, b"_NET_WM_CM_S0": 14,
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


def timeline(publishes, *, relay=43, focus_lost=None, answer=13, lag=0, text=SAMPLE):
    """Run the real capture on virtual milliseconds, counted from the Ctrl key press.

    C goes down at 25 ms and XSync on the sending connection returns when the last
    key is released at 125 ms. publishes: (ms, owner). The reply takes 15 ms.
    """
    screen = fake_screen()
    del screen.event
    screen.relay = relay
    now = [0.0]
    events = [(ms, [77, 0, 0, 101, 2, 0, owner, 20, ms]) for ms, owner in publishes]
    log = SimpleNamespace(reason=None, error=None, item=None, reads=0, now=now)

    def check(d, kind, buf):
        for event in events:
            if event[0] <= now[0] and event[1][0] == kind:
                events.remove(event)
                buf[:len(event[1])] = event[1]
                return 1
        return 0

    def select(fds, w, x, wait):
        end = now[0] + wait * 1000
        arrival = min((ms for ms, _ in events if ms > now[0]), default=end + 1)
        if arrival > end + 1e-6:
            now[0] = end
            return [], [], []
        now[0] = arrival + lag
        return fds, [], []

    def prop(window, key, *args):
        if key == 13:
            log.reads += 1
            return text.encode()
        return {10: 321, 11: b"Path of Exile 2"}[key]

    screen.prop.side_effect = prop
    screen.x.XCheckTypedEvent.side_effect = check
    screen.x.XGetSelectionOwner.side_effect = lambda d, key: relay if key == 14 else next(
        (owner for ms, owner in reversed(publishes) if ms <= now[0]), 42)
    if answer is not None:
        screen.x.XConvertSelection.side_effect = lambda *args: events.append(
            (now[0] + 15, [31, 0, 1, 101, 777, 20, 12, answer]))
    screen.x.XSync.side_effect = lambda d, discard: d == 202 and now.__setitem__(0, max(now[0], 125))
    screen.x.XGetInputFocus.side_effect = lambda d, win, mode: setattr(
        win._obj, "value", 9 if focus_lost is not None and now[0] >= focus_lost else 8)
    with patch("select.select", select), patch("time.monotonic", lambda: now[0] / 1000):
        try:
            log.item = capture._capture(screen, 8)
        except ValueError as error:
            log.error, log.reason = str(error), getattr(error, "reason", None)
    log.presses = screen.xt.XTestFakeKeyEvent.call_args_list.count(call(202, 54, 1, 25))
    log.closed = screen.x.XCloseDisplay.call_args_list == [call(202)]
    return log


class CaptureTests(unittest.TestCase):
    def test_replacement_while_keys_are_released_never_returns_the_earlier_item(self):
        # The reply is complete by 91 ms at the latest. The keys are released at 125 ms.
        for relay, publishes, reason in (
                (43, [(5, 42), (93, 43)], "relay"),
                (43, [(5, 42), (93, 42)], "same-owner"),
                (0, [(36, 42), (93, 42)], "same-owner"),
                (0, [(36, 42), (93, 99)], "other-owner"),
                (0, [(36, 42), (93, 0)], "cleared"),
                (43, [(36, 42), (58, 43), (110, 42)], "other-owner"),
                (43, [(36, 42), (58, 43), (125, 43)], "same-owner"),
                # Replaced and put back: the latest owner alone would look unchanged.
                (0, [(36, 42), (93, 99), (100, 42)], "other-owner")):
            with self.subTest(relay=relay, publishes=publishes):
                log = timeline(publishes, relay=relay)
                self.assertIsNone(log.item)
                self.assertEqual((log.error, log.reason), (capture._COPY, "after-release:" + reason))
                self.assertEqual((log.presses, log.reads, log.closed), (1, 1, True))
        log = timeline([(36, 42)], relay=0, focus_lost=100)
        self.assertEqual((log.item, log.error, log.reads), (None, capture._FOCUS, 1))

    def test_same_item_is_copied_again_and_again(self):
        for relay, publishes in ((0, [(36, 42)]), (43, [(36, 42)]), (43, [(36, 42), (58, 43)])):
            for _ in range(3):
                log = timeline(publishes, relay=relay)
                self.assertEqual((log.item, log.error), (SAMPLE, None))
                self.assertEqual((log.presses, log.reads, log.now[0]), (1, 1, 125))

    def test_relay_limit_is_unchanged_and_each_side_has_its_own_reason(self):
        for delay, lag, reason in ((39, 0, None), (40, 0, None), (41, 0, "during-read:relay"),
                                   (42, 10, "relay-late")):
            with self.subTest(delay=delay, lag=lag):
                log = timeline([(36, 42), (36 + delay, 43)], lag=lag)
                self.assertEqual(log.reason, reason)
                self.assertEqual((log.item, log.reads), (None, 0) if reason else (SAMPLE, 1))

    def test_failures_differ_in_the_local_reason_but_not_in_the_notice(self):
        for publishes, options, reason, pressed in (
                ([(0, 42)], {}, "before-copy:other-owner", 0),
                ([(0, 43)], {}, "before-copy:relay", 0),
                ([], {}, "no-new-copy", 1), ([(30, 0)], {}, "no-new-copy", 1),
                ([(1460, 42)], {}, "no-new-copy", 1),
                ([(36, 42), (45, 42)], {}, "relay-mismatch", 1),
                ([(36, 42), (58, 43), (70, 43)], {}, "during-read:same-owner", 1),
                ([(36, 42)], {"answer": None}, "read-timeout", 1),
                ([(36, 42)], {"answer": 0}, "read-refused", 1),
                ([(36, 42)], {"answer": 15}, "read-mismatch", 1)):
            with self.subTest(publishes=publishes, reason=reason):
                log = timeline(publishes, **options)
                self.assertEqual((log.error, log.reason), (capture._COPY, reason))
                self.assertEqual((log.presses, log.reads, log.item), (pressed, 0, None))
                self.assertIn(reason, capture._REASONS)

    def test_reason_reaches_the_parent_as_a_fixed_word_only(self):
        with open(capture.__file__, encoding="utf-8") as file:
            source, main = file.read().split('if __name__ == "__main__":')
        helper = {"__name__": "__main__", "__file__": capture.__file__}
        exec(source, helper)
        self.assertEqual(len(set(capture._REASONS)), len(capture._REASONS))
        for reason in capture._REASONS:
            helper["_run"] = Mock(side_effect=helper["CopyFailed"](reason))
            with patch.object(sys, "argv", ["capture.py", "321", ":0"]), self.assertRaises(SystemExit) as stop:
                exec("if True:" + main, helper)
            done = subprocess.CompletedProcess([], stop.exception.code, b"private")
            with patch("price_check.capture.subprocess.run", return_value=done), \
                    self.assertRaises(capture.CopyFailed) as failed:
                capture.capture_item(321)
            self.assertEqual((failed.exception.reason, str(failed.exception)), (reason, capture._COPY))
        for code in (19, 25, 39, 40 + len(capture._REASONS), 255, -9):
            done = subprocess.CompletedProcess([], code, b"private")
            with patch("price_check.capture.subprocess.run", return_value=done), \
                    self.assertRaisesRegex(ValueError, capture._X11) as failed:
                capture.capture_item(321)
            self.assertNotIsInstance(failed.exception, capture.CopyFailed)

    def test_cannot_equip_notice_never_becomes_a_trade_name(self):
        from price_check.items import parse
        rows = ["아이템 종류: 반지", "아이템 희귀도: 고유", "벤토의 도박", "황금 반지", "--------", "타락"]
        for notice in ("아이템 착용 불가. 아이템 효과 미적용", "You cannot use this item. Its stats will be ignored."):
            for pos in (0,1,2,3,4,5):
                for extra in (["--------"], []) if pos < 3 else ([],):
                    raw = "\ufeff" + "\r\n".join(rows[:pos] + [notice] + extra + rows[pos:])
                    item = parse(capture._item(raw.encode()))
                    self.assertEqual(item, parse(raw))
                    self.assertEqual((item["base"], item["name"], item["corrupted"]), ("Gold Ring","Ventor's Gamble",True))
        with self.assertRaises(ValueError):
            capture._item(("알 수 없는 문장\n" + SAMPLE).encode())

    def test_advanced_copy_sends_one_chord_and_releases_modifiers_on_failure(self):
        ctrl, alt, key = call(202,37,1,0), call(202,64,1,0), call(202,54,1,25)
        alt_up, ctrl_up = call(202,64,0,0), call(202,37,0,0)
        screen = fake_screen()
        self.assertEqual(capture._capture(screen, 8, True), SAMPLE)
        self.assertEqual(screen.xt.XTestFakeKeyEvent.call_args_list,
                         [ctrl,alt,key,call(202,54,0,100),alt_up,ctrl_up])
        for replies, expected in (([1,0,1],[ctrl,alt,ctrl_up]),
                                  ([1,1,0,1,1],[ctrl,alt,key,alt_up,ctrl_up]),
                                  ([1,1,1,1,0,0,1],[ctrl,alt,key,call(202,54,0,100),alt_up,alt_up,ctrl_up])):
            screen = fake_screen()
            screen.xt.XTestFakeKeyEvent.side_effect = replies
            with self.assertRaisesRegex(ValueError, capture._X11):
                capture._capture(screen, 8, True)
            self.assertEqual(screen.xt.XTestFakeKeyEvent.call_args_list,expected)
            screen.x.XConvertSelection.assert_not_called()

    def test_korean_clipboard_and_parser_agree_on_normalization_and_spaces(self):
        from price_check.items import parse
        text = SAMPLE.replace("--------", "--------   ").replace("희귀도:", "희귀도\t:")
        raw = normalize("NFD", text).encode()
        self.assertEqual(parse(capture._item(raw))["stack"], 2)
        self.assertEqual(capture._item(SAMPLE.encode()), SAMPLE)
        for space in ("\u00a0", "\u202f", "\t", "  "):
            with self.subTest(space=space):
                text = SAMPLE.replace(" ", space).replace("--------", "--------" + space)
                self.assertEqual(capture._item(text.encode()), text)
                self.assertEqual(parse(capture._item(text.encode()))["stack"], 2)

    def test_official_only_items_after_clipboard_normalization(self):
        from price_check.items import parse
        for header in ("아이템 희귀도: 화폐\n가속의 에센스", "등급: 화폐\n갑각 기폭제",
                       "Rarity: Currency\nBreach Splinter", "Rarity: Currency\nEssence of Haste"):
            raw = normalize("NFD", header + "\n--------\nStack Size: 2/10").replace("\n", "\r\n").encode()
            item = parse(capture._item(raw))
            self.assertEqual((item["stack"], item["officialOnly"]), (2, True))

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

    @patch("price_check.capture.subprocess.run")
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
        self.assertEqual(capture.capture_item(321, ":1", advanced=True), SAMPLE)
        self.assertEqual(run.call_args.args[0][-3:], ["321", "--advanced", ":1"])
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

    def test_missing_notification_does_not_read_the_existing_clipboard(self):
        screen = fake_screen()
        del screen.event  # Exercise the real timeout path with no X server.
        screen.x.XConnectionNumber.return_value = 42
        with patch("time.monotonic", return_value=0.0), \
                patch("select.select", return_value=([], [], [])) as waiting, \
                patch.object(capture, "_Screen", return_value=screen):
            with self.assertRaisesRegex(ValueError, capture._COPY):
                capture._run(321, [":0"])
        waiting.assert_called_once()
        self.assertEqual(waiting.call_args.args[3], 1.45)
        screen.x.XGetSelectionOwner.assert_not_called()
        screen.x.XConvertSelection.assert_not_called()
        self.assertEqual(screen.x.XCloseDisplay.call_count, 2)

    def test_unavailable_local_display_does_not_prevent_a_single_copy_on_the_next(self):
        missing, linked = fake_screen(), fake_screen()
        missing.d = None
        with patch.object(capture, "_Screen", side_effect=[missing, linked]) as open_screen:
            self.assertEqual(capture._run(321, ["remote:0", ":0", ":1"]), SAMPLE)
        self.assertEqual(open_screen.call_args_list, [call(321, ":0"), call(321, ":1")])
        missing.xt.XTestFakeKeyEvent.assert_not_called()
        linked.x.XConvertSelection.assert_called_once()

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

    def test_decomposed_korean_title_matches_exact_game_name_only(self):
        for suffix in ("", " - 브라우저"):
            screen = fake_screen()
            title = normalize("NFD", "카카오게임즈 - 패스 오브 엑자일 2" + suffix)
            screen.prop.side_effect = [321, title.encode()]
            self.assertEqual(screen.game_window(), None if suffix else 8)

    def test_wine_child_may_have_the_game_pid_but_no_title(self):
        for child_pid, title, parent_pid, allowed in (
            (321, None, 321, True), (321, b"", 321, True), (None, None, 321, True),
            (321, b"\0", 321, True), (None, b"  \t\0", 321, True),
            (322, None, 321, False), (321, None, 322, False), (321, b"Browser", 321, False),
            (None, b"Browser", 321, False), (None, b"Path of Exile 2", 321, True),
        ):
            with self.subTest(child_pid=child_pid, title=title, parent_pid=parent_pid):
                screen = fake_screen()

                def tree(d, window, root, parent, children, count):
                    parent._obj.value = 9 if window == 8 else screen.root
                    return 1

                screen.x.XQueryTree.side_effect = tree
                props = {(8, 10): child_pid, (8, 11): title, (9, 10): parent_pid,
                         (9, 11): b"Path of Exile 2", (777, 13): SAMPLE.encode()}
                screen.prop.side_effect = lambda window, key, *args: props.get((window, key))
                with patch.object(capture, "_Screen", return_value=screen):
                    if allowed:
                        self.assertEqual(screen.game_window(), 8)
                        self.assertEqual(capture._run(321, [":0"]), SAMPLE)
                        screen.x.XConvertSelection.assert_called_once()
                    else:
                        with self.assertRaisesRegex(ValueError, capture._FOCUS):
                            capture._run(321, [":0"])
                        screen.xt.XTestFakeKeyEvent.assert_not_called()

    def test_blank_net_name_still_checks_legacy_window_title(self):
        for legacy, expected in [(b"Path of Exile 2", 8), (b"Browser", None)]:
            screen = fake_screen()
            screen.prop.side_effect = [321, b"\0", legacy]
            self.assertEqual(screen.game_window(), expected)

    def test_unreadable_child_properties_cannot_inherit_game_identity(self):
        for key, actual, fmt, count, remaining in (
            (11, 12, 8, 512, 8), (39, 31, 8, 512, 8),  # Truncated modern / legacy title.
            (10, 6, 32, 1, 4), (10, 6, 8, 4, 0), (10, 31, 8, 0, 4),  # Invalid PID.
        ):
            with self.subTest(key=key, actual=actual, fmt=fmt, remaining=remaining):
                screen = fake_screen()
                data = ctypes.create_string_buffer(b"Browser", 513)

                def read(d, window, atom, offset, size, delete, kind, type_out, format_out, n, left, ptr):
                    if atom == key:
                        type_out._obj.value, format_out._obj.value = actual, fmt
                        n._obj.value, left._obj.value = count, remaining
                        ptr._obj.value = ctypes.addressof(data)
                    return 0

                def prop(window, atom, *args):
                    if window == 8:
                        return type(screen).prop(screen, window, atom, *args)
                    return {10: 321, 11: b"Path of Exile 2", 13: SAMPLE.encode()}.get(atom)

                screen.x.XGetWindowProperty.side_effect = read
                screen.x.XQueryTree.side_effect = lambda d, w, root, parent, *_: setattr(parent._obj, "value", 9) or 1
                screen.prop.side_effect = prop
                with patch.object(capture, "_Screen", return_value=screen):
                    with self.assertRaisesRegex(ValueError, capture._FOCUS):
                        capture._run(321, [":0"])
                screen.x.XFree.assert_called_once()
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

    def test_focus_modifier_or_clipboard_change_before_keydown_prevents_copy(self):
        for changed, error in (("focus", capture._FOCUS), ("modifier", capture._HELD),
                               ("clipboard", capture._COPY)):
            with self.subTest(changed=changed):
                screen = fake_screen()

                def on_sync(display, discard):
                    if not discard:
                        return
                    if changed == "focus":
                        screen.x.XGetInputFocus.side_effect = lambda d, win, mode: setattr(win._obj, "value", 9)
                    elif changed == "modifier":
                        screen.x.XQueryKeymap.side_effect = lambda d, buf: buf.__setitem__(50 // 8, 1 << (50 % 8)) or 1
                    else:
                        screen.x.XCheckTypedEvent.return_value = 1

                screen.x.XSync.side_effect = on_sync
                with self.assertRaisesRegex(ValueError, error):
                    capture._capture(screen, 8)
                screen.xt.XTestFakeKeyEvent.assert_not_called()
                screen.x.XConvertSelection.assert_not_called()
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

    def test_another_owner_winning_before_confirmation_does_not_supply_an_item(self):
        screen = fake_screen()
        # Both publishes arrived before XGetSelectionOwner was called.
        screen.event.side_effect = [[77, 0, 0, 101, 2, 0, 41, 20], *screen.event.side_effect]
        with self.assertRaisesRegex(ValueError, capture._COPY):
            capture._capture(screen, 8)
        screen.x.XConvertSelection.assert_not_called()
        screen.x.XCloseDisplay.assert_called_once_with(202)

    def test_gamescope_only_accepts_immediate_compositor_handoff(self):
        for delta, owner, synthetic, accepted in ((1, 42, 0, True), (0, 42, 0, True),
                (41, 42, 0, False), (1, 41, 0, False), (1, 99, 0, False), (1, 42, 1, False)):
            with self.subTest(delta=delta, owner=owner, synthetic=synthetic):
                screen = fake_screen()
                screen.relay = 42
                screen.event.side_effect = [
                    [77, 0, 0, 101, 2, 0, 41, 20, 0xffffffff],
                    [77, 0, synthetic, 101, 2, 0, owner, 20, (0xffffffff + delta) % 2**32],
                    [31, 0, 1, 101, 777, 20, 12, 13]]
                if accepted:
                    self.assertEqual(capture._capture(screen, 8), SAMPLE)
                else:
                    with self.assertRaisesRegex(ValueError, capture._COPY):
                        capture._capture(screen, 8)
                    screen.x.XConvertSelection.assert_not_called()

    def test_gamescope_without_relay_keeps_original_owner(self):
        screen = fake_screen()
        screen.relay = 43
        first, last = screen.event.side_effect
        screen.event.side_effect = [first, None, last]
        self.assertEqual(capture._capture(screen, 8), SAMPLE)

    def test_same_window_replacing_clipboard_during_conversion_discards_item(self):
        for phase in ("before", "during", "after"):
            with self.subTest(phase=phase):
                screen = fake_screen()

                def replacement(*args):
                    # The clipboard manager publishes again under the same owner ID.
                    screen.x.XCheckTypedEvent.return_value = 1
                    return 777 if phase == "before" else SAMPLE.encode()

                if phase == "before":
                    screen.x.XCreateSimpleWindow.side_effect = replacement
                elif phase == "during":
                    screen.x.XConvertSelection.side_effect = replacement
                else:
                    screen.game_window = Mock(return_value=8)
                    screen.prop.side_effect = replacement
                with self.assertRaisesRegex(ValueError, capture._COPY):
                    capture._capture(screen, 8)
                if phase == "before":
                    screen.x.XConvertSelection.assert_not_called()
                if phase != "after":
                    self.assertNotIn(call(777, 13, 16000, 12), screen.prop.call_args_list)
                screen.x.XCloseDisplay.assert_called_once_with(202)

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

    def test_right_control_only_layout_uses_one_chord_and_respects_held_keys(self):
        for held in (False, True):
            screen = fake_screen()
            screen.x.XKeysymToKeycode.side_effect = lambda d, sym: {0xffe4: 105, 0x63: 54}.get(sym, 0)
            if held:
                screen.x.XQueryKeymap.side_effect = lambda d, buf: buf.__setitem__(105 // 8, 1 << (105 % 8)) or 1
                with self.assertRaisesRegex(ValueError, capture._HELD):
                    capture._capture(screen, 8)
                screen.xt.XTestFakeKeyEvent.assert_not_called()
            else:
                self.assertEqual(capture._capture(screen, 8), SAMPLE)
                self.assertEqual(screen.xt.XTestFakeKeyEvent.call_args_list, [
                    call(202, 105, 1, 0), call(202, 54, 1, 25),
                    call(202, 54, 0, 100), call(202, 105, 0, 0)])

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
