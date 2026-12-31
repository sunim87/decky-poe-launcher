"""POE2-only bridge for ExileDeck, independent of the sleeping launcher."""
import json
from itertools import count
from pathlib import Path
import re
from time import monotonic

from launch_memory import is_client, read_marker

_CHANNELS = {"POE2/Kakao": "kakao", "POE2/GGG": "global"}
_SERIALS = count(1)  # Rebinding replaces the overlay while an old modal can still submit a search.
_EXPIRED = "시세 조회가 만료됐습니다. 게임에서 아이템을 다시 선택해 주세요."


def active_game(base):
    # The same Windows filename is used for POE1. Require a committed POE2
    # handoff as well as a live Linux PID, and never enumerate all processes.
    if not base.is_dir() or base.is_symlink():
        return None
    found = None
    for folder in base.glob(".poe-sleep-????????"):
        if not re.fullmatch(r"\.poe-sleep-[a-z0-9_]{8}", folder.name) or folder.is_symlink():
            continue
        try:
            request = read_marker(folder / "request", 43)
            if not request or not re.fullmatch(rb"[1-9]\d{0,6} [0-9a-f]{32}", request):
                continue
            client, token = request.split()
            if any(read_marker(folder / name, 32) != token for name in ("ready", "committed")):
                continue
            state = json.loads(read_marker(folder / "reports.json", 128 * 1024) or b"{}")
            if not isinstance(state, dict) or state.get("version") != 1:
                continue
            runs = state.get("runs")
            if not isinstance(runs, list) or len(runs) > 4 or not all(isinstance(r, dict) for r in runs):
                continue
            live = [r.get("id") for r in runs if r.get("playing") is True]
            pid = int(client)
            if (len(live) == 1 and isinstance(live[0], str) and live[0] in _CHANNELS and
                    Path(f"/proc/{pid}").stat().st_uid == base.parent.parent.stat().st_uid and is_client(pid)):
                if found:
                    return None  # Two live handoffs cannot identify one foreground market.
                found = pid, token, _CHANNELS[live[0]]
        except (OSError, ValueError, RecursionError):
            continue
    return found


class Overlay:
    def __init__(self, base):
        self.base = base
        self.current = None
        self.serial = 0

    def capture(self, mode="auto"):
        from .capture import capture_item
        from .items import parse
        self.current = None
        self.serial = next(_SERIALS)
        if mode not in ("auto", "kakao", "global"):
            raise ValueError("거래소를 다시 선택해 주세요.")
        game = active_game(self.base)
        if not game:
            return {"inactive": True}
        item = parse(capture_item(game[0]))
        if game != active_game(self.base):
            return {"inactive": True}
        # Pin the selection for the modal's lifetime, including option changes.
        market = game[2] if mode == "auto" else mode
        self.current = (game, monotonic(), item, market)
        return {"item": item, "serial": self.serial, "market": market}

    def lookup(self, serial, league, selected, minimums=None):
        from .trade import price
        if not self.current or type(serial) is not int or serial != self.serial:
            raise ValueError(_EXPIRED)
        game, captured, item, market = self.current
        if monotonic() - captured > 300 or game != active_game(self.base):
            self.current = None
            raise ValueError(_EXPIRED)
        result = price(item, league, selected, market, minimums)
        if game != active_game(self.base):
            self.current = None
            raise ValueError(_EXPIRED)
        return result
