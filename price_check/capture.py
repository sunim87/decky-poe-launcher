"""One-shot XWayland item capture. See README for source attribution.

Xlib's default error handlers can terminate the caller when a game window or
display disappears. Only a short-lived helper loads Xlib, never Decky's host.
"""
from __future__ import annotations

import os
import re
import subprocess
import sys
from unicodedata import normalize


_FOCUS = "POE2 게임 화면을 선택하고 다시 눌러 주세요."
_COPY = "새 아이템을 복사하지 못했습니다. 장비 설명이 보일 때 다시 눌러 주세요."
_ITEM = "복사된 내용이 POE2 아이템 형식이 아니거나 너무 깁니다."
_X11 = "게임 화면에 연결하지 못했습니다. XWayland와 XTest, XFixes를 확인해 주세요."
_HELD = "Ctrl, Shift, Alt, Windows 키와 C 키를 놓고 다시 눌러 주세요."
_ERRORS = (_FOCUS, _COPY, _ITEM, _X11, _HELD)
_LOCAL = re.compile(r":[0-9]{1,4}(?:\.0)?")
_TITLE = re.compile(
    r"(?:(?:카카오게임즈|kakaogames)\s*[-:|]\s*)?"
    r"(?:path of exile|패스 오브 엑자일)\s*2"
    r"(?:\s*[-:|]\s*(?:카카오게임즈|kakaogames))?", re.I)
_HEADER = re.compile(
    r"(?:(?:Item Class|아이템 (?:종류|클래스|분류))[ \t]*[:：][^\n]+\n)?"
    r"[ \t]*(?:Rarity|(?:아이템 )?(?:등급|희귀도))[ \t]*[:：][^\n]+\n"
    r"[^\n]+(?:\n[^\n]+)?\n-{5,}[ \t]*(?:\n|$)", re.I)
_MAX_BYTES = 16_000
_INVALID_PROPERTY = object()
# Fixed words for the local log. They never describe the item, a window or an account.
_CHANGES = tuple(f"{stage}:{kind}" for stage in (
    "before-copy", "owner-check", "before-read", "during-read", "after-read", "after-release")
    for kind in ("same-owner", "relay", "cleared", "other-owner"))
_REASONS = ("no-new-copy", "bad-notice", "relay-mismatch", "relay-late", "relay-gone",
            "read-timeout", "read-refused", "read-mismatch", *_CHANGES)
_REASON_EXIT = 40  # Apart from the message codes, which start at 20.


class CopyFailed(ValueError):
    """Same notice for every reason. Only the local log tells them apart."""
    def __init__(self, reason):
        super().__init__(_COPY)
        self.reason = reason


def clean_notices(text):
    if "아이템 착용 불가" not in text and "You cannot use this item" not in text:
        return text
    lines = []
    after_notice = False
    for line in text.split("\n"):
        if " ".join(line.split()).rstrip(".") in ("아이템 착용 불가. 아이템 효과 미적용",
                "You cannot use this item. Its stats will be ignored"):
            after_notice = True
            continue
        # The notice can be a section between the rarity line and the two names.
        if after_notice and re.fullmatch(r"-{5,}", line.strip()) and (
                not lines or re.match(r"(?:아이템 |등급|희귀도|Item Class|Rarity|-{5,})", lines[-1].strip())):
            after_notice = False
            continue
        lines.append(line)
        after_notice = False
    return "\n".join(lines)


def _item(raw):
    if not raw or len(raw) > _MAX_BYTES or b"\0" in raw:
        raise ValueError(_ITEM)
    try:
        text = normalize("NFC", raw.decode("utf-8-sig").replace("\r\n", "\n").strip())
    except UnicodeError:
        raise ValueError(_ITEM) from None
    if re.search(r"[\x00-\x08\x0b-\x1f\x7f]", text):
        raise ValueError(_ITEM)
    text = clean_notices(text)
    # Match the parser's whitespace handling for the optional class, rarity,
    # one or two names and separator. Keep the original text for parsing.
    header = "\n".join(" ".join(line.split()) for line in text.split("\n", 5)[:5])
    if not _HEADER.match(header):
        raise ValueError(_ITEM)
    return text


