"""Korean adaptation of ExileDeck v1.2.0 parse, parse_mods and calc_min (MIT)."""
import json
from itertools import combinations
from pathlib import Path
import re
from unicodedata import normalize

RARITY = {"일반": "Normal", "마법": "Magic", "희귀": "Rare", "고유": "Unique",
          "젬": "Gem", "화폐": "Currency"}
KINDS = {"고정": "implicit", "고정 속성 부여": "implicit", "분열": "fractured", "분열된": "fractured",
         "룬": "rune", "향상": "enchant", "훼손된": "desecrated"}
NUMBER = re.compile(r"[+-]?\d+(?:\.\d+)?")
UNKNOWN = "이 아이템의 한글 이름을 확인하지 못했습니다. 감정된 장비나 화폐를 선택해 주세요."


def _number(raw, label, default=None):
    match = re.search(r"(?m)^(?:" + label + r")\s*[:：] *\+?([0-9,]{1,10})(?![\d,])", raw)
    if not match:
        return default
    return int(match[1].replace(",", ""))


def _roll(line, kind, table):
    # A literal such as '1초마다' is not part of the numeric roll.
    tokens = re.split("(" + NUMBER.pattern + ")", line)
    slots = range(1, len(tokens), 2)
    if len(slots) <= 3:
        for count in (1, 2):
            for positions in combinations(slots, count):
                key = "".join("#" if i in positions else t for i, t in enumerate(tokens))
                number = table.get(kind + " " + key)
                if number:
                    return number, [float(tokens[i]) for i in positions]
    return None, []


def _mods(parts, table):
    seen = set()
    for part in parts:
        for label in part.splitlines():
            if not label or len(label) > 140 or label.startswith("{"):
                continue
            kind = "explicit"
            label = re.sub(r"(?<=\d)\(\d+(?:\.\d+)?[-~]\d+(?:\.\d+)?\)", "", label)
            tag = re.search(r"\s*\(([^()]+)\)$", label)
            if tag:
                kind = KINDS.get(tag[1], tag[1])
                label = label[:tag.start()]
            number, values = _roll(" ".join(label.split()), kind, table)
            if not number:
                continue
            ident = f"{kind}.stat_{number}"
            if ident in seen or not values or min(values) <= 0 or max(values) > 1_000_000:
                continue
            seen.add(ident)
            roll = sum(values) / len(values)
            minimum = max(1, int(roll * 80 / 100)) if roll >= 1 else round(roll * .8, 2)
            if minimum:
                yield dict(id=ident, label=label, minimum=minimum)
            if len(seen) >= 12:
                return


def parse(raw):
    raw = normalize("NFC", raw.replace("\r", "").strip())
    header, *parts = re.split(r"\n-{5,}(?:\n|$)", raw)
    lines = header.splitlines()
    if lines and re.match(r"^(아이템 (종류|클래스|분류)|Item Class)\s*[:：]", lines[0]):
        lines.pop(0)
    if not parts or len(lines) not in (2, 3) or any(not s or len(s) > 100 for s in lines):
        raise ValueError(UNKNOWN)
    kind, *names = lines
    kind = re.sub(r"^(아이템 희귀도|희귀도|아이템 등급|등급|Rarity)\s*[:：]\s*", "", kind)
    rarity = RARITY.get(kind, kind)
    name = names[0]
    item = dict(label=name, rarity=rarity, baseLabel=names[-1], mods=[], selected=[],
                corrupted=bool(re.search(r"(?m)^(?:타락|두 번 타락|Corrupted)$", raw)))
    uncut = name.startswith("미가공 ") and "젬" in name
    if not uncut and (rarity == "Currency" or re.search(r"(?m)^(?:중첩 개수|Stack Size)[:：]", raw) or name.endswith(" 룬")):
        item.update(rarity="Currency", stack=_number(raw, "중첩 개수|Stack Size", 1))
        return item
    if rarity not in RARITY.values() or re.search(r"(?m)^(?:미확인|Unidentified)(?:\s|$)", raw):
        raise ValueError(UNKNOWN)

    # Build only for this capture. No resident item catalog or game inventory.
    data = json.loads(Path(__file__).with_name("ko.json").read_text(encoding="utf8"))
    bases = data["ITEM"]
    base = names[-1]
    if rarity == "Magic" and base not in bases:
        matches = [k for k in bases if " " + k + " " in " " + base + " "]
        if matches:
            base = max(matches, key=len)
    if rarity == "Normal" and base not in bases:
        base = re.sub(r"^(?:상급|Superior) ", "", base)
    item["baseLabel"] = base
    if rarity == "Gem" or uncut:
        properties = re.split(r"(?m)^(?:요구 ?사항|Requirements)", raw)[0]
        level = _number(properties, "(?:젬 )?레벨|(?:Gem )?Level")
        if uncut and level and "(" not in name:
            base = f"{name} ({level}레벨)"
        item.update(rarity="Gem", base=(bases if uncut else data["GEM"]).get(base),
                    uncut=uncut, level=level, quality=_number(properties, "퀄리티|Quality"), baseLabel=base)
    else:
        item["base"] = bases.get(base)
        if rarity == "Unique":
            item["name"] = data["UNIQUE"].get(name)
            if not item["name"]:
                raise ValueError(UNKNOWN)
        item["mods"] = list(_mods(parts, data["mods"]))
        if rarity in ("Rare", "Magic"):
            # ExileDeck's first-pass comparison uses at most two matching affixes.
            item["selected"] = [i for i, m in enumerate(item["mods"]) if m["id"].startswith("explicit.")][:2]
    if not item.get("base"):
        raise ValueError(UNKNOWN)
    return item
