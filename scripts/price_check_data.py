"""Extract POE2 lookup keys only, without images, descriptions or browser code.

Input is renderer/public/data/ko/{items,stats}.ndjson from Kvan7/Exiled-Exchange-2
5b794ed75dd9cc54e4bfa8b3a6db92120626818f (see licenses/Exiled-Exchange-2-LICENSE).

Then run it again as "official <file>" with the Kakao /api/trade2/data/stats response
to correct those catalogs and write stat_variants.json.
"""
import json
import re
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
KINDS = ("implicit", "explicit", "fractured", "desecrated", "rune", "enchant", "crafted")


# Fewer rows mean a cut-off or unrelated input. Each is about half of the v0.1.17 count.
MINIMUM = {"ko.json": {"ITEM": 1270, "GEM": 500, "UNIQUE": 250, "mods": 2100},
           "listing_stats.json": 1230, "stat_variants.json": 240, "stat_flags.json": 910}


def check(name, data):
    """Refuse a catalog that the plugin could not use, or that lost most of its rows."""
    minimum = MINIMUM[name]
    tables = [(name + " " + key, (data.get(key) if isinstance(data, dict) else None), count)
              for key, count in minimum.items()] if isinstance(minimum, dict) else [(name, data, minimum)]
    for label, table, count in tables:
        if not isinstance(table, dict) or len(table) < count:
            raise ValueError(f"{label}: expected at least {count} rows. Check the input file.")
    if name == "listing_stats.json" and not all(
            isinstance(row, list) and 3 <= len(row) <= 4 and isinstance(row[2], list)
            and all(isinstance(text, str) for text in row[:2]) for row in data.values()):
        raise ValueError(name + ": unexpected row")
    if name == "stat_variants.json" and not all(
            isinstance(ids, list) and all(isinstance(i, str) for i in ids) and len(set(ids)) == len(ids) > 0
            for ids in data.values()):
        raise ValueError(name + ": unexpected row")


def _write(files):
    """Check and write the whole set first, then replace every file or none."""
    folder = ROOT / "price_check"
    for name, data in files.items():
        check(name, data)
    with tempfile.TemporaryDirectory(prefix=".price-data-", dir=ROOT) as temporary:
        stage = Path(temporary)
        for name, data in files.items():
            options = {"indent": 1} if name == "stat_variants.json" else {"separators": (",", ":")}
            (stage / name).write_text(
                json.dumps(data, ensure_ascii=False, sort_keys=True, **options) + "\n", encoding="utf8")
        changes = []
        try:
            for name in files:
                target, previous = folder / name, None
                if target.exists():
                    previous = target.replace(stage / ("old-" + name))
                changes.append((target, previous))
                (stage / name).replace(target)
        except BaseException:
            for target, previous in reversed(changes):
                if previous is None: target.unlink(missing_ok=True)
                else: previous.replace(target)
            raise


def read(path, field):
    for line in path.read_text(encoding="utf8").splitlines():
        row = json.loads(line)
        yield from row.get(field, [row])


def unique(table, key, value):
    if table.setdefault(key, value) != value:
        table[key] = None  # ambiguous translation


def build(items, stats):
    data = {kind: {} for kind in ("ITEM", "GEM", "UNIQUE", "mods")}
    translations = {}
    domains = {}
    for row in read(items, "items"):
        if not row.get("refName") or not row.get("name"):
            continue
        unique(data[row["namespace"]], row["name"], row["refName"])
    for row in read(stats, "stats"):
        ids = (row.get("trade") or {}).get("ids") or {}
        for matcher in row.get("matchers", []):
            label = " ".join(matcher["string"].split())
            if row.get("better") != 1 or len(matcher) != 1 or not 1 <= label.count("#") <= 2:
                continue
            for kind, values in ids.items():
                if kind not in KINDS:
                    continue
                if len(values) == 1 and re.fullmatch(kind + r"\.stat_\d+", values[0]):
                    number = values[0].split("_")[-1]
                    unique(data["mods"], kind + " " + label, number)
                    unique(translations, number, (label, " ".join(row.get("ref", "").split())))
                    domains.setdefault(number, set()).add(kind)
    for key, table in data.items():
        data[key] = {k: v for k, v in table.items() if v}
        print(key, len(data[key]))
    # Read only on a listing fetch. Keep the capture and currency catalog unchanged.
    listings = {n: [*pair, sorted(domains[n])] for n, pair in translations.items() if pair}
    _write({"ko.json": data, "listing_stats.json": listings})


