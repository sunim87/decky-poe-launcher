"""Extract POE2 lookup keys only, without images, descriptions or browser code.

Input is renderer/public/data/ko/{items,stats}.ndjson from Kvan7/Exiled-Exchange-2
5b794ed75dd9cc54e4bfa8b3a6db92120626818f (see licenses/Exiled-Exchange-2-LICENSE).

With "variants", input is the official Kakao /api/trade2/data/stats response and
the catalogs built above.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
KINDS = ("implicit", "explicit", "fractured", "desecrated", "rune", "enchant", "crafted")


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
    (ROOT / "price_check/ko.json").write_text(
        json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf8")
    # Read only on a listing fetch. Keep the capture and currency catalog unchanged.
    listings = {n: [*pair, sorted(domains[n])] for n, pair in translations.items() if pair}
    (ROOT / "price_check/listing_stats.json").write_text(
        json.dumps(listings, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf8")


def variants(stats):
    """Options printed with identical Korean text but several trade IDs.

    Most are local and global versions of one stat, marked "(특정)" only on
    the trade site. The global ID, or else the lowest, comes first.
    """
    known = json.loads((ROOT / "price_check/ko.json").read_text(encoding="utf8"))["mods"]
    found = {}
    for group in json.loads(stats.read_text(encoding="utf8"))["result"]:
        for entry in group["entries"]:
            match = re.fullmatch("(" + "|".join(KINDS) + r")\.stat_(\d+)", entry["id"])
            label = re.sub(r"\[(?:[^\[\]|]*\|)?([^\[\]|]+)\]", r"\1", entry["text"])
            label = " ".join(label.split())
            local = label.endswith("(특정)")
            label = label.removesuffix("(특정)").strip()
            if match and 1 <= label.count("#") <= 2:
                found.setdefault(match[1] + " " + label, set()).add((local, int(match[2])))
    data = {key: [str(number) for _, number in sorted(ids)]
            for key, ids in found.items() if len(ids) > 1 and key not in known}
    (ROOT / "price_check/stat_variants.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True) + "\n", encoding="utf8")
    print("variants", len(data))


if __name__ == "__main__":
    if sys.argv[1] == "variants":
        variants(Path(sys.argv[2]))
    else:
        build(Path(sys.argv[1]), Path(sys.argv[2]))
