import json
import unittest

from exiledeck import items, trade

RING = "희귀\n테스트 반지\n황금 반지\n--------\n"


class TotalTests(unittest.TestCase):
    def test_whole_decimal_roll_keeps_its_display_precision(self):
        for value, step, lower in (("1.0", .1, .8), ("2.00", .01, 1.6), ("0.5", .01, .4)):
            item = items.parse(RING + f"1초마다 생명력 {value} 재생")
            self.assertEqual(item["mods"][0]["step"], step)
            q = json.loads(trade.query(item, [0], "kakao"))["query"]
            self.assertEqual(q["stats"][0]["filters"][0]["value"], {"min": lower})

    def test_same_stat_different_sources_have_distinct_labels_and_filters(self):
        item = items.parse(RING + "화염 저항 +12%\n화염 저항 +12% (고정)\n화염 저항 +12% (rune)")
        self.assertEqual([m["label"] for m in item["mods"]],
                         ["화염 저항 +12%", "화염 저항 +12% (고정)", "화염 저항 +12% (룬)", "총 원소 저항 +36%"])
        query = json.loads(trade.query(item, [1, 2], "kakao"))["query"]
        self.assertEqual([m["id"] for m in query["stats"][0]["filters"]],
                         ["implicit.stat_3372524247", "rune.stat_3372524247"])
        self.assertEqual(item["selected"], [0])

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

    def test_unscalable_value_suffix_preserves_fractured_stat(self):
        item = items.parse(RING + "힘 +10 (분열된) — 변경이 불가능한 값")
        self.assertEqual([m["id"] for m in item["mods"]],
                         ["fractured.stat_4080418644", "pseudo.pseudo_total_attributes"])
        self.assertEqual(item["mods"][-1]["roll"], 10)

    def test_grouped_affix_rolls_preserve_ranges_and_signs(self):
        item = items.parse(RING + "생명력 최대치 +1\u202f234(1,200-1,250)\n화염 피해 500~1,100 추가\n마나 최대치 +1,23")
        self.assertEqual([m["roll"] for m in item["mods"]], [1234, 800])
        self.assertEqual(item["selected"], [0, 1])

    def test_signed_ranges_do_not_hide_penalties_or_change_rolls(self):
        item = items.parse(RING + "화염 저항 +33(+31–+35)% (고정)  \n냉기 저항 -10(-15~-5)%\n"
                           "민첩 +11\n힘 -3(-7--1)\n지능 +-6\n공격 시 번개 피해 #~12 추가")
        self.assertEqual([m["roll"] for m in item["mods"]], [33, 11, 23, 8])
        self.assertEqual(item["mods"][0]["id"], "implicit.stat_3372524247")

    def test_unrecognized_tag_cannot_supply_part_of_stat_id(self):
        item = items.parse(RING + "저항 +30% (explicit 화염)\n최대치 +100 (explicit 생명력)")
        self.assertEqual(item["mods"], [])

    def test_crafted_stats_are_optional_and_count_once_per_key(self):
        item = items.parse(RING + """화염 저항 +20%
화염 저항 +8% (제작된)
화염 저항 +8% (crafted)
냉기 저항 +9% (제작된)
번개 저항 +10% (제작된)
모든 원소 저항 +5% (제작된)
힘 +3 (제작된)
지능 +4 (제작된)
민첩 +5 (제작된)
모든 능력치 +6 (제작된)""")
        self.assertEqual(item["selected"], [0])
        self.assertEqual([m["roll"] for m in item["mods"]], [20, 8, 9, 10, 3, 4, 5, 6, 47, 30])
        self.assertTrue(all(m["id"].startswith("crafted.") for m in item["mods"][1:8]))
        self.assertEqual(item["mods"][1]["label"], "화염 저항 +8% (제작된)")
        for market in ("global", "kakao"):
            q = json.loads(trade.query(item, [1], market))["query"]
            self.assertEqual(q["stats"][0]["filters"], [{"id": "crafted.stat_3372524247", "value": {"min": 6}}])

    def test_literal_numbers_signs_and_percent_range(self):
        item = items.parse(RING + """주문의 투사체 연쇄 +2회
최근 4초 이내 플레이어의 명중으로 제거된 타락한 피 10당 1초마다 생명력 25 재생
생명력 최대치의 3%-7%와 동일한 물리 가시 피해 획득
최대 화염 주입 -1
기본 에너지 보호막 재충전 지연 -2초""")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [
            ("explicit.stat_1517628125", 2),
            ("explicit.stat_453218056", 25),
            ("explicit.stat_2163764037", 5)])