def capture_item(pid: int, display: str | None = None, *, advanced=False) -> str:
    """Called once per user action, after the launcher has identified POE2."""
    if type(pid) is not int or not 1 < pid <= 4194304:
        raise ValueError(_FOCUS)
    if display is not None and (not isinstance(display, str) or not _LOCAL.fullmatch(display)):
        raise ValueError(_X11)
    names = [display] if display else [os.getenv("DISPLAY", ""), ":0", ":1"]
    names = list(dict.fromkeys(n for n in names if _LOCAL.fullmatch(n)))
    try:
        result = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", "-S", os.path.abspath(__file__), str(pid),
             *(["--advanced"] if advanced else []), *names],
            env={k: os.environ[k] for k in ("HOME", "XAUTHORITY", "XDG_RUNTIME_DIR") if k in os.environ},
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=2.5, check=False)
    except (OSError, subprocess.SubprocessError):
        raise ValueError(_X11) from None
    if result.returncode:
        index = result.returncode - _REASON_EXIT
        if 0 <= index < len(_REASONS):
            raise CopyFailed(_REASONS[index])
        index = result.returncode - 20
        raise ValueError(_ERRORS[index] if 0 <= index < len(_ERRORS) else _X11)
    return _item(result.stdout)


def _capture(screen, window, advanced=False):
    screen.watch_clipboard()
    # Delayed XTest releases must not block clipboard reads on the other connection.
    sender = screen.x.XOpenDisplay(screen.display)
    if not sender:
        raise ValueError(_X11)
    try:
        screen.copy(sender, window, advanced)
        owner = screen.new_owner()
        raw = screen.read_once(window, owner)
    finally:
        screen.x.XSync(sender, 0)
        screen.x.XCloseDisplay(sender)
    # The sync above waits for the key releases. The item may have been replaced meanwhile.
    screen.check_target(window, owner, "after-release")
    return _item(raw)


def _run(pid, displays, advanced=False):
    connected = False
    for name in displays:
        if not _LOCAL.fullmatch(name):
            continue
        screen = _Screen(pid, name)
        if not screen.d:
            continue
        connected = True
        try:
            window = screen.game_window()
            if window:
                return _capture(screen, window, advanced)
        finally:
            screen.x.XCloseDisplay(screen.d)
    raise ValueError(_FOCUS if connected else _X11)