# Useful options the community data skips, mostly reductions. A higher number is
# better on each, and the trade site compares it as printed.
BENEFICIAL = {
    "발견하는 아이템 희귀도 #% 증가": "#% increased Rarity of Items found",
    "처치 시 마나의 #% 회복": "Recover #% of maximum Mana on Kill",
    "호신부 슬롯 #개": "# Charm Slot",
    "플라스크 충전 소모량 #% 감소": "#% reduced Flask Charges used",
    "호신부 충전 소모량 #% 감소": "#% reduced Charm Charges used",
    "플레이어에게 적용되는 감전 효과 #% 감소": "#% reduced effect of Shock on you",
    "플레이어에게 적용되는 냉각 효과 #% 감소": "#% reduced Effect of Chill on you",
    "플레이어에게 적용되는 점화의 효과 #% 감소": "#% reduced Magnitude of Ignite on you",
    "플레이어에게 적용되는 저주 효과 #% 감소": "#% reduced effect of Curses on you",
    "받는 방어구 파괴 #% 감소": "#% reduced Armour Break taken",
    "보유한 마나 최대치 10%당 막기 확률 #%": "#% Chance to Block per 10% of maximum Mana you have",
    "징표 스킬 제한 +#": "+# to Limit for Mark Skills",
    "소환수가 명령 스킬로 주는 피해 #% 증가": "Minions deal #% increased Damage with Command Skills",
}
# Printed as a reduction, but the trade site only has the increase and stores a
# negative number. These are searched with a negative maximum.
REDUCED = {
    "디버프의 감속 효력 #% 감소": "#% reduced Slowing Potency of Debuffs on You",
    "플레이어에게 적용되는 출혈 지속시간 #% 감소": "#% reduced Duration of Bleeding on You",
    "플레이어에게 적용되는 저주 지속시간 #% 감소": "#% reduced Duration of Curses on You",
    "이동 중 스킬 사용 시 적용되는 이동 속도 페널티 #% 감소":
        "#% reduced Movement Speed Penalty from using Skills while moving",
    "능력치 요구사항 #% 감소": "#% reduced Attribute Requirements",
    "사용 1회당 충전 소모량 #% 감소": "#% reduced Charges per use",
}
_LESS = re.compile("감소|감폭|않을 확률")


def _option(text, kind, ident, flags, chosen):
    # One trade ID with a choice, such as the notable passive that an amulet allocates.
    label = " ".join(re.sub(r"\[(?:[^\[\]|]*\|)?([^\[\]|]+)\]", r"\1", text).split())
    if "#" not in label:
        flags.setdefault(label, {}).setdefault(ident, set()).add(kind)
    elif label.endswith("스킬 레벨 +#"):
        # Write the choice as 448592698~209, because "|" joins several IDs.
        chosen[kind + " " + label] = ident.removeprefix("stat_")


