"""Trade-site budgets. Decky serializes requests under the existing price lock."""
from math import ceil, isfinite
import json
from pathlib import Path
import re
import tempfile
from time import time

from . import economy

# Both official hosts currently report the same IP counters for these policies.
_DEFAULT = {"search": "trade-search-request-limit", "fetch": "trade-fetch-request-limit"}
_FALLBACK = {"search": "5:10:60,15:60:300,30:300:1800,300:21600:3600",
             "fetch": "12:4:10,16:12:300,50:300:300,1000:21600:1800"}
_ROUTES = {f"{market}.{kind}" for market in ("kakao", "global") for kind in ("search", "fetch", "data")}
_MAX_BYTES = 256 * 1024
# The longest real window lasts six hours and the longest pause one hour. A reply far
# beyond that is damaged and must not lock lookups for years, even after a restart.
_MAX_PERIOD = 7 * 24 * 3600
_UNREADABLE_PENALTY = 3600


def _windows(header):
    for entry in header.split(",")[:16]:
        if re.fullmatch(r"[0-9]{1,9}:[0-9]{1,9}:[0-9]{1,9}", entry.strip()):
            maximum, period, penalty = map(int, entry.split(":"))
            if penalty > _MAX_PERIOD:
                penalty = _UNREADABLE_PENALTY
            # Keep the pause of an entry even if its window is not usable.
            yield maximum, period if period <= _MAX_PERIOD else 0, penalty


def _valid_name(value):
    return isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", value)


def _number(value):
    return type(value) in (int, float) and isfinite(value)