class _Screen:
    def __init__(self, pid, name):
        import ctypes as c
        self.c, self.pid = c, pid
        self.x = x = c.CDLL("libX11.so.6")
        self.xt = xt = c.CDLL("libXtst.so.6")
        self.fix = fix = c.CDLL("libXfixes.so.3")
        p, u, i, l = c.c_void_p, c.c_ulong, c.c_int, c.c_long
        for lib, fn, ret, args in [
            (x, "XOpenDisplay", p, [c.c_char_p]), (x, "XCloseDisplay", i, [p]),
            (x, "XConnectionNumber", i, [p]), (x, "XSync", i, [p, i]),
            (x, "XDefaultRootWindow", u, [p]), (x, "XInternAtom", u, [p, c.c_char_p, i]),
            (x, "XGetInputFocus", i, [p, p, p]), (x, "XFree", i, [p]),
            (x, "XQueryTree", i, [p, u, p, p, p, p]),
            (x, "XGetWindowProperty", i, [p, u, u, l, l, i, u, p, p, p, p, p]),
            (x, "XKeysymToKeycode", c.c_ubyte, [p, u]), (x, "XQueryKeymap", i, [p, p]),
            (x, "XCheckTypedEvent", i, [p, i, p]), (x, "XFlush", i, [p]),
            (x, "XGetSelectionOwner", u, [p, u]),
            (x, "XCreateSimpleWindow", u, [p, u, i, i, c.c_uint, c.c_uint, c.c_uint, u, u]),
            (x, "XConvertSelection", i, [p, u, u, u, u, u]),
            (xt, "XTestFakeKeyEvent", i, [p, c.c_uint, i, u]),
            (fix, "XFixesQueryExtension", i, [p, p, p]),
            (fix, "XFixesSelectSelectionInput", None, [p, u, u, u]),
        ]:
            f = getattr(lib, fn)
            f.restype, f.argtypes = ret, args
        self.display = name.encode("ascii")
        self.d = x.XOpenDisplay(self.display)
        if self.d:
            self.root = x.XDefaultRootWindow(self.d)
            self.clip = self.atom(b"CLIPBOARD")

    def atom(self, name):
        return self.x.XInternAtom(self.d, name, 0)

    def prop(self, window, key, size, kind=0):
        c = self.c
        actual, fmt, n, left, ptr = c.c_ulong(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
        status = self.x.XGetWindowProperty(
            self.d, window, key, 0, size // 4, 0, kind,
            *map(c.byref, (actual, fmt, n, left, ptr)))
        try:
            # Only an absent property may be inherited from a parent window.
            if not status and not actual.value:
                return None
            if status or left.value or not ptr.value or (kind and actual.value != kind):
                return _INVALID_PROPERTY
            if fmt.value == 32 and n.value == 1 and kind == 6:  # XA_CARDINAL
                return c.c_ulong.from_address(ptr.value).value
            if fmt.value == 8 and n.value <= size and kind != 6:
                return c.string_at(ptr, n.value)
            return _INVALID_PROPERTY
        finally:
            if ptr.value:
                self.x.XFree(ptr)

    def focused_window(self):
        c = self.c
        focus, mode = c.c_ulong(), c.c_int()
        self.x.XGetInputFocus(self.d, c.byref(focus), c.byref(mode))
        return focus.value

    def game_window(self):
        c = self.c
        win = focus = self.focused_window()
        # Wine can focus an untitled child that already has the game's PID.
        # A single window in its ancestry must still supply both PID and title.
        for _ in range(5):
            if win <= 1 or win == self.root:
                return None
            pid = self.prop(win, self.atom(b"_NET_WM_PID"), 4, 6)
            if pid is not None and pid != self.pid:
                return None
            # Do not forward Ctrl+C to a named, unrelated child just because
            # it lacks _NET_WM_PID and one of its ancestors is the game.
            for key in (self.atom(b"_NET_WM_NAME"), 39):  # WM_NAME fallback
                raw = self.prop(win, key, 512)
                if raw is _INVALID_PROPERTY:
                    return None
                title = (raw or b"").strip(b" \t\0")
                if title:
                    break
            if title:
                name = normalize("NFC", title.decode("utf-8", "replace"))
                if not _TITLE.fullmatch(name):
                    return None
                if pid == self.pid:
                    return focus
            root, parent, children, count = c.c_ulong(), c.c_ulong(), c.c_void_p(), c.c_uint()
            if not self.x.XQueryTree(self.d, win, *map(c.byref, (root, parent, children, count))):
                return None
            if children.value:
                self.x.XFree(children)
            win = parent.value
        return None

    def watch_clipboard(self):
        c = self.c
        self.relay = 0
        if isinstance(self.prop(self.root, self.atom(b"GAMESCOPE_XWAYLAND_SERVER_ID"), 4, 6), int):
            self.relay = self.x.XGetSelectionOwner(self.d, self.atom(b"_NET_WM_CM_S0"))
        base, error = c.c_int(), c.c_int()
        if not self.fix.XFixesQueryExtension(self.d, c.byref(base), c.byref(error)):
            raise ValueError(_X11)
        self.event_type = base.value
        self.fix.XFixesSelectSelectionInput(self.d, self.root, self.clip, 1)

    def _changed(self, stage, current, owner):
        kind = ("cleared" if not current else "same-owner" if current == owner else
                "relay" if current == self.relay else "other-owner")
        return CopyFailed(f"{stage}:{kind}")

    def check_clipboard_unchanged(self, stage, owner=None):
        # One nonblocking queue check. The same owner window can publish a
        # second selection without changing XGetSelectionOwner's return value.
        ev = (self.c.c_ulong * 24)()
        if self.x.XCheckTypedEvent(self.d, self.event_type, ev):
            raise self._changed(stage, ev[6], owner)

    def check_target(self, window, owner, stage):
        current = self.owner()
        if current == owner and self.game_window() != window:
            raise ValueError(_FOCUS)
        # The first waiting notice says more about the cause than the latest owner.
        self.check_clipboard_unchanged(stage, owner)
        if current != owner:
            raise self._changed(stage, current, owner)

    def copy(self, sender, window, advanced=False):
        x, d = self.x, self.d
        # Ctrl-L, C, Ctrl-R, both Shifts, Alts and Supers, AltGr.
        keys = [x.XKeysymToKeycode(d, sym) for sym in (
            0xffe3, 0x63, 0xffe4, 0xffe1, 0xffe2, 0xffe9, 0xffea, 0xffeb, 0xffec, 0xfe03)]
        left, key, right = keys[:3]
        ctrl = left or right  # Some remapped layouts expose only Control_R.
        alt = keys[5] if advanced else None
        if advanced and (not alt or alt in (left, right, key)):
            raise ValueError(_X11)
        if self.game_window() != window:
            raise ValueError(_FOCUS)
        x.XSync(d, 1)  # discard stale selection notifications
        # Resolving the Wine window and syncing can block. Check the current
        # keyboard and the exact focused child immediately before sending keys.
        down = (self.c.c_ubyte * 32)()
        if not ctrl or not key or key in (left, right) or not x.XQueryKeymap(d, down):
            raise ValueError(_X11)
        if any(k and down[k // 8] & (1 << (k % 8)) for k in keys):
            raise ValueError(_HELD)
        if self.focused_window() != window:
            raise ValueError(_FOCUS)
        # A notification queued during the checks cannot be from our Ctrl+C.
        self.check_clipboard_unchanged("before-copy")
        # Korean gamepad mode: one Ctrl+C with a full 100 ms dwell. Queue
        # releases in the same batch so the helper never sleeps holding keys.
        send = self.xt.XTestFakeKeyEvent

        def release(code, delay):
            # Retry only a rejected key-up, never replay a key-down.
            return send(sender, code, 0, delay) or send(sender, code, 0, delay)

        if not send(sender, ctrl, 1, 0):
            raise ValueError(_X11)
        alt_down = False
        try:
            if alt:
                alt_down = send(sender, alt, 1, 0)
                if not alt_down:
                    raise ValueError(_X11)
            copied = send(sender, key, 1, 25) and release(key, 100)
        finally:
            alt_released = not alt_down or release(alt, 0)
            released = release(ctrl, 0)
            x.XFlush(sender)
        if not copied or not released or not alt_released:
            raise ValueError(_X11)

    def event(self, event_type, timeout, reason="no-new-copy", *, optional=False):
        import select
        import time
        fd = self.x.XConnectionNumber(self.d)
        end = time.monotonic() + timeout
        # XEvent is a union padded to 24 longs. SteamOS uses LP64.
        buf = (self.c.c_ulong * 24)()
        while not self.x.XCheckTypedEvent(self.d, event_type, buf):
            wait = end - time.monotonic()
            if wait <= 0 or not select.select([fd], [], [], wait)[0]:
                if optional:
                    return None
                raise CopyFailed(reason)
        return buf

    def _publisher(self, ev):
        if ev[2] & 0xffffffff or ev[4] != self.root or ev[5] & 0xffffffff or ev[7] != self.clip:
            raise CopyFailed("bad-notice")
        return ev[6]

    def new_owner(self):
        import time
        # Wine can clear the old selection before publishing its new owner.
        end = time.monotonic() + 1.45
        while (remaining := end - time.monotonic()) > 0:
            ev = self.event(self.event_type, remaining)
            owner = self._publisher(ev)
            if not owner:
                continue
            # Gamescope mirrors Wine's publication through the compositor window.
            # Accept only that one immediate handoff, never an arbitrary new owner.
            if self.relay and owner != self.relay:
                mirror = self.event(self.event_type, .04, optional=True)
                if mirror is not None:
                    if self._publisher(mirror) != self.relay:
                        raise CopyFailed("relay-mismatch")
                    if (mirror[8] - ev[8]) % 2**32 > 40:
                        raise CopyFailed("relay-late")
                    if self.x.XGetSelectionOwner(self.d, self.atom(b"_NET_WM_CM_S0")) != self.relay:
                        raise CopyFailed("relay-gone")
                    owner = self.relay
            current = self.owner()
            if owner != current:
                raise self._changed("owner-check", current, owner)
            return owner
        raise CopyFailed("no-new-copy")

    def owner(self):
        return self.x.XGetSelectionOwner(self.d, self.clip)

    def read_once(self, window, owner):
        utf, prop = self.atom(b"UTF8_STRING"), self.atom(b"POE_PRICE_CHECK")
        w = self.x.XCreateSimpleWindow(self.d, self.root, 0, 0, 1, 1, 0, 0, 0)
        self.check_target(window, owner, "before-read")
        self.x.XConvertSelection(self.d, self.clip, utf, prop, w, 0)
        self.x.XFlush(self.d)
        ev = self.event(31, .65, "read-timeout")  # XSelectionEvent (SelectionNotify)
        if list(ev[4:8]) != [w, self.clip, utf, prop]:
            raise CopyFailed("read-mismatch" if ev[7] else "read-refused")
        self.check_target(window, owner, "during-read")
        raw = self.prop(w, prop, _MAX_BYTES, utf)
        self.check_target(window, owner, "after-read")
        if raw is _INVALID_PROPERTY:
            raise ValueError(_ITEM)
        return raw


if __name__ == "__main__":
    try:
        advanced = sys.argv[2:3] == ["--advanced"]
        item = _run(int(sys.argv[1]), sys.argv[3:] if advanced else sys.argv[2:], advanced)
    except CopyFailed as exc:
        sys.exit(_REASON_EXIT + _REASONS.index(exc.reason))
    except ValueError as exc:
        sys.exit(20 + _ERRORS.index(str(exc)) if str(exc) in _ERRORS else 23)
    except (OSError, AttributeError, ImportError):
        sys.exit(23)
    sys.stdout.buffer.write(item.encode("utf-8"))