def official(stats):
    """Correct the built catalogs with the labels shown by the trade site.

    Identical Korean text can have several trade IDs. Most are local and global
    versions of one stat, marked "(특정)" only on the trade site. The global
    ID, or else the lowest, comes first.
    """
    catalog = json.loads((ROOT / "price_check/ko.json").read_text(encoding="utf8"))
    listings = json.loads((ROOT / "price_check/listing_stats.json").read_text(encoding="utf8"))
    found, labels, flags, chosen = {}, {}, {}, {}
    singular = {}
    for group in json.loads(stats.read_text(encoding="utf8"))["result"]:
        for entry in group["entries"]:
            match = re.fullmatch("(" + "|".join((*KINDS, "sanctum")) + r")\.stat_(\d+)", entry["id"])
            if not match:
                if option := re.fullmatch("(" + "|".join(KINDS) + r")\.((?:stat_|[a-z]+)\d*\|\d+)", entry["id"]):
                    _option(entry["text"], *option.groups(), flags, chosen)
                continue
            kind, number = match.groups()
            label = re.sub(r"\[(?:[^\[\]|]*\|)?([^\[\]|]+)\]", r"\1", entry["text"])
            label = " ".join(label.split())
            local = label.endswith("(특정)")
            label = re.sub(r"\s*\([^()]*\)$", "", label)
            labels.setdefault(kind + " " + number, set()).add(label)
            if "#" not in label and kind in KINDS:
                # "1개 추가" is the wording for a roll of one.
                if re.findall(r"\d+", label) == ["1"] and not _LESS.search(label):
                    singular.setdefault(kind + " " + label.replace("1", "#"), set()).add((False, int(number)))
                else:
                    flags.setdefault(label, {}).setdefault("stat_" + number, set()).add(kind)
            if 1 <= label.count("#") <= 2:
                found.setdefault(kind + " " + label, set()).add((local, int(number)))
    for key, ids in singular.items():
        found.setdefault(key, set()).update(ids)
        kind, _, label = key.partition(" ")
        for _, number in ids:
            labels[f"{kind} {number}"].add(label)
    known = catalog["mods"]
    for key, number in list(known.items()):
        # "20% more" must never be searched as "at least 20% less", or the reverse.
        kind, _, label = key.partition(" ")
        printed = labels.get(kind + " " + number)
        if printed and not any(bool(_LESS.search(p)) == bool(_LESS.search(label)) for p in printed):
            del known[key]
    renamed = {}
    for key, number in known.items():
        kind, _, label = key.partition(" ")
        renamed.setdefault((kind, number), set()).add(bool(_LESS.search(label)))
    data = {}
    # The second pass adds other wordings of an option accepted in the first.
    for key, ids in [*found.items()] * 2:
        kind, _, label = key.partition(" ")
        # Keep the wording printed today beside the older community label.
        current = bool(_LESS.search(label)) in renamed.get((kind, str(min(ids)[1])), ())
        if key not in known and (len(ids) > 1 or label in BENEFICIAL or kind == "sanctum" or current or key in singular):
            data[key] = [str(number) for _, number in sorted(ids)]
            for number in data[key]:
                renamed.setdefault((kind, number), set()).add(bool(_LESS.search(label)))
    # Listings are matched by the first ID, so wordings that share an ID share the list.
    for key, ids in data.items():
        for other, more in data.items():
            if key.partition(" ")[0] == other.partition(" ")[0] and not set(ids).isdisjoint(more) and len(more) > len(ids):
                data[key] = ids = more
    for label, english in REDUCED.items():
        for key, ids in found.items():
            kind, _, printed = key.partition(" ")
            if printed == label.replace("감소", "증가") and len(ids) == 1:
                number = str(min(ids)[1])
                data[kind + " " + label] = ["-" + number]
                listings[number] = [label, english, sorted({*listings.get(number, ["", "", []])[2], kind})]
    # Every searchable option must also be readable on a listing.
    for key, ids in [*((key, [number]) for key, number in known.items()), *data.items()]:
        kind, _, label = key.partition(" ")
        for number in ids if label not in REDUCED else ():
            if number not in listings:
                # Listings print the trade site's wording when a stat has had several.
                printed = labels.get(kind + " " + number, {label})
                shown = min((p for p in printed if p.count("#") == label.count("#")), default=label)
                listings[number] = [shown, BENEFICIAL.get(label, shown), []]
            entry = listings[number]
            entry[2] = sorted({*entry[2], kind})
            if label != entry[0] and label in labels.get(kind + " " + number, ()):
                entry[3:] = [sorted({label, *(entry[3] if len(entry) > 3 else ())})]
    for key, ident in chosen.items():
        kind, _, label = key.partition(" ")
        data[key] = [ident.replace("|", "~")]
        listings[ident] = [label, label, sorted({*listings.get(ident, ["", "", []])[2], kind})]
    # Options without a number: label -> trade ID -> kinds.
    named = {label: {ident: " ".join(sorted(kinds)) for ident, kinds in ids.items()} for label, ids in flags.items()}
    _write({"ko.json": catalog, "listing_stats.json": listings, "stat_variants.json": data, "stat_flags.json": named})
    print("mods", len(known), "supplement", len(data))


if __name__ == "__main__":
    if sys.argv[1] == "official":
        official(Path(sys.argv[2]))
    else:
        build(Path(sys.argv[1]), Path(sys.argv[2]))
