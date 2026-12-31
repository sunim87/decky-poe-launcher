"""One-shot XWayland item capture, adapted from skonuksal/ExileDeck v1.2.0.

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


def _item(raw):
    if not raw or len(raw) > _MAX_BYTES or b"\0" in raw:
        raise ValueError(_ITEM)
    try:
        text = normalize("NFC", raw.decode("utf-8-sig").replace("\r\n", "\n").strip())
    except UnicodeError:
        raise ValueError(_ITEM) from None
    if re.search(r"[\x00-\x08\x0b-\x1f\x7f]", text) or not _HEADER.match(text):
        raise ValueError(_ITEM)
    return text


def capture_item(pid: int, display: str | None = None) -> str:
    """Called once per user action, after the launcher has identified POE2."""
    if type(pid) is not int or not 1 < pid <= 4194304:
        raise ValueError(_FOCUS)
    if display is not None and (not isinstance(display, str) or not _LOCAL.fullmatch(display)):
        raise ValueError(_X11)
    names = [display] if display else [os.getenv("DISPLAY", ""), ":0", ":1"]
    names = list(dict.fromkeys(n for n in names if _LOCAL.fullmatch(n)))
    try:
        result = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", "-S", os.path.abspath(__file__), str(pid), *names],
            env={k: os.environ[k] for k in ("HOME", "XAUTHORITY", "XDG_RUNTIME_DIR") if k in os.environ},
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=2.5, check=False)
    except (OSError, subprocess.SubprocessError):
        raise ValueError(_X11) from None
    if result.returncode:
        index = result.returncode - 20
        raise ValueError(_ERRORS[index] if 0 <= index < len(_ERRORS) else _X11)
    return _item(result.stdout)


def _capture(screen, window):
    screen.watch_clipboard()
    # Delayed XTest releases must not block clipboard reads on the other connection.
    sender = screen.x.XOpenDisplay(screen.display)
    if not sender:
        raise ValueError(_X11)
    try:
        screen.copy(sender, window)
        owner = screen.new_owner()
        return _item(screen.read_once(window, owner))
    finally:
        screen.x.XSync(sender, 0)
        screen.x.XCloseDisplay(sender)


def _run(pid, displays):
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
                return _capture(screen, window)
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
            if status or left.value or not ptr.value or (kind and actual.value != kind):
                return None
            if fmt.value == 32 and n.value == 1 and kind == 6:  # XA_CARDINAL
                return c.c_ulong.from_address(ptr.value).value
            if fmt.value == 8 and n.value <= size and kind != 6:
                return c.string_at(ptr, n.value)
        finally:
            if ptr.value:
                self.x.XFree(ptr)

    def game_window(self):
        c = self.c
        focus, mode = c.c_ulong(), c.c_int()
        self.x.XGetInputFocus(self.d, c.byref(focus), c.byref(mode))
        win = focus.value
        # Wine can focus a child of the top-level game window.
        for _ in range(5):
            if win <= 1 or win == self.root:
                return None
            pid = self.prop(win, self.atom(b"_NET_WM_PID"), 4, 6)
            if pid is not None:
                if pid != self.pid:
                    return None
                title = self.prop(win, self.atom(b"_NET_WM_NAME"), 512) or self.prop(win, 39, 512)
                if title and _TITLE.fullmatch(title.decode("utf-8", "replace").strip(" \t\0")):
                    return focus.value
                return None
            root, parent, children, count = c.c_ulong(), c.c_ulong(), c.c_void_p(), c.c_uint()
            if not self.x.XQueryTree(self.d, win, *map(c.byref, (root, parent, children, count))):
                return None
            if children.value:
                self.x.XFree(children)
            win = parent.value
        return None

    def watch_clipboard(self):
        c = self.c
        base, error = c.c_int(), c.c_int()
        if not self.fix.XFixesQueryExtension(self.d, c.byref(base), c.byref(error)):
            raise ValueError(_X11)
        self.event_type = base.value
        self.fix.XFixesSelectSelectionInput(self.d, self.root, self.clip, 1)

    def copy(self, sender, window):
        x, d = self.x, self.d
        # Ctrl-L, C, Ctrl-R, both Shifts, Alts and Supers, AltGr.
        keys = [x.XKeysymToKeycode(d, sym) for sym in (
            0xffe3, 0x63, 0xffe4, 0xffe1, 0xffe2, 0xffe9, 0xffea, 0xffeb, 0xffec, 0xfe03)]
        ctrl, key = keys[:2]
        down = (self.c.c_ubyte * 32)()
        if not ctrl or not key or ctrl == key or not x.XQueryKeymap(d, down):
            raise ValueError(_X11)
        if any(k and down[k // 8] & (1 << (k % 8)) for k in keys):
            raise ValueError(_HELD)
        if self.game_window() != window:
            raise ValueError(_FOCUS)
        x.XSync(d, 1)  # discard all notifications predating this key sequence
        # Korean gamepad mode: one Ctrl+C with a full 100 ms dwell. Queue
        # releases in the same batch so the helper never sleeps holding keys.
        send = self.xt.XTestFakeKeyEvent

        def release(code, delay):
            # Retry only a rejected key-up, never replay a key-down.
            return send(sender, code, 0, delay) or send(sender, code, 0, delay)

        if not send(sender, ctrl, 1, 0):
            raise ValueError(_X11)
        try:
            copied = send(sender, key, 1, 25) and release(key, 100)
        finally:
            released = release(ctrl, 0)
            x.XFlush(sender)
        if not copied or not released:
            raise ValueError(_X11)

    def event(self, event_type, timeout):
        import select
        import time
        fd = self.x.XConnectionNumber(self.d)
        end = time.monotonic() + timeout
        # XEvent is a union padded to 24 longs. SteamOS uses LP64.
        buf = (self.c.c_ulong * 24)()
        while not self.x.XCheckTypedEvent(self.d, event_type, buf):
            wait = end - time.monotonic()
            if wait <= 0 or not select.select([fd], [], [], wait)[0]:
                raise ValueError(_COPY)
        return buf

    def new_owner(self):
        import time
        # Wine can clear the old selection before publishing its new owner.
        end = time.monotonic() + 1.45
        while (remaining := end - time.monotonic()) > 0:
            ev = self.event(self.event_type, remaining)
            if ev[2] & 0xffffffff or ev[4] != self.root or ev[5] & 0xffffffff or ev[7] != self.clip:
                raise ValueError(_COPY)
            if ev[6] and ev[6] == self.owner():
                return ev[6]
        raise ValueError(_COPY)

    def owner(self):
        return self.x.XGetSelectionOwner(self.d, self.clip)

    def read_once(self, window, owner):
        def check_target():
            if self.owner() != owner:
                raise ValueError(_COPY)
            if self.game_window() != window:
                raise ValueError(_FOCUS)

        utf, prop = self.atom(b"UTF8_STRING"), self.atom(b"EXILEDECK")
        w = self.x.XCreateSimpleWindow(self.d, self.root, 0, 0, 1, 1, 0, 0, 0)
        check_target()
        self.x.XConvertSelection(self.d, self.clip, utf, prop, w, 0)
        self.x.XFlush(self.d)
        ev = self.event(31, .65)  # XSelectionEvent (SelectionNotify)
        if list(ev[4:8]) != [w, self.clip, utf, prop]:
            raise ValueError(_COPY)
        check_target()
        raw = self.prop(w, prop, _MAX_BYTES, utf)
        check_target()
        return raw


if __name__ == "__main__":
    try:
        item = _run(int(sys.argv[1]), sys.argv[2:])
    except ValueError as exc:
        sys.exit(20 + _ERRORS.index(str(exc)) if str(exc) in _ERRORS else 23)
    except (OSError, AttributeError, ImportError):
        sys.exit(23)
    sys.stdout.buffer.write(item.encode("utf-8"))
