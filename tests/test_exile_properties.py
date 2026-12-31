import unittest

from exiledeck import items


BOW = "아이템 종류: 활\n아이템 희귀도: 희귀\n바람의 눈\n조잡한 활\n--------\n"


class PropertyTests(unittest.TestCase):
    def test_korean_weapon_uses_displayed_damage_and_all_sockets(self):
        item = items.parse(BOW + """퀄리티: +20% (증강)
물리 피해: 100-200 (증강)
화염 피해: 10~20 (화염)
냉기 피해: 20-30 (냉기)
번개 피해: 2-12 (번개)
카오스 피해: 2-4
초당 공격 횟수: 1.50 (증강)
--------
요구 사항: 레벨 70, 민첩 100
--------
홈: S S
--------
아이템 레벨: 82
--------
물리 피해 40% 증가 (룬)
화염 피해 10~20 추가
공격 속도 25% 증가""")
        mods = {m["id"]: (m["roll"], m["minimum"]) for m in item["mods"] if ".stat_" not in m["id"]}
        self.assertEqual(mods, {"equipment.dps": (300, 240), "equipment.pdps": (225, 180),
                                "type.ilvl": (82, 82), "equipment.total_augment_sockets": (2, 2)})
        self.assertTrue(all(item["mods"][i]["id"].startswith("explicit.") for i in item["selected"]))

    def test_grouped_damage_and_multiple_elemental_ranges(self):
        item = items.parse(BOW + """Physical Damage: 838-1\u00a0270 (augmented)
Elemental Damage: 10-20 (fire), 2-8 (cold)
Attacks per Second: 1.90 (augmented)
Sockets: S S S
Item Level: 81""")
        mods = {m["id"]: m for m in item["mods"]}
        self.assertEqual(mods["equipment.dps"]["roll"], 2040.6)
        self.assertEqual(mods["equipment.pdps"]["label"], "물리 DPS 2002.6")
        self.assertEqual(mods["equipment.total_augment_sockets"]["minimum"], 3)
        self.assertEqual(mods["type.ilvl"]["minimum"], 81)

    def test_thousands_separator_is_distinct_from_range_separator(self):
        item = items.parse(BOW + "물리 피해: 1,000-1,200 (증강)\n원소 피해: 10-20,300-1,100\n초당 공격 횟수: 1.5")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]],
                         [("equipment.dps", 2722.5), ("equipment.pdps", 1650)])

    def test_elemental_only_does_not_count_damage_twice(self):
        item = items.parse(BOW + "원소 피해: 10-20, 20-30\n화염 피해: 10-20\n초당 공격 횟수: 1.5")
        self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [("equipment.dps", 60)])

    def test_invalid_elemental_range_hides_only_total_dps(self):
        for damage in ("원소 피해: 10-20, ?", "원소 피해:", "화염 피해: ", "냉기 피해: " + "9" * 150,
                       "번개 피해: 1-10\n번개 피해: 2-20"):
            with self.subTest(damage=damage):
                item = items.parse(BOW + f"물리 피해: 10-20\n{damage}\n초당 공격 횟수: 1.5")
                self.assertEqual([(m["id"], m["roll"]) for m in item["mods"]], [("equipment.pdps", 22.5)])

    def test_missing_or_invalid_properties_and_notes_are_ignored(self):
        for body in ("물리 피해: 10-20\n아이템 레벨: 0\n홈: S ?",
                     "홈: S---S\n아이템 레벨: 80\n아이템 레벨: 81",
                     "물리 피해: 15-10\n초당 공격 횟수: 1.4\n아이템 레벨: 80x",
                     "메모: 복사된 텍스트\n홈: S S\n아이템 레벨: 82\n물리 피해: 5-8\n초당 공격 횟수: 1"):
            self.assertEqual(items.parse(BOW + body)["mods"], [])

    def test_only_cut_gems_with_explicit_sockets_have_a_socket_filter(self):
        gem = "아이템 희귀도: 젬\n가스 화살\n--------\n레벨: 15\n"
        for text in ("보조 홈: 3", "홈: S S S", "Support Sockets: 3", "Sockets: G-R-B"):
            item = items.parse(gem + text)
            self.assertEqual(item["selected"], [])
            self.assertEqual(item["mods"], [dict(id="misc.gem_sockets", label="젬 소켓 3개", roll=3, minimum=3)])
        self.assertEqual(items.parse(gem)["mods"], [])
        self.assertEqual(items.parse(gem.replace("가스 화살", "미가공 스킬 젬") + "홈: 2")["mods"], [])

    def test_gem_level_quality_and_sockets_are_independent_of_requirements(self):
        gem = "아이템 희귀도: 젬\n치명타 시 시전\n--------\n"
        item = items.parse(gem + "레벨: 19 (최대)\n퀄리티: +20% (증강)\n--------\n요구 사항: 레벨 84\n--------\n홈: G G G G G ")
        self.assertEqual((item["level"], item["quality"], item["mods"][0]["roll"]), (19, 20, 5))
        for values in ("레벨: 16x\n퀄리티: +15.7%", "젬 레벨: ,\n퀄리티: 1,5%", "Requires:\nLevel: 84"):
            with self.subTest(values=values):
                item = items.parse(gem + values)
                self.assertEqual((item["level"], item["quality"]), (None, None))

    def test_grouped_stack_size_still_uses_current_count(self):
        for count in ("1,234", "1\u00a0234"):
            item = items.parse(f"화폐\n신성한 오브\n--------\n중첩 개수: {count}/5,000")
            self.assertEqual(item["stack"], 1234)
