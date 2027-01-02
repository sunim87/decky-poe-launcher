"""POE2 price checks independent of the sleeping launcher."""
import json
from itertools import count
from pathlib import Path
import re
import time

from launch_memory import is_client, read_marker

_CHANNELS = {"POE2/Kakao": "kakao", "POE2/GGG": "global"}
_SERIALS = count(1)  # Rebinding replaces the overlay while an old modal can still submit a search.
_CAPTURE_SECONDS = 300


class CaptureExpired(ValueError):
    def __init__(self):
        super().__init__("시세 조회가 만료됐습니다. 게임에서 아이템을 다시 선택해 주세요.")


def monotonic():
    # Linux CLOCK_MONOTONIC pauses during Steam Deck suspend.
    if hasattr(time, "CLOCK_BOOTTIME"):
        return time.clock_gettime(time.CLOCK_BOOTTIME)
    return time.monotonic()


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

    def capture(self, mode="auto", advanced=False):
        from .capture import capture_item
        from .items import parse
        self.current = None
        self.serial = next(_SERIALS)
        if type(advanced) is not bool:
            raise ValueError("복사 방식을 다시 선택해 주세요.")
        if mode not in ("auto", "kakao", "global"):
            raise ValueError("거래소를 다시 선택해 주세요.")
        game = active_game(self.base)
        if not game:
            return {"inactive": True}
        # A suspend can occur during Ctrl+C or parsing. Start both clocks
        # before copying so a late return cannot renew an old item.
        captured = monotonic()
        expires_at = time.time() + _CAPTURE_SECONDS
        item = parse(capture_item(game[0], advanced=True) if advanced else capture_item(game[0]))
        market = game[2] if mode == "auto" else mode
        from .trade import most_options
        most = most_options(item, market)
        filtered = [most_options(item, market, filters=count) for count in range(1, 5)]
        if any(indices is not None for indices in filtered):
            # By the number of listing filters in use. None means that every option fits.
            item["mostFiltered"] = filtered
        if most is not None:
            item["most"] = most
            # Two default affixes can expand into more conditions than the site accepts.
            initial = most_options(item, market, item["selected"])
            if initial is not None:
                item["selected"] = initial
        if game != active_game(self.base):
            return {"inactive": True}
        if monotonic() - captured >= _CAPTURE_SECONDS:
            raise CaptureExpired()
        # Pin the selection for the modal's lifetime, including option changes.
        self.current = (game, captured, item, market)
        # The UI can retire a stale modal without polling. The server still
        # enforces the deadline using elapsed time, including system suspend.
        return {"item": item, "serial": self.serial, "market": market,
                "expiresAt": expires_at}

    def _require_capture(self, serial):
        if not self.current or type(serial) is not int or serial != self.serial:
            raise CaptureExpired()
        game, captured, item, market = self.current
        if monotonic() - captured >= _CAPTURE_SECONDS or game != active_game(self.base):
            self.current = None
            raise CaptureExpired()
        return item, market

    def lookup(self, serial, league, selected, minimums=None, estimate=False, broader=False, options=None):
        from .trade import price
        item, market = self._require_capture(serial)
        try:
            return price(item, league, selected, market, minimums, estimate=estimate, broader=broader, options=options)
        finally:
            # Even error responses can offer to restore an earlier quote.
            self._require_capture(serial)
