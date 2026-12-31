import json
import unittest

from exiledeck import items, trade

RING = "희귀\n테스트 반지\n황금 반지\n--------\n"


class TotalTests(unittest.TestCase):
    def test_totals_are_optional_and_use_full_rolls_before_rounding(self):
        item = items.parse(RING + """화염 저항 +26(24-29)%
냉기 및 번개 저항 +12%
화염 및 카오스 저항 +10%
모든 원소 저항 +6% (고정)
화염 저항 +12% (룬)
힘 +23
힘 및 지능 +14
민첩 +5 (분열)
모든 능력치 +4 (고정)""")
        self.assertEqual(item["selected"], [0, 1])
        self.assertEqual(item["mods"][0]["roll"], 26)
        self.assertEqual(item["mods"][-2:], [
            dict(id="pseudo.pseudo_total_elemental_resistance", label="총 원소 저항 +90%", roll=90, minimum=72),
            dict(id="pseudo.pseudo_total_attributes", label="총 능력치 +68", roll=68, minimum=54)])
        for market in ("global", "kakao"):
            q = json.loads(trade.query(item, [0, 9, 10], market))["query"]
            self.assertEqual(q["stats"][0]["filters"], [
                {"id": "explicit.stat_3372524247", "value": {"min": 20}},
                {"id": "pseudo.pseudo_total_elemental_resistance", "value": {"min": 72}},
                {"id": "pseudo.pseudo_total_attributes", "value": {"min": 54}}])

    def test_ambiguous_all_attributes_only_contributes_to_total(self):
        for suffix in ("", " (룬)", " (분열된)"):
            item = items.parse(RING + "모든 능력치 +11" + suffix)
            self.assertEqual(item["selected"], [])
            self.assertEqual(item["mods"], [
                dict(id="pseudo.pseudo_total_attributes", label="총 능력치 +33", roll=33, minimum=26)])

    def test_conditional_stats_percentages_maxima_and_notes_do_not_count(self):
        item = items.parse(RING + """낮은 생명력 상태일 때 화염 저항 +30%
소환수 모든 원소 저항 +10%
번개 저항 최대치 +1%
카오스 저항 +30%
채운 홈 하나당 모든 능력치 +4
힘 10% 증가
지능 요구사항 +30
--------
메모: 힘 +100
모든 능력치 +30
냉기 저항 +25%""")
        self.assertFalse(any(m["id"].startswith("pseudo.") for m in item["mods"]))

    def test_signed_values_and_repeated_stat(self):
        item = items.parse(RING + "화염 저항 +33%\n화염 저항 +33%\n냉기 저항 -10%\n지능 -12")
        self.assertEqual([m["roll"] for m in item["mods"]], [33, 23])
