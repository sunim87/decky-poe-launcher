"""ExileDeck (MIT) trade_rows, adapted for the Korean POE2 overlay.

One manual search + at most one batch of ten listings. No accounts, browser
cookies or background refresh. Cache prices only, never seller information.
"""
from datetime import datetime
from functools import lru_cache
from http.client import HTTPException, HTTPSConnection
import json
import math
import re
from statistics import median
from time import monotonic, time
from urllib.parse import quote, urlencode

from . import economy

_HOSTS = {"kakao": "poe.kakaogames.com", "global": "www.pathofexile.com"}
_WAIT = {}
_BAD = "거래소 응답을 해석하지 못했습니다. 잠시 후 다시 시도해 주세요."
_AGENT = "DeckyPOELauncher/0.1.16-beta.6 (github.com/sunim87/decky-poe-launcher; ExileDeck)"
_COUNTS = {"type.ilvl", "equipment.total_augment_sockets", "misc.gem_sockets"}
_UNITS = {"exalted": "엑잘티드 오브", "divine": "신성한 오브", "chaos": "카오스 오브",
          "regal": "제왕의 오브", "alch": "연금술의 오브", "vaal": "바알 오브",
          "mirror": "칼란드라의 거울", "aug": "확장의 오브", "transmute": "진화의 오브"}


def _limits(market, response):
    limits = response.getheader("X-Rate-Limit-Ip", "").split(",")
    state = response.getheader("X-Rate-Limit-Ip-State", "").split(",")
    seconds = 0
    for limit, current in zip(limits, state):
        try:
            maximum, period, _ = map(int, limit.split(":"))
            hits, _, penalty = map(int, current.split(":"))
        except ValueError:
            continue
        if penalty or hits >= maximum:
            seconds = max(seconds, penalty or period)
    if response.status in (429, 503):
        seconds = max(seconds, economy.retry_seconds(response))
    elif response.status >= 400:
        seconds = max(seconds, 60)
    if seconds:
        _WAIT[market] = max(_WAIT.get(market, 0), monotonic() + seconds + 1)


def _request(market, path, body=None):
    conn = HTTPSConnection(_HOSTS[market], timeout=5)
    try:
        conn.request("POST" if body else "GET", "/api/trade2/" + path, body=body,
                     headers={"User-Agent": _AGENT, "Content-Type": "application/json", "Accept": "application/json"})
        response = conn.getresponse()
        _limits(market, response)
        if response.status in (401, 403) or 300 <= response.status < 400:
            raise ValueError("거래소가 비로그인 검색을 허용하지 않았습니다. 현재 매물가를 확인할 수 없습니다.")
        if response.status in (429, 503):
            reason = "조회 한도에 도달했습니다" if response.status == 429 else "서버가 응답할 수 없습니다 (HTTP 503)"
            wait = max(1, math.ceil(_WAIT[market] - monotonic()))
            raise ValueError(f"거래소 {reason}. {wait}초 후 다시 시도해 주세요.")
        if response.status != 200:
            raise ValueError(f"거래소 조회 실패 (HTTP {response.status}). 리그와 옵션을 확인해 주세요.")
        raw = response.read(1_048_577)
        if len(raw) > 1_048_576:
            raise ValueError(_BAD)
        try:
            data = json.loads(raw)
        except (ValueError, RecursionError):
            raise ValueError(_BAD) from None
        if not isinstance(data, dict) or not isinstance(data.get("result"), list):
            raise ValueError(_BAD)
        return data
    except (OSError, HTTPException):
        raise ValueError("거래소에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.") from None
    finally:
        conn.close()


def query(item, selected, market, minimums=None):
    # Only catalog names and known stat IDs can reach the trade site.
    filters = []
    base = item["baseLabel" if market == "kakao" else "base"]
    q = dict(status={"option": "available"}, stats=[dict(type="and", filters=filters)], type=base)
    misc = {"corrupted": {"option": str(item["corrupted"]).lower()}}
    types = {}
    if item["rarity"] == "Gem":
        if item["uncut"]:
            misc = {}
        else:
            for field, key, target in [("level", "gem_level", misc), ("quality", "quality", types)]:
                if item[field] is not None:
                    target[key] = {"min": item[field], "max": item[field]}
    else:
        types["rarity"] = {"option": item["rarity"].lower()}
        if item["rarity"] == "Unique":
            q["name"] = item["label" if market == "kakao" else "name"]
    equipment = {}
    properties = {"type": types, "equipment": equipment, "misc": misc}
    for index in selected:
        mod = item["mods"][index]
        lower = mod["minimum"] if minimums is None else minimums[index]
        # The JSON body is also the cache key. 80 and 80.0 are the same filter.
        value = {"min": int(lower) if lower == int(lower) else lower}
        group, _, key = mod["id"].partition(".")
        if group in properties:
            properties[group][key] = value
        else:
            filters.append(dict(id=mod["id"], value=value))
    q["filters"] = {name + "_filters": {"filters": group} for name, group in properties.items() if group}
    return json.dumps(dict(query=q, sort={"price": "asc"}))