class TradeLimits:
    def __init__(self, directory=None):
        self.path = Path(directory) / "price-limits.json" if directory else None
        self.routes = {}
        self.budgets = {}
        self.loaded = False

    def _key(self, market, kind):
        route = f"{market}.{kind}"
        return self.routes.get(route, _DEFAULT.get(kind, route))

    @staticmethod
    def _deadline(until, windows, needed=1):
        for maximum, times in windows.values():
            if len(times) + needed > maximum:
                until = max(until, times[needed - maximum - 1])
        return until

    def _wait(self, market, now, *kinds):
        # When both endpoints use one policy, a price needs two slots in it.
        keys = [self._key(market, kind) for kind in kinds]
        wait = 0
        for key in set(keys) | {f"{market}.{kind}" for kind in kinds}:
            needed = max(1, keys.count(key))
            until, windows = self.budgets.get(key, (0, {}))
            if needed > 1 and any(n < needed for n, _ in windows.values()):
                raise ValueError("거래소 한도가 검색과 매물 상세 조회에 필요한 횟수보다 적습니다.")
            wait = max(wait, self._deadline(until, windows, needed) - now)
        return wait

    def check(self, market, now, *kinds, not_before=0, spacing=0):
        if not self.loaded:
            self._restore(now)
        wait = max(not_before - now, self._wait(market, now, *kinds))
        if wait > 0:
            # A blocked fetch discards its search ID. The next attempt needs both slots.
            if kinds == ("fetch",):
                wait = max(wait, self._wait(market, now, "search", "fetch"))
            # Unlike not_before, spacing blocks nothing itself. It only keeps the
            # announced time from being earlier than the next manual search.
            raise economy.RetryLater("거래소 조회 간격을 지켜 주세요.", max(wait, spacing - now))

    def record(self, market, kind, response, now):
        if not self.loaded:
            self._restore(now)
        route = f"{market}.{kind}"

        def header(name):
            return response.getheader(name, "").strip() if response is not None else ""

        policy = header("X-Rate-Limit-Policy")
        if _valid_name(policy):
            self.routes[route] = policy
        key = self._key(market, kind)
        until, windows = self.budgets.get(key, (0, {}))
        delay = local_delay = 0
        status = response.status if response is not None else 0
        if status == 429:
            delay = max(economy.retry_seconds(response), 2)
        elif 500 <= status < 600:
            # A gateway outage on one host does not lock the other host's IP policy.
            local_delay = max(economy.retry_seconds(response), 2) + 1
        elif status >= 400:
            delay = max(60, economy.retry_seconds(response))

        # Pair limits with counts by rule and duration, regardless of header order.
        limits, counts = {}, {}
        rules = header("X-Rate-Limit-Rules").lower().split(",")
        for rule in {"ip", *(r.strip() for r in rules)} & {"ip", "account", "client"}:
            name = "X-Rate-Limit-" + rule.title()
            for maximum, period, _ in _windows(header(name)):
                if maximum and period:
                    ident = f"{rule}:{period}"
                    limits[ident] = min(maximum, limits.get(ident, maximum))
            for hits, period, penalty in _windows(header(name + "-State")):
                delay = max(delay, penalty)
                if period:
                    ident = f"{rule}:{period}"
                    counts[ident] = max(hits, counts.get(ident, 0))
        # A partial reply must not discard a known long window. If every limit came with
        # its count, an older window is only kept until its last recorded use expires.
        complete = bool(limits) and limits.keys() == counts.keys()
        for ident, (maximum, times) in windows.items():
            if complete and ident not in limits and all(t <= now for t in times):
                continue
            if len(limits) < 48:
                limits.setdefault(ident, maximum)
        if not limits or counts.keys() - limits.keys():
            for maximum, period, _ in _windows(_FALLBACK.get(kind, "")):
                if len(limits) < 48:
                    limits.setdefault(f"ip:{period}", maximum)
        new = {}
        for ident, maximum in limits.items():
            period = int(ident.split(":")[1])
            # Each slot expires independently. Unknown traffic on the same IP
            # is dated at observation time, never assumed to be almost expired.
            times = [t for t in windows.get(ident, (0, []))[1] if t > now]
            hits = counts.get(ident, len(times) + 1)
            capacity = min(maximum, 1024)
            size = min(hits, capacity)
            if size:
                times = times[-(size - 1):] if size > 1 else []
                times.extend([ceil(now) + period + 1] * (size - len(times)))
            else:
                times = []
            new[ident] = (capacity, times)
        if delay:
            until = max(until, now + delay + 1)
        if local_delay:
            if key == route:
                until = max(until, now + local_delay)
            else:
                self.budgets[route] = (now + local_delay, {})
        if new or until > now or local_delay:
            self.budgets[key] = (until, new)
            active = _ROUTES | set(self.routes.values()) | set(_DEFAULT.values())
            self.budgets = {k: v for k, v in self.budgets.items() if k in active}
            self._save(now)
        if delay or local_delay:
            return self._wait(market, now, "data") if kind == "data" else self._wait(market, now, "search", "fetch")
        return 0

    def snapshot(self, market, now, *, not_before=0):
        search, fetch = (self._key(market, kind) for kind in ("search", "fetch"))
        policies = {search: "shared"} if search == fetch else {search: "search", fetch: "fetch"}
        candidates = []
        for key, source in policies.items():
            needed = 2 if source == "shared" else 1
            _, windows = self.budgets.get(key, (0, {}))
            for ident, (maximum, times) in windows.items():
                if maximum < needed:
                    return None
                active = sum(t > now for t in times)
                left = (maximum - active) // needed
                deadline = times[needed - maximum - 1] if not left else 0
                candidates.append((left, -deadline, -int(ident.split(":")[1]), source))
        if candidates:
            remaining, deadline, period, source = min(candidates)
            info = {"remaining": remaining, "seconds": -period}
            if source != "search":
                info["source"] = source
            if remaining == 0:
                info["retryAt"] = ceil(time() + max(not_before, -deadline) - now)
            return info

    def _save(self, now):
        if not self.path:
            return
        # Store only quotas and timestamps, never search bodies or item/account data.
        tmp = None
        try:
            raw = json.dumps([time(), now, self.routes, self.budgets], separators=(",", ":"))
            if len(raw) > _MAX_BYTES:
                return
            with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as f:
                tmp = Path(f.name)
                f.write(raw.encode("ascii"))
            tmp.replace(self.path)
        except OSError:
            if tmp:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass

    def _restore(self, now):
        self.loaded = True
        if not self.path or not self.path.is_file() or self.path.is_symlink():
            return
        try:
            with self.path.open("rb") as f:
                raw = f.read(_MAX_BYTES + 1)
            if len(raw) > _MAX_BYTES:
                return
            saved, clock, routes, budgets = json.loads(raw)
            if not (_number(saved) and _number(clock) and 0 <= clock <= 10**10 and
                    isinstance(routes, dict) and routes.keys() <= _ROUTES and
                    all(_valid_name(p) for p in routes.values()) and
                    isinstance(budgets, dict) and len(budgets) <= 14):
                return
            # Deadlines are monotonic in use. Only restart needs the wall clock.
            offset = now - clock - max(0, time() - saved)
            restored = {}
            for key, budget in budgets.items():
                if not (isinstance(budget, list) and len(budget) == 2):
                    continue
                until, windows = budget
                if not (_valid_name(key) and isinstance(windows, dict) and len(windows) <= 48
                        and _number(until) and 0 <= until <= clock + 10**9):
                    continue  # Keep the other policies.
                if until > clock + economy._MAX_RETRY + 2:
                    until = clock + _UNREADABLE_PENALTY  # Saved before such replies were rejected.
                clean = {}
                for name, window in windows.items():
                    if not (isinstance(window, list) and len(window) == 2):
                        continue
                    maximum, times = window
                    if not (re.fullmatch(r"(?:ip|client|account):[1-9][0-9]{0,8}", name)
                            and type(maximum) is int and 1 <= maximum <= 1024
                            and isinstance(times, list) and len(times) <= maximum
                            and all(_number(t) and 0 <= t <= clock + int(name.split(":")[1]) + 2 for t in times)):
                        continue  # One damaged window must not clear the others.
                    if int(name.split(":")[1]) <= _MAX_PERIOD:
                        clean[name] = (maximum, sorted(t + offset for t in times if t + offset > now))
                restored[key] = (max(0, until + offset), clean)
            self.routes, self.budgets = routes, restored
        except (OSError, ValueError, TypeError, OverflowError, RecursionError):
            pass
