"""Options that share one Korean text across several trade IDs."""
import json
import unittest

from price_check import items, trade

GLOVES = "아이템 종류: 장갑\n희귀\n시험 손길\n찢긴 장갑\n--------\n아이템 레벨: 81\n--------\n"


class VariantTests(unittest.TestCase):
    def test_local_and_global_ids_are_searched_together(self):
        item = items.parse(GLOVES + "공격 속도 12% 증가\n생명력 최대치 +120\n정확도 +300")
        self.assertEqual([m["label"] for m in item["mods"][:3]],
                         ["공격 속도 12% 증가", "생명력 최대치 +120", "정확도 +300"])
        self.assertEqual(item["selected"], [0, 1])
        self.assertNotIn("unread", item)
        for market in ("kakao", "global"):
            stats = json.loads(trade.query(item, [0, 1], market))["query"]["stats"]
            self.assertEqual(stats, [
                {"type": "and", "filters": [{"id": "explicit.stat_3299347043", "value": {"min": 96}}]},
                {"type": "count", "value": {"min": 1}, "filters": [
                    {"id": "explicit.stat_681332047", "value": {"min": 9}},
                    {"id": "explicit.stat_210067635", "value": {"min": 9}}]}])

    def test_defence_rolls_are_offered_but_not_preselected(self):
        item = items.parse(GLOVES + "방어도 40% 증가\n방어도 +30\n생명력 최대치 +120")
        self.assertEqual([m["label"] for m in item["mods"][:3]],
                         ["방어도 40% 증가", "방어도 +30", "생명력 최대치 +120"])
        self.assertEqual(item["selected"], [2])

    def test_unread_options_are_reported_without_fixed_properties(self):
        text = "요구 사항: 레벨 65\n알 수 없는 옵션 12% 증가\n생명력 최대치 +120\n(설명 4초)\n알 수 없는 옵션 3 (룬)"
        self.assertEqual(items.parse(GLOVES + text)["unread"], ["알 수 없는 옵션 12% 증가", "알 수 없는 옵션 3 (룬)"])
        # Without a class line a flask cannot be told apart from equipment.
        self.assertNotIn("unread", items.parse(GLOVES.partition("\n")[2] + text))

    def test_listing_uses_the_captured_id_for_either_variant(self):
        labels = items.catalog("listing_stats.json")
        for number in ("681332047", "210067635"):
            mod = dict(domain="explicit", hash="stat.explicit.stat_" + number, description="공격 속도 15% 증가")
            self.assertEqual(trade._details({"explicitMods": [mod]}, labels),
                             {"explicit.stat_681332047": "공격 속도 15% 증가"})

    def test_every_variant_is_an_unambiguous_list_of_ids(self):
        known = items.catalog()["mods"]
        for key, ids in items.stat_variants().items():
            self.assertNotIn(key, known)
            self.assertGreater(len(ids), 1)
            self.assertEqual(len(ids), len(set(ids)))
            self.assertTrue(all(i.isdigit() for i in ids))