@lru_cache(maxsize=12)
def _listings(market, league, body, bucket):
    now = monotonic()
    remaining = _WAIT.get(market, 0) - now
    if remaining > 0:
        raise ValueError(f"거래소 조회 간격을 지켜 주세요. {math.ceil(remaining)}초 후 다시 조회할 수 있습니다.")
    _WAIT[market] = now + 3
    result = _request(market, "search/poe2/" + quote(league, safe=""), body)
    pending = {}
    for ident in result["result"][:100]:
        if not isinstance(ident, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", ident):
            raise ValueError(_BAD)
        pending[ident] = None
        if len(pending) == 10:
            break
    total = result.get("total")
    if type(total) is not int or not len(pending) <= total <= 2**53 - 1:
        total = None
    if not pending:
        return {"rows": [], "groups": [], "checkedAt": int(time()), "matches": total}
    key = result.get("id")
    if not isinstance(key, str) or not 0 < len(key) <= 4096 or not key.isprintable():
        raise ValueError(_BAD)
    url = "fetch/" + ",".join(pending) + "?" + urlencode({"query": key, "realm": "poe2"})
    groups, rows = {}, []
    for entry in _request(market, url)["result"][:10]:
        if not isinstance(entry, dict) or not isinstance(entry.get("listing"), dict):
            continue
        ident = entry.get("id")
        if ident is not None and (not isinstance(ident, str) or ident not in pending):
            continue
        price = entry["listing"].get("price")
        if not isinstance(price, dict):
            continue
        unit, amount = price.get("currency"), price.get("amount")
        if type(amount) not in (int, float) or not 0 < amount < 1e16:
            continue
        if not isinstance(unit, str) or not re.fullmatch("[a-z0-9_-]{1,64}", unit):
            continue
        pending.pop(ident, None)
        currency = _UNITS.get(unit, unit)
        row = dict(currency=currency, amount=amount)
        # Keep the original timestamp, not an age that goes stale in the price cache.
        indexed = entry["listing"].get("indexed")
        if isinstance(indexed, str) and re.fullmatch(
                r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:[0-5]\d)", indexed):
            try:
                stamp = int(datetime.fromisoformat(indexed.replace("Z", "+00:00")).timestamp())
                if stamp > 0:
                    row["indexed"] = stamp
            except (ValueError, OverflowError, OSError):
                pass
        rows.append(row)
        groups.setdefault(currency, []).append(amount)
    return dict(rows=rows, matches=total, checkedAt=int(time()), groups=[
        dict(currency=k, count=len(v), low=min(v), median=median(v)) for k, v in groups.items()])


def price(item, league, selected, market, minimums=None):
    if not isinstance(market, str) or market not in _HOSTS:
        raise ValueError("거래소를 다시 선택해 주세요.")
    if (not isinstance(selected, list) or len(selected) > len(item["mods"]) or
            any(type(i) is not int or not 0 <= i < len(item["mods"]) for i in selected) or
            len(set(selected)) != len(selected)):
        raise ValueError("옵션을 다시 선택해 주세요.")
    if minimums is not None:
        if not isinstance(minimums, list) or len(minimums) != len(item["mods"]):
            raise ValueError("검색 수치를 다시 설정해 주세요.")
        for mod, value in zip(item["mods"], minimums):
            if (type(value) not in (int, float) or not 0 < value <= mod["roll"] or
                    (mod["id"] in _COUNTS and type(value) is not int)):
                raise ValueError("검색 수치를 다시 설정해 주세요.")
    if not economy.valid_name(league) or (item["rarity"] != "Currency" and not economy.trade_league(league)):
        raise ValueError("Decky에서 리그 목록을 불러온 뒤 현재 거래 가능한 리그를 선택해 주세요.")
    if item["rarity"] == "Currency":
        result = economy.quote(item["label"], league, item["stack"])
        if not result:
            raise ValueError("이 화폐 또는 룬의 시세는 지원하지 않습니다.")
        return {"exchange": result}
    return _listings(market, league, query(item, sorted(selected), market, minimums), monotonic() // 180)
