"""Offline trade response and request-limit regression cases."""
from datetime import datetime, timedelta, timezone
import unittest
import json
import ssl
from unittest.mock import Mock, patch

from price_check import economy, items, trade


class ListingTests(unittest.TestCase):
    @patch.object(trade, "_request")
    def test_seller_collapses_are_distinct_from_unusable_prices(self, request):
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n힘 +10")
        request.side_effect=[{"id":"q","result":list("abcde")},{"result":[None,
            {"id":"b","listing":{"price":None}},
            *({"id":key,"listing":{"account":{"name":"PRIVATE"},"price":{"amount":n,"currency":"chaos"}}}
              for n,key in enumerate("cde",1))]}]
        q=trade.price(ring,"Standard",[],"global",options={"collapse":True})
        self.assertEqual((q.get("collapsed"), q["excluded"]), (2,4))
        self.assertNotIn("PRIVATE",str(q))

    @patch.object(trade,"_request")
    def test_conflicting_labels_for_one_league_do_not_authorize_arbitrary_aliases(self,request):
        entries=[{"realm":"poe2","id":"Season X","text":name} for name in ("옛 시즌","새 시즌")]
        for order in (entries, entries[::-1]):
            trade.leagues.cache_clear()
            request.return_value={"result":order}
            self.assertEqual(trade.leagues("kakao"),{"Season X":"Season X"})
        request.side_effect=[{"id":"q","result":["a","b"]},{"result":[
            {"id":key,"item":{"league":name},"listing":{"price":{"currency":"chaos","amount":price}}}
            for key,name,price in (("a","새 시즌",1),("b","Season X",5))]}]
        self.assertEqual(trade._listings("kakao","Season X","{}")["groups"][0]["low"],5)

    def test_listing_signed_spacing_matches_clipboard_and_preserves_penalties(self):
        labels = items.catalog("listing_stats.json")
        for first,second in (("화염 저항 ＋ ２０ ％","냉기 저항 − 5 %"),
                             ("+ 20 % to Fire Resistance","− 5 % to Cold Resistance")):
            mods = [dict(domain="explicit",hash="stat.explicit.stat_"+n,description=desc)
                    for n,desc in (("3372524247",first),("4220027924",second))]
            details = trade._details({"explicitMods":mods},labels)
            self.assertEqual(details.get("pseudo.pseudo_total_elemental_resistance"),"총 원소 저항 +15% (확인분)")
            mods[1]["description"]="냉기 저항 + -5%"
            self.assertNotIn("pseudo.pseudo_total_elemental_resistance",trade._details({"explicitMods":mods},labels))

    @patch.object(trade, "_request")
    def test_detail_limit_keeps_selected_fractured_resistance(self,request):
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n냉기 저항 +5% (분열)")
        labels = items.catalog("listing_stats.json")
        listing = {}
        for kind in ("explicit","implicit","rune","fractured"):
            listing[kind+"Mods"] = [
                dict(domain=kind,hash=f"stat.{kind}.stat_{key}",description=entry[0].replace("#","5"))
                for key,entry in labels.items() if kind in entry[2] and
                entry[0] in ("냉기 저항 #%","번개 저항 #%","힘 #","민첩 #","지능 #")]
        request.side_effect=[{"id":"q","result":["a"]},{"result":[
            {"id":"a","item":listing,"listing":{"price":{"amount":1,"currency":"chaos"}}}]}]
        details=trade.price(ring,"Standard",[0],"kakao")["rows"][0]["details"]
        self.assertEqual(len(details),16)
        self.assertIn("fractured.stat_4220027924",details)
        self.assertIn("pseudo.pseudo_total_elemental_resistance",details)

    @patch.object(trade,"_request")
    def test_currency_filter_does_not_hide_conflicting_duplicate(self,request):
        ring=items.parse("희귀\n시험\n황금 반지\n--------\n힘 +10")
        for market in ("global","kakao"):
            rows=[{"id":key,"listing":{"price":{"amount":amount,"currency":currency}}}
                  for key,amount,currency in (("a",1,"chaos"),("a",2,"divine"),("b",7,"chaos"))]
            request.side_effect=[{"id":"q","result":["a","b"]},{"result":rows if market=="global" else rows[::-1]}]
            with self.subTest(market=market):
                data=trade.price(ring,"Standard",[],market,options={"currency":"chaos"})
                self.assertEqual([r["amount"] for r in data["rows"]],[7])

    @patch.object(trade, "_request")
    def test_magic_affixes_only_match_the_requested_base(self, request):
        ring = items.parse("마법\n황금 반지\n--------\n힘 +12")
        for market, lines in (("global", ["Iron Ring", "Gold Rings", "Wise Gold Ring of Heat"]),
                              ("kakao", ["철 반지", "황금 반지갑", "힘의 황금 반지"])):
            request.side_effect = [{"id":"q","result":list("abc")},{"result":[
                {"id":key,"item":{"typeLine":line},"listing":{"price":{"currency":"chaos","amount":n}}}
                for n,(key,line) in enumerate(zip("abc",lines),1)]}]
            with self.subTest(market=market):
                self.assertEqual(trade.price(ring,"Standard",[],market)["groups"][0]["low"],3)

    @patch.object(trade,"time",return_value=1735693200)
    @patch.object(trade,"_request")
    def test_future_price_cannot_win_a_recent_period(self,request,now):
        request.side_effect=[{"id":"q","result":["a","b"]},{"result":[
            {"id":key,"listing":{"indexed":stamp,"account":{"name":"same"},
                                 "price":{"amount":value,"currency":"chaos"}}}
            for key,value,stamp in (("a",1,"2025-01-02T01:00:00Z"),("b",5,"2025-01-01T01:00:00Z"))]}]
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n아이템 레벨: 78")
        data=trade.price(ring,"Standard",[],"global",options={"period":"1hour","collapse":True})
        self.assertEqual(data["groups"][0]["low"],5)

    def setUp(self):
        self.enterContext(patch.object(trade, "_guard", trade.TradeLimits()))
        trade._WAIT.clear()
        trade.leagues.cache_clear()
        self.addCleanup(trade.leagues.cache_clear)
        trade._listings.cache_clear()
        self.addCleanup(trade._WAIT.clear)
        self.addCleanup(trade._listings.cache_clear)
        self.clock = self.enterContext(patch.object(trade, "monotonic", return_value=100.0))

    @patch.object(trade,"_request")
    def test_gold_cap_is_opt_in_and_combines_with_existing_filters(self, request):
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n생명력 최대치 +50")
        for bad in (None, True, 0, -1, 1.1, "5000", [], 1000001):
            with self.assertRaisesRegex(ValueError, "수수료"):
                trade.price(ring, "Standard", [], "kakao", options={"feeMax":bad})
        request.assert_not_called()
        request.return_value = {"result":[]}
        trade.price(ring, "Standard", [0], "kakao", options={"feeMax":5000,"currency":"divine"})
        q=json.loads(request.call_args.args[2])["query"]
        self.assertEqual(q["filters"]["trade_filters"]["filters"],
                         {"price":{"option":"divine"}, "fee":{"min":1,"max":5000}})
        self.assertEqual(q["stats"][0]["filters"][0]["value"], {"min":40})

    @patch.object(trade,"_request")
    def test_fee_check_precedes_collapse_and_excludes_unknown_or_changed_fees(self, request):
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n생명력 최대치 +50")
        rows = [{"id":key, "listing":{"price":{"currency":"chaos","amount":ord(key)-96},
                 "account":{"name":owner},"fee":fee}} for key,owner,fee in
                [("a","A",5001),("b","B",None),("c","C",0),("d","D",200),("d","D",210),
                 ("e","A",5000),("f","F",1)]]
        request.side_effect = [{"id":"q","result":list("abcdef")},{"result":rows}]
        q = trade.price(ring,"Standard",[],"global",options={"feeMax":5000,"collapse":True})
        self.assertEqual(q["excluded"],4)
        self.assertEqual([r["fee"] for r in q["rows"]],[5000,1])
        self.assertEqual(q["groups"][0]["low"],5)

    @patch.object(trade,"_request")
    def test_offline_currency_caps_do_not_share_cache_or_constrain_estimates(self, request):
        orb = items.parse("화폐\n신성한 오브\n--------\n중첩 개수: 3/10")
        request.return_value = {"result":[]}
        for cap in (1000, 5000, 5000):
            trade.price(orb, "Standard", [], "global", broader=True, options={"feeMax":cap})
            self.clock.return_value += 4
        self.assertEqual(request.call_count, 2)
        last = json.loads(request.call_args.args[2])["query"]
        self.assertEqual(last["status"]["option"], "any")
        self.assertEqual(last["filters"]["trade_filters"]["filters"]["fee"], {"min":1,"max":5000})
        with self.assertRaisesRegex(ValueError, "공식 매물"):
            trade.price(orb, "Standard", [], "global", estimate=True, options={"feeMax":1000})

    @patch.object(trade,"_request")
    def test_price_cache_only_reuses_equivalent_server_filters(self,request):
        obj=items.parse("젬\n가스 화살\n--------\n젬 레벨: 18")
        request.return_value={"result":[]}
        for options in (None,{"currency":"any","period":"any","collapse":False},
                        {"currency":"divine","period":"1week"},{"period":"1week","currency":"divine"},
                        {"currency":"divine","period":"1week","collapse":True},{"currency":"chaos"}):
            self.clock.return_value+=4
            trade.price(obj,"Standard",[],"global",options=options)
        self.assertEqual(request.call_count,4)
        for call in request.call_args_list:
            self.assertEqual(json.loads(call.args[2])["query"]["filters"]["misc_filters"]["filters"]["gem_level"]["min"],18)

    @patch.object(trade, "_request")
    def test_unique_picker_uses_the_captured_base_and_only_local_candidates(self, request):
        item = items.parse("고유\n황금 반지\n--------\n미확인 (등급 2)\n타락\n힘 +20")
        self.assertEqual([c["label"] for c in item["uniqueChoices"]], ["벤토의 도박","앤드바리우스","페란두스 봉인"])
        self.assertEqual(item["mods"], [])
        for index in (True,-1,3,0.0,"벤토의 도박",None):
            with self.assertRaisesRegex(ValueError,"후보"):
                trade.price(item,"Standard",[],"kakao",options={"uniqueIndex":index})
        request.assert_not_called()
        request.return_value = {"result":[]}
        for m, index, name, base in (("kakao",0,"벤토의 도박","황금 반지"), ("global",1,"Andvarius","Gold Ring")):
            opts = {"uniqueIndex":index, "currency":"divine"}
            trade.price(item,"Standard",[],m,options=opts)
            q = json.loads(request.call_args.args[2])["query"]
            self.assertEqual((q["name"],q["type"]),(name,base))
            self.assertEqual(q["filters"]["misc_filters"]["filters"]["identified"],{"option":"true"})
            self.assertEqual(q["filters"]["misc_filters"]["filters"]["corrupted"],{"option":"true"})
            self.assertEqual(q["filters"]["trade_filters"]["filters"],{"price":{"option":"divine"}})
            self.assertEqual(opts["uniqueIndex"],index)
        self.assertNotIn("name",item)
        single = items.parse("고유\n팽팽한 석궁\n--------\n미확인")
        self.assertEqual(single["uniqueChoices"][0]["base"],"Tense Crossbow")
        with self.assertRaisesRegex(ValueError,"후보"):
            items.parse("고유\n가짜 기본형\n--------\n미확인")
        with self.assertRaisesRegex(ValueError,"검색 조건"):
            trade.price(items.parse("희귀\n장비\n황금 반지\n--------\n"),"Standard",[],"global",options={"uniqueIndex":0})

    @patch.object(trade, "_request")
    def test_materials_use_the_selected_official_market_and_skip_estimates(self, request):
        request.return_value = {"result":[]}
        for ko, en in (("진홍철","Crimson Iron"), ("베리시움","Verisium"), ("갉힌 턱뼈","Gnawed Jawbone")):
            item = items.parse(f"화폐\n{ko}\n--------\n중첩 개수: 3/10")
            self.assertEqual((item["stack"],item["officialOnly"]), (3,True))
            self.assertTrue(items.parse(f"일반\n{ko}\n--------\n")["officialOnly"])
            self.assertEqual(economy._resolve(en,korean=True),("TradeOnly",ko))
            for market, label in (("kakao",ko),("global",en)):
                self.clock.return_value += 4
                trade.price(item,"Standard",[],market)
                self.assertEqual(json.loads(request.call_args.args[2])["query"]["type"],label)
            self.assertNotIn("officialOnly",items.parse(f"희귀\n{ko}\n황금 반지\n--------\n"))
        self.assertIsNone(economy._resolve("가짜 베리시움"))

    @patch.object(trade,"_request")
    def test_grouped_prices_keep_each_currency_separate(self, request):
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n생명력 최대치 +50")
        for option, count in (("exalted_divine", 2), ("exalted_chaos_divine", 3)):
            self.clock.return_value += 4
            request.side_effect = [{"result": list("abcd"), "id": "q"}, {"result": [
                {"id": k, "listing": {"price": {"currency": unit, "amount": 1}}}
                for k, unit in zip("abcd", ("exalted", "divine", "chaos", "aug"))]}]
            quote = trade.price(ring, "Standard", [], "global", options={"currency": option})
            sent = json.loads(request.call_args_list[-2].args[2])["query"]
            self.assertEqual(sent["filters"]["trade_filters"]["filters"]["price"]["option"], option)
            self.assertEqual([g["currency"] for g in quote["groups"]],
                             ["엑잘티드 오브", "신성한 오브", "카오스 오브"][:count])
            self.assertEqual(quote["excluded"], 4 - count)

    @patch.object(trade,"_request")
    def test_other_currency_is_not_a_candidate_for_cheapest(self,request):
        ring=items.parse("희귀\n시험\n황금 반지\n--------\n생명력 최대치 +50")
        request.side_effect=[{"result":["a","b"],"id":"q"},{"result":[
            {"id":key,"listing":{"price":{"currency":currency,"amount":n}}}
            for key,currency,n in (("a","chaos",1),("b","divine",4))]}]
        quote=trade.price(ring,"Standard",[],"global",options={"currency":"divine"})
        self.assertEqual(quote["rows"],[{"currency":"신성한 오브","amount":4}])
        self.assertEqual(quote["excluded"],1)

    @patch.object(trade,"_request")
    def test_currency_filters_preserve_offline_and_do_not_change_estimates(self,request):
        orb=items.parse("화폐\n신성한 오브\n--------\n중첩 개수: 3/10")
        request.return_value={"result":[]}
        trade.price(orb,"Standard",[],"kakao",broader=True,options={"currency":"chaos"})
        q=json.loads(request.call_args.args[2])["query"]
        self.assertEqual(q["type"],"신성한 오브")
        self.assertEqual(q["status"],{"option":"any"})
        self.assertEqual(q["filters"]["trade_filters"]["filters"],{"price":{"option":"chaos"}})
        with self.assertRaisesRegex(ValueError,"공식 매물"):
            trade.price(orb,"Standard",[],"kakao",estimate=True,options={"currency":"chaos"})
        request.assert_called_once()

    @patch.object(trade,"_request")
    def test_advanced_filters_are_closed_and_reject_other_fields(self,request):
        bow=items.parse("희귀\n시험\n이중시위 활\n--------\n홈: S S")
        for opts in ("divine",[],{"account":"private"},{"currency":[]},{"period":"1minute"},{"collapse":1}):
            with self.subTest(opts=opts), self.assertRaisesRegex(ValueError,"검색 조건"):
                trade.price(bow,"Standard",[],"global",options=opts)
        request.assert_not_called()
        request.return_value={"result":[]}
        trade.price(bow,"Standard",[0],"global",options={"currency":"divine","period":"1day","collapse":True})
        filters=json.loads(request.call_args.args[2])["query"]["filters"]
        self.assertEqual(filters["trade_filters"]["filters"],{"price":{"option":"divine"},
                         "indexed":{"option":"1day"},"collapse":{"option":"true"}})
        self.assertEqual(filters["equipment_filters"]["filters"]["total_augment_sockets"],{"min":2})

    @patch.object(trade, "_request")
    def test_bow_relaxes_only_corruption_and_keeps_exact_results_separate(self, request):
        item = items.parse("희귀\n테스트\n이중시위 활\n--------\n생명력 최대치 +100\n타락")
        def entry(key, **fields):
            return {"id":key, "item":{"baseType":"이중시위 활","rarity":"Rare","league":"Standard",**fields},
                    "listing":{"price":{"amount":2,"currency":"greater-exalted-orb"}}}
        request.side_effect = [{"result":[],"total":0}, {"result":list("abcd"),"id":"q"},
                               {"result":[entry("a"),entry("b",corrupted=True),entry("c",rarity="Normal"),
                                          entry("d",baseType="다른 활")]}]
        self.assertEqual(trade.price(item,"Standard",[0],"kakao")["matches"],0)
        self.clock.return_value += 4
        rows = trade.price(item,"Standard",[0],"kakao",broader=True)["rows"]
        self.assertEqual([r["corrupted"] for r in rows],[False,True])
        self.assertEqual(rows[0]["currency"],"상위 엑잘티드 오브")
        self.assertEqual(trade.price(item,"Standard",[0],"kakao")["rows"],[])
        exact, wide = [json.loads(call.args[2])["query"] for call in request.call_args_list[:2]]
        self.assertEqual(exact["filters"].pop("misc_filters")["filters"],
                         {"corrupted":{"option":"true"},"twice_corrupted":{"option":"false"},"identified":{"option":"true"}})
        wide["filters"].pop("misc_filters")
        self.assertEqual(exact,wide)
        self.assertEqual(request.call_count,3)

    @patch.object(trade, "_request")
    def test_rare_flagged_gear_requires_proof_even_if_rarity_is_missing(self, request):
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n복제됨\n축성됨")
        flags = dict(mirrored=True, sanctified=True)
        fields = [{}, {"item": {"baseType": "Gold Ring", "mirrored": True}},
                  {"item": dict(flags, frameType=0)}, {"item": dict(flags, frameType=2)}]
        request.side_effect = [{"id":"q", "result":list("abcd")}, {"result":[
            dict(meta, id=k, listing={"price":{"currency":"chaos","amount":n}})
            for n,(k,meta) in enumerate(zip("abcd",fields),1)]}]
        result = trade.price(ring,"Standard",[],"global")
        self.assertEqual((result["groups"][0]["low"], result["excluded"]), (4,3))

    @patch.object(trade, "time", return_value=1735693200)
    @patch.object(trade, "_request")
    def test_period_filters_before_seller_collapse_at_exact_boundary(self, request, _time):
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n아이템 레벨: 78")
        times = ["2024-12-31T23:59:59Z", None, "2025-01-01T09:00:00+09:00"]
        request.side_effect = [{"id":"q","result":list("abc")},{"result":[
            {"id":k,"listing":{"indexed":stamp,"account":{"name":"one"},"price":{"amount":n,"currency":"chaos"}}}
            for n,(k,stamp) in enumerate(zip("abc",times),1)]}]
        result = trade.price(ring,"Standard",[],"global",options={"period":"1hour","collapse":True})
        self.assertEqual((result["groups"][0]["low"], result["excluded"]), (3,2))

    @patch.object(trade, "_request")
    def test_false_special_flags_cannot_reduce_low(self, request):
        ring=items.parse("희귀\n시험\n황금 반지\n--------\nMirrored\nSanctified")
        request.side_effect=[{"id":"q","result":list("abc")},{"result":[
            {"id":key,"item":{"mirrored":mirrored,"sanctified":sanctified},
             "listing":{"price":{"amount":price,"currency":"chaos"}}}
            for key,mirrored,sanctified,price in (("a",True,False,1),("b",False,True,2),("c",True,True,7))]}]
        result=trade.price(ring,"Standard",[],"global",broader=True)
        self.assertEqual((result["groups"][0]["low"],result["excluded"]),(7,2))

    def test_broadening_never_drops_mirror_or_sanctification_filters(self):
        gear=items.parse("희귀\n테스트\n황금 반지\n--------\n복제됨\n축성됨\n타락")
        for market in ("global","kakao"):
            for wide in (True,False):
                q=json.loads(trade.query(gear,[],market,broader=wide))["query"]
                misc=q["filters"]["misc_filters"]["filters"]
                self.assertEqual(misc["mirrored"],{"option":"true"})
                self.assertEqual(misc["sanctified"],{"option":"true"})
                self.assertEqual("corrupted" in misc, not wide)

    def test_double_corruption_is_distinct_until_manually_relaxed(self):
        for market, marker in (("kakao","두 번 타락"), ("global","Twice Corrupted")):
            item = items.parse("희귀\n테스트\n황금 반지\n--------\n"+marker)
            filters = json.loads(trade.query(item, [], market))["query"]["filters"]
            self.assertEqual(filters["misc_filters"]["filters"]["twice_corrupted"], {"option":"true"})
            wide = json.loads(trade.query(item, [], market, broader=True))["query"]["filters"]
            self.assertEqual(wide["misc_filters"]["filters"], {"identified":{"option":"true"}})

    @patch.object(trade, "_request")
    def test_unidentified_bargain_does_not_change_identified_low(self, request):
        ring = items.parse("희귀\n테스트\n황금 반지\n--------\n아이템 레벨: 80")
        request.side_effect = [{"id":"q","result":["a","b"]},{"result":[
            {"id":key,"item":{"identified":flag},"listing":{"price":{"amount":price,"currency":"chaos"}}}
            for key,flag,price in (("a",False,1),("b",True,10))]}]
        self.assertEqual(trade.price(ring,"Standard",[],"kakao")["groups"][0]["low"],10)

    @patch.object(trade, "_request")
    def test_offline_runes_require_explicit_choice(self, request):
        item = items.parse("화폐\n빙하 룬\n--------\n중첩 개수: 3/10")
        request.side_effect = [{"result":[]}, {"result":["a"],"id":"q"},
                               {"result":[{"id":"a","item":{"baseType":"Glacial Rune","league":"Standard"},
                                           "listing":{"price":{"amount":99,"currency":"waystone-3"}}}]}]
        self.assertFalse(trade.price(item,"Standard",[],"global")["rows"])
        self.clock.return_value += 4
        rows = trade.price(item,"Standard",[],"global",broader=True)["rows"]
        self.assertEqual(rows,[{"currency":"경로석 (3등급)","amount":99}])
        self.assertEqual([json.loads(c.args[2])["query"]["status"]["option"]
                          for c in request.call_args_list[:2]],["available","any"])
        for bad in ("false", 1, None):
            with self.assertRaises(ValueError):
                trade.price(item,"Standard",[],"global",broader=bad)
        with self.assertRaises(ValueError):
            trade.price(item,"Standard",[],"global",broader=True,estimate=True)
        self.assertEqual(request.call_count,3)

    @patch.object(trade, "_request")
    def test_official_ids_labels_and_separate_market_cache(self, request):
        def names(label):
            return {"result": [
                {"id":"HC Season X", "text":"HC Season X", "realm":"poe2"},
                {"id":"Season X", "text":label, "realm":"poe2"},
                {"id":"Old", "text":"POE1", "realm":"pc"},
                {"id":"Private", "text":"secret", "realm":"poe2","isPrivate":True},
                {"id":"..", "text":"bad", "realm":"poe2"}, None]}
        request.side_effect = [names("새 시즌"), names("Season X"), names("다음 시즌")]
        self.assertEqual(trade.leagues("kakao"), {"Season X":"새 시즌","HC Season X":"하드코어 새 시즌"})
        self.assertEqual(trade.leagues("global")["HC Season X"], "HC Season X")
        self.assertEqual(trade.leagues("kakao")["Season X"], "새 시즌")
        self.assertEqual([c.args for c in request.call_args_list],
                         [("kakao","data/leagues"), ("global","data/leagues")])
        self.clock.return_value += 900
        self.assertEqual(trade.leagues("kakao")["Season X"], "다음 시즌")

    @patch.object(trade,"_request")
    def test_duplicate_league_translations_fall_back_to_their_own_ids(self,request):
        request.return_value={"result":[{"id":i,"text":label,"realm":"poe2"} for i,label in
            (("One","같은 시즌"),("Two","같은 시즌"),("Three","Two"),("Four","새 시즌"))]}
        self.assertEqual(trade.leagues("kakao"),{"One":"One","Two":"Two","Three":"Three","Four":"새 시즌"})

    @patch.object(trade, "_request")
    def test_official_season_uses_id_in_url_and_accepts_localized_item(self, request):
        request.side_effect = [
            {"result":[{"realm":"poe2", "id":"Season X", "text":"새 시즌"}]},
            {"result":["a","b"],"id":"query"},
            {"result":[{"id":key, "item":{"league":league},
                        "listing":{"price":{"currency":"divine","amount":amount}}}
                       for key, league, amount in [("a","새 시즌",3),("b","다른 시즌",1)]]}]
        item = {"rarity":"Rare","baseLabel":"황금 반지","corrupted":False,"mods":[]}
        result = trade.price(item,"Season X",[],"kakao")
        self.assertEqual(request.call_args_list[1].args[:2], ("kakao","search/poe2/Season%20X"))
        self.assertEqual(result["leagueLabel"], "새 시즌")
        self.assertEqual([r["amount"] for r in result["rows"]], [3])

    @patch.object(trade, "_request")
    def test_league_failure_does_not_switch_hosts_or_ignore_cooldown(self, request):
        trade._guard.budgets["kakao.data"] = (115, {})
        with self.assertRaises(economy.RetryLater):
            trade.leagues("kakao")
        request.assert_not_called()
        self.clock.return_value = 116
        request.return_value = {"result":[]}
        with self.assertRaises(ValueError):
            trade.leagues("kakao")
        request.assert_called_once_with("kakao", "data/leagues")

    @patch.object(economy, "quote", side_effect=AssertionError("unexpected estimate"))
    @patch.object(trade, "_request")
    def test_currency_and_runes_use_only_the_selected_market_and_exact_item(self, request, ninja):
        for ko, en in [("신성한 오브", "Divine Orb"), ("빙하 룬", "Glacial Rune"),
                       ("하위 충전 룬", "Lesser Charging Rune"), ("실라스의 징표", "Mark of Silas"),
                       ("균열 파편","Breach Splinter"), ("갑각 기폭제","Carapace Catalyst"),
                       ("가속의 에센스","Essence of Haste"), ("균열석","Breachstone"), ("복제된 영토","Simulacrum"),
                       ("고대 위기 조각","Ancient Crisis Fragment"), ("1차 대재난 조각","Primary Calamity Fragment"),
                       ("액체 집착","Liquid Paranoia"), ("원기 회복의 징조","Omen of Refreshment")]:
            for market, label in [("kakao",ko), ("global",en)]:
                self.clock.return_value += 4
                item = items.parse("아이템 희귀도: 화폐\n"+ko+"\n--------\n중첩 개수: 3/10")
                entry = {"id":"ok", "item":{"baseType":label, "league":"Standard", "stackSize":7},
                         "listing":{"account":{"name":"PRIVATE"},"price":{"currency":"exalted","amount":1.5}}}
                request.side_effect = [{"result":["ok","bad","wrong"],"id":"q"}, {"result":[entry,
                    dict(entry,id="bad",item=dict(entry["item"],baseType="wrong")),
                    dict(entry,id="wrong",item=dict(entry["item"],league="Hardcore"))]}]
                quote = trade.price(item,"Standard",[],market)
                self.assertEqual(quote["rows"], [{"currency":"엑잘티드 오브","amount":1.5,"stock":7}])
                self.assertNotIn("PRIVATE", str(quote))
                start, fetch = request.call_args_list[-2:]
                self.assertEqual(start.args[:2],(market,"search/poe2/Standard"))
                self.assertEqual(json.loads(start.args[2])["query"],{"status":{"option":"available"},"type":label})
                self.assertEqual(fetch.args[0],market)
                self.assertEqual(trade.price(dict(item,stack=9),"Standard",[],market),quote)
        self.assertEqual(request.call_count,52)

    @patch.object(economy, "quote", side_effect=AssertionError("unexpected estimate"))
    @patch.object(trade, "_request")
    def test_stackable_no_fallback_or_arbitrary_search(self, request, ninja):
        item = {"rarity":"Currency","stack":4,"mods":[]}
        for name in ("PRIVATE", "분해의 수호하는 룬", "황금 반지"):
            with self.assertRaises(ValueError):
                trade.price(dict(item,label=name),"Standard",[],"global")
        request.assert_not_called()
        request.return_value = {"result":[]}
        item["label"] = "빙하 룬"
        self.assertEqual(trade.price(item,"Standard",[],"global")["rows"],[])
        request.side_effect = economy.RetryLater("조회 한도",30)
        with self.assertRaises(economy.RetryLater):
            trade.price(item,"Standard",[],"kakao")
        self.assertEqual(request.call_count,2)

    @patch.object(economy.ssl, "get_default_verify_paths")
    @patch.object(economy.Path, "is_file", return_value=True)
    @patch.object(trade, "HTTPSConnection")
    def test_decky_missing_ca_uses_system_bundle_and_verifies_host(self, connect, exists, paths):
        paths.return_value.cafile = paths.return_value.capath = None
        ctx = ssl.create_default_context()
        with patch.object(ssl, "create_default_context", return_value=ctx) as create:
            connect.return_value.request.side_effect = ssl.SSLCertVerificationError("PRIVATE")
            with self.assertRaisesRegex(ValueError, "거래소 인증서"):
                trade._request("kakao", "search/poe2/Standard", "{}")
            create.assert_called_once_with(cafile="/etc/ssl/cert.pem")
            connect.assert_called_once_with("poe.kakaogames.com", timeout=10, context=ctx)
            self.assertTrue(ctx.check_hostname)
            self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
            for filename in ("/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"):
                with patch.object(economy.Path, "is_file", lambda p: p.as_posix() == filename):
                    self.assertIs(economy.tls_options()["context"], ctx)
                    create.assert_called_with(cafile=filename)
            paths.return_value.capath = "/etc/ssl/certs"
            self.assertEqual(economy.tls_options(), {})

    @patch.object(trade, "_request")
    def test_details_use_displayed_rolls_and_only_catalog_text(self, request):
        life = "explicit.stat_3299347043"
        for market, desc in (("kakao", "생명력 최대치 +188"), ("global", "+188 to maximum Life")):
            item = {"ilvl": 65, "name": "PRIVATE", "note": "PRIVATE",
                    "extended": {"ar": 368},
                    "properties": [{"name": "[Armour|방어도]", "values": [["307", 1]]}],
                    "explicitMods": [
                        {"domain": "explicit", "hash": "stat." + life, "description": desc,
                         "mods": [{"tier": "P4", "magnitudes": [{"min": "160", "max": "179"}]}, {"tier": "P6"}]},
                        {"domain": "explicit", "hash": "stat.explicit.stat_4067062424",
                         "description": "Adds 8-14 [Cold|Cold] Damage to Attacks",
                         "mods": [{"tier": "P6", "name": "PRIVATE"}]}]}
            listing = {"account": {"name": "PRIVATE"}, "price": {"currency": "chaos", "amount": 3}}
            request.side_effect = [{"id": "q", "result": ["a"]},
                                   {"result": [{"id": "a", "listing": listing, "item": item}]}]
            quote = trade._listings(market, "Standard", "{}")
            self.assertEqual(quote["rows"][0]["details"], {
                life: "생명력 최대치 188", "type.ilvl": "아이템 레벨 65", "equipment.ar": "방어도 307",
                "explicit.stat_4067062424": "공격 시 냉기 피해 8~14 추가 · P6"})
            self.assertNotIn("PRIVATE", str(quote))
            self.assertEqual(quote, trade._listings(market, "Standard", "{}"))
        self.assertEqual(request.call_count, 4)

    def test_bow_dps_uses_all_displayed_damage_not_extended_estimates(self):
        bow = {"extended":{"dps":999}, "properties":[
            {"type":9,"name":"[Physical] Damage","values":[["25-46",1]]},
            {"type":10,"name":"Cold Damage","values":[["11-24",5]]},
            {"name":"Attacks per Second","values":[["1.20",0]]}]}
        self.assertEqual(trade._details(bow,{})["equipment.dps"],"총 DPS 63.6")
        bow["properties"][1] = {"type":10,"name":"원소 피해","values":[["10-20",4],["5-15",5]]}
        self.assertEqual(trade._details(bow,{})["equipment.edps"],"원소 DPS 30")
        bow["properties"][1]["values"].append(None)
        self.assertNotIn("equipment.dps",trade._details(bow,{}))

    @patch.object(trade, "_request")
    def test_collapse_keeps_first_in_search_order_and_separates_unknown_accounts(self, request):
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n생명력 최대치 +50")
        request.side_effect = [{"id":"q","result":list("abcd")},{"result":[
            {"id":key, "listing":{"account":{"name":seller},"price":{"amount":amount,"currency":"chaos"}}}
            for key,seller,amount in [("b","Seller",7),("a","seller ",1),("c",None,8),("d",None,9)]]}]
        q = trade.price(ring, "Standard", [], "kakao", options={"collapse":True})
        self.assertEqual([r["amount"] for r in q["rows"]], [1,8,9])
        self.assertEqual(q["excluded"], 1)
        self.assertEqual(q["groups"][0]["median"], 8)
        self.assertNotIn("Seller", str(q))

    def test_partial_seller_information_never_implies_a_majority_from_unknowns(self):
        rows = [({"currency":"카오스 오브","amount":i},seller)
                for i,seller in enumerate(("PRIVATE","PRIVATE",None,None),1)]
        self.assertNotIn("singleSellerCount",trade._summary(rows)["groups"][0])
        self.assertNotIn("sellerCount",trade._summary(rows)["groups"][0])
        result = trade._summary(rows[:3])
        self.assertEqual(result["groups"][0]["singleSellerCount"],2)
        self.assertNotIn("PRIVATE",str(result))

    def test_seller_case_and_outer_whitespace_do_not_inflate_the_distinct_count(self):
        rows = [{"id":key,"listing":{"account":{"name":seller},"price":{"currency":"divine","amount":amount}}}
                for key,seller,amount in (("a"," Example#1234",2),("b","example#1234 ",2),
                                          ("c","example#5678",8),("d","other",2**53+1))]
        result = trade._summary(trade._offers(rows,"abcd",{"Standard"}))
        group = result["groups"][0]
        self.assertEqual((group["count"],group["distinctCount"],group["distinctMedian"]),(3,2,5))
        self.assertNotIn("example", str(result).lower())

    def test_hangul_seller_not_counted_twice_after_decomposition(self):
        rows = [{"id":key,"listing":{"account":{"name":seller},"price":{"currency":"divine","amount":2}}}
                for key,seller in zip("abc",["가#1234","\u1100\u1161#1234","가#5678"])]
        result=trade._summary(trade._offers(rows,"abc",{"Standard"}))
        self.assertEqual(result["groups"][0]["distinctCount"],2)
        self.assertEqual(result["groups"][0]["sellerCount"],2)
        self.assertNotIn("#",str(result))

    def test_optional_listing_flags_require_consistent_boolean_values(self):
        def offer(key,m,s):
            return {"id":key,"item":{"mirrored":m,"sanctified":s},
                    "listing":{"price":{"amount":1,"currency":"chaos"}}}
        entries=[offer("a",True,True),offer("a",False,True),offer("b",True,"1")]
        (a,_),(b,_)=trade._offers(entries,"ab",{"Standard"})
        self.assertTrue(a["sanctified"])
        self.assertNotIn("mirrored",a)
        self.assertTrue(b["mirrored"])
        self.assertNotIn("sanctified",b)

    def test_missing_base_rejects_a_conflicting_type_line_but_allows_magic_affixes(self):
        entries = [{"id":key, "item":{"typeLine":line},
                    "listing":{"price":{"currency":"chaos","amount":amount}}}
                   for key,line,amount in [("a","Iron Ring",1),("b","Gold Ring",4),("c","Gold Ring of Heat",3)]]
        def amounts(rows, rarity):
            gear = ("Gold Ring", rarity, None, False, False, (), (), (), None)
            return [p["amount"] for p,_ in trade._offers(rows, "abc", {"Standard"}, gear=gear)]
        self.assertEqual(amounts(entries[:2], "Rare"), [4])
        self.assertEqual(amounts(entries[2:], "Magic"), [3])

    def test_gold_fee_is_separate_from_the_asking_currency(self):
        def entry(key,fee):
            return {"id":key,"listing":{"fee":fee,"price":{"amount":3,"currency":"chaos"}}}
        rows=[entry(k,f) for k,f in zip("abcdefggh",[0,4815,True,-1,1.5,"private",7,6,2**53])]
        result=trade._summary(trade._offers(rows,"abcdefgh",{"Standard"}))
        self.assertEqual([r.get("fee") for r in result["rows"]],[0,4815,None,None,None,None,None,None])
        self.assertEqual(result["groups"][0]["median"],3)
        self.assertNotIn("private",str(result))

    def test_only_known_asking_terms_survive_and_conflicting_flags_are_removed(self):
        def row(key,kind):
            return {"id":key,"listing":{"price":{"type":kind,"currency":"chaos","amount":2}}}
        rows = trade._offers([row("a","~price"),row("b","~b/o"),row("c","private"),
                              row("d","~price"),row("d","~b/o")],list("abcd"),{"Standard"})
        self.assertEqual([r.get("priceType") for r,_ in rows], ["~price","~b/o",None,None])

    @patch.object(trade, "_request")
    def test_socket_minimum_uses_manual_threshold_not_own_socket_count(self, request):
        bow = items.parse("희귀\n테스트\n이중시위 활\n--------\n홈: S S S")
        request.side_effect = [{"result":list("abcdef"),"id":"q"},{"result":[
            {"id":key,"item":{"sockets":[{"type":"rune"}]*n},
             "listing":{"price":{"amount":n,"currency":"chaos"}}}
            for n,key in enumerate("abc",1)] + [
            {"id":key,"item":{"sockets":sockets},"listing":{"price":{"amount":1,"currency":"chaos"}}}
            for key,sockets in zip("def",([None]*2,[{"type":"gem"}]*2,[{"type":"rune"}]*7))]}]
        self.assertEqual([row["amount"] for row in trade.price(bow,"Standard",[0],"global",[2])["rows"]],[2,3])

    @patch.object(trade,"_request")
    def test_selected_item_level_is_not_a_gem_level_and_invalid_sockets_do_not_count(self,request):
        bow=items.parse("희귀\n시험\n이중시위 활\n--------\n홈: S S\n아이템 레벨: 82")
        request.side_effect=[{"id":"q","result":list("abcd")},{"result":[
            {"id":key,"item":{"ilvl":level,"sockets":sockets},
             "listing":{"price":{"amount":price,"currency":"chaos"}}}
            for key,level,sockets,price in (("a",71,[],1),("b",72,"SS",2),("c",True,[],3),
                                           ("d",74,[{"type":"rune"}],4))]}]
        result=trade.price(bow,"Standard",[1,0],"global",[1,72])
        self.assertEqual([r["amount"] for r in result["rows"]],[4])

    @patch.object(trade,"_request")
    def test_item_level_filter_verifies_the_level_shown_in_listing_details(self, request):
        ring = items.parse("아이템 종류: 반지\n희귀\n시험\n황금 반지\n--------\n아이템 레벨: 86")
        def prop(value, name="Item Level"):
            return {"name": name, "values": [[str(value), 0]]}
        metadata = [
            None, {}, {"properties": [prop(81)]}, {"ilvl": 86, "properties": [prop(84, "아이템 레벨")]},
            {"ilvl": True, "properties": [prop(84)]}, {"ilvl": 86, "properties": [{"name":"Item Level"}]},
            {"properties": [prop(84), prop(85)]}, {"properties": [prop(82, "아이템 레벨")]},
            {"ilvl": 84, "properties": [prop(84)]}, {"ilvl": 86},
        ]
        rows = [{"id": str(n), **({} if meta is None else {"item": meta}),
                 "listing": {"price": {"amount": n, "currency": "chaos"}}}
                for n, meta in enumerate(metadata, 1)]
        for market in ("global", "kakao"):
            for selected, minimums, expected in (([0], None, [8, 9, 10]), ([0], [86], [10]), ([], None, list(range(1, 11)))):
                self.clock.return_value += 4
                request.side_effect = [{"id": "q", "result": [r["id"] for r in rows]}, {"result": rows}]
                result = trade.price(ring, "Standard", selected, market, minimums)
                self.assertEqual([r["amount"] for r in result["rows"]], expected)
                self.assertEqual(result["groups"][0]["low"], expected[0])
                if selected:
                    self.assertEqual([r["details"]["type.ilvl"] for r in result["rows"]],
                                     ["아이템 레벨 82", "아이템 레벨 84", "아이템 레벨 86"][-len(expected):])

    @patch.object(trade,"_request")
    def test_equipment_quality_minimum_uses_adjusted_threshold(self,request):
        bow=items.parse("희귀\n시험\n이중시위 활\n--------\n퀄리티: +20%")
        request.side_effect=[{"id":"q","result":list("abc")},{"result":[
            {"id":key,"item":{"properties":[{"name":"Quality","values":[[f"+{q}%",0]]}]},
             "listing":{"price":{"amount":q+1,"currency":"chaos"}}}
            for key,q in zip("abc",[0,14,15])]}]
        self.assertEqual(trade.price(bow,"Standard",[0],"global",[15])["groups"][0]["low"],16)

    @patch.object(trade, "_request")
    def test_missing_quality_or_sockets_cannot_set_filtered_prices(self, request):
        bow = items.parse("희귀\n시험\n이중시위 활\n--------\n퀄리티: +20%\n홈: S S")
        sockets = {"sockets": [{"type": "rune"}] * 2}
        for market, label in (("kakao", "퀄리티"), ("global", "Quality")):
            prop = {"name": label, "values": [["+20%", 0]]}
            quality = {"properties": [prop]}
            meta = [None, {}, sockets, quality, {**sockets, "properties": [prop, {"name": label}]},
                    {**sockets, **quality}]
            rows = [{"id": str(n), **({"item": item} if item is not None else {}),
                     "listing": {"price": {"amount": n, "currency": "chaos"}}}
                    for n, item in enumerate(meta, 1)]
            for selected, prices in (([0], [3, 5, 6]), ([1], [4, 6]), ([0, 1], [6]), ([], [1, 2, 3, 4, 5, 6])):
                with self.subTest(market=market, selected=selected):
                    self.clock.return_value += 4
                    request.side_effect = [{"id": "q", "result": [r["id"] for r in rows]}, {"result": rows}]
                    quote = trade.price(bow, "Standard", selected, market)
                    self.assertEqual([r["amount"] for r in quote["rows"]], prices)
                    self.assertEqual(quote["groups"][0]["low"], prices[0])

    def test_equipment_socket_comparison_includes_filled_rune_sockets(self):
        bow = {"sockets":[{"type":"rune"},{"type":"rune"}],"socketedItems":[{"socket":1}]}
        self.assertEqual(trade._details(bow,{}),{"equipment.total_augment_sockets":"소켓 2개"})
        bow["sockets"].append({"type":"gem"})
        self.assertEqual(trade._details(bow,{}),{})

    @patch.object(trade,"_request")
    def test_wrong_gem_level_or_quality_cannot_set_the_low(self, request):
        gem = items.parse("젬\n가스 화살\n--------\n레벨: 18\n퀄리티: +20%")
        request.side_effect = [{"result":list("abc"),"id":"q"},{"result":[
            {"id":key,"item":{"frameType":4,"baseType":"가스 화살","properties":[
                {"name":"젬 레벨","values":[[level,0]]},{"name":"퀄리티","values":[[quality,0]]}]},
             "listing":{"price":{"amount":price,"currency":"chaos"}}}
            for key,level,quality,price in [("a","17","20%",1),("b","18","0%",2),("c","18","20%",8)]]}]
        self.assertEqual(trade.price(gem,"Standard",[],"kakao")["groups"][0]["low"],8)

    @patch.object(trade, "_request")
    def test_missing_gem_fields_cannot_undercut_matching_prices(self, request):
        gem = items.parse("젬\n가스 화살\n--------\n레벨: 18\n퀄리티: +20%")
        for market, level, quality in (("kakao","젬 레벨","퀄리티"), ("global","Level","Quality")):
            with self.subTest(market=market):
                a = {"name":level, "values":[["18",0]]}
                b = {"name":quality, "values":[["+20%",1]]}
                rows = [{"id":str(i), "listing":{"price":{"amount":i,"currency":"chaos"}},
                         **({"item":{"frameType":4,"properties":values}} if values is not None else {})}
                        for i,values in enumerate((None, [a], [b], [a,b]), 1)]
                request.side_effect = [{"id":"q","result":[r["id"] for r in rows]}, {"result":rows}]
                quote = trade.price(gem,"Standard",[],market)
                self.assertEqual([r["amount"] for r in quote["rows"]], [4])
                self.assertEqual(quote["groups"][0]["low"], 4)

    @patch.object(trade, "_request")
    def test_non_gem_with_matching_name_is_excluded_from_cut_gem_search(self,request):
        gem=items.parse("젬\n가스 화살\n--------\n레벨: 18")
        request.side_effect=[{"id":"q","result":["a","b"]},{"result":[
            {"id":key,"item":{"baseType":"Gas Arrow","frameType":frame,
                              "properties":[{"name":"Level","values":[["18",0]]}]},
             "listing":{"price":{"amount":price,"currency":"divine"}}}
            for key,frame,price in (("a",5,1),("b",4,3))]}]
        self.assertEqual(trade.price(gem,"Standard",[],"global")["groups"][0]["low"],3)

    def test_gem_details_are_not_equipment_sockets_or_character_requirements(self):
        partial = {"properties":[{"name":"레벨","values":[["17",0]]}]}
        self.assertIsNone(trade._details(partial, {}, (18,None)))
        self.assertEqual(trade._details(partial, {}, (17,0)), {"misc.gem_level":"젬 레벨 17"})
        self.assertIsNone(trade._details({"properties":[{"name":"Quality","values":[]}]}, {}, (None,0)))
        self.assertEqual(trade._details(partial, {}, (17,None)), {"misc.gem_level":"젬 레벨 17"})
        gem = {"frameType":4, "properties":[{"name":"레벨","values":[["18",0]]},
                                            {"name":"Quality","values":[["+20%",1]]}],
               "requirements":[{"name":"레벨","values":[["72",0]]}],
               "sockets":[{"group":0,"type":"gem"},{"group":1,"type":"gem"}]}
        self.assertEqual(trade._details(gem, {}), {"misc.gem_level":"젬 레벨 18",
                         "misc.gem_sockets":"젬 소켓 2개", "type.quality":"퀄리티 20%"})
        gem["properties"].append({"name":"Level","values":[["17",0]]})
        gem["sockets"].append(None)
        self.assertEqual(trade._details(gem, {}), {"type.quality":"퀄리티 20%"})
        self.assertIsNone(trade._details(gem, {}, (18,20)))
        self.assertEqual(trade._details(gem, {}, (None,20)), {"type.quality":"퀄리티 20%"})
        gem["properties"][1]["values"] = [["?%",0]]
        self.assertIsNone(trade._details(gem, {}, (None,20)))

    def test_conflicting_or_invalid_details_never_replace_a_valid_price(self):
        mod = {"domain": "explicit", "hash": "stat.explicit.stat_3299347043"}
        invalid = {"ilvl": True, "properties": [None, {"name": "Quality", "values": [[]]}],
                   "explicitMods": [None, dict(mod, description=[]), dict(mod, description="-100 to life"),
                                    dict(mod, description="1 / 2"), dict(mod, description="PRIVATE"),
                                    dict(mod, hash="stat.explicit.stat_unknown", description="+42")]}
        def row(item):
            return {"id": "a", "item": item, "listing": {"price": {"currency": "chaos", "amount": 3}}}
        for batch in ([row(invalid)], [row({"ilvl": 70}), row({"ilvl": 80}), row({"ilvl": 70})]):
            self.assertEqual(trade._offers(batch, {"a"}, {"Standard"}),
                             [({"amount": 3, "currency": "카오스 오브"}, None)])

    @patch.object(trade, "_request")
    def test_candidate_excludes_missing_or_incomplete_identity(self, request):
        item = items.parse("고유\n황금 반지\n--------\n미확인")
        rows = [None, {"baseType":"Gold Ring"}, {"name":"Andvarius"}, {"name":"Andvarius","baseType":"Gold Ring"}]
        request.side_effect = [{"result":list("abcd"),"id":"q"},{"result":[
            {"id":k,"item":gear,"listing":{"price":{"currency":"chaos","amount":i}}}
            for i,(k,gear) in enumerate(zip("abcd",rows),1)]}]
        result = trade.price(item,"Standard",[],"global",options={"uniqueIndex":1})
        self.assertEqual((result["excluded"],result["groups"][0]["low"]),(3,4))

    @patch.object(trade, "HTTPSConnection")
    def test_rejected_filter_explains_next_step_without_exposing_or_dropping_it(self, connect):
        conn = connect.return_value
        response = conn.getresponse.return_value
        response.getheader.return_value = ""
        response.status = 400
        for reason, notice in (("Unknown item base type","기본형"),("Unknown item name","이름"),
                               ("Unknown stat","조건"),("Invalid league","리그 목록"),("Other","리그와 옵션")):
            self.clock.return_value += 70
            conn.reset_mock()
            response.read.return_value = json.dumps({"error":{"message":reason + ": private"}}).encode()
            with self.assertRaisesRegex(economy.RetryLater, notice) as err:
                trade._request("global","search/poe2/Standard","{}")
            self.assertIn("HTTP 400",err.exception.message)
            self.assertNotIn("private",err.exception.message)
            self.assertEqual(err.exception.retry_after,61)
            response.read.assert_called_once_with(8192)
            conn.request.assert_called_once()
        for bad in (b"<html>private", b"{}", b'{"error":"private"}'):
            self.assertNotIn("private",trade._rejection(bad))

    @patch.object(trade, "HTTPSConnection")
    def test_refused_league_reloads_the_list_but_other_refusals_keep_it(self, connect):
        conn = connect.return_value
        replies = []

        def reply():
            status, data = replies.pop(0)
            response = Mock(status=status)
            response.getheader.side_effect = lambda name, default="": default
            response.read.return_value = json.dumps(data).encode()
            return response

        conn.getresponse.side_effect = reply
        names = lambda *ids: (200, {"result": [{"realm": "poe2", "id": i, "text": i} for i in ids]})
        refusal = lambda text: (400, {"error": {"message": text + ": private"}})
        for market in ("global", "kakao"):
            replies.append(names("Old", "Standard"))
            self.assertIn("Old", trade.leagues(market))

        replies.append(refusal("Unknown stat"))
        with self.assertRaises(economy.RetryLater) as caught:
            trade._listings("global", "Old", "{}")
        self.assertNotIsInstance(caught.exception, trade.UnknownLeague)
        self.assertIn("Old", trade.leagues("global"))
        self.assertEqual(conn.request.call_count, 3)

        self.clock.return_value += 70
        replies.append(refusal("Unknown league"))
        with self.assertRaises(trade.UnknownLeague) as caught:
            trade._listings("global", "Old", "{}")
        self.assertIsInstance(caught.exception, economy.RetryLater)
        self.assertEqual(caught.exception.retry_after, 61)
        self.assertNotIn("private", str(caught.exception))

        replies.append(names("New", "Standard"))
        self.assertEqual(list(trade.leagues("global")), ["New", "Standard"])
        self.assertIn("Old", trade.leagues("kakao"))  # The other market was not refused.
        self.assertEqual(conn.request.call_count, 5)
        # The new list must not bypass the wait after the refusal.
        with self.assertRaises(economy.RetryLater) as caught:
            trade._listings("global", "New", "{}")
        self.assertNotIsInstance(caught.exception, trade.UnknownLeague)
        self.clock.return_value += 62
        with self.assertRaises(trade.UnknownLeague):
            trade._listings("global", "Old", "{}")
        self.assertEqual(conn.request.call_count, 5)

    @patch.object(trade, "HTTPSConnection")
    def test_ended_league_offers_leave_the_cache_without_touching_others(self, connect):
        conn = connect.return_value
        replies = []

        def reply():
            status, data = replies.pop(0)
            response = Mock(status=status)
            response.getheader.side_effect = lambda name, default="": default
            response.read.return_value = json.dumps(data).encode()
            return response

        conn.getresponse.side_effect = reply
        names = lambda *ids: (200, {"result": [{"realm": "poe2", "id": i, "text": i} for i in ids]})

        def offer(market, league, amount, body="{}"):
            self.clock.return_value += 4
            replies.extend([(200, {"id": "q", "result": ["a"], "total": 1}),
                            (200, {"result": [{"id": "a", "listing": {"price": {"amount": amount, "currency": "chaos"}}}]})])
            return trade._listings(market, league, body)

        def cached(market, league, body="{}"):
            count = conn.request.call_count
            amount = trade._listings(market, league, body)["rows"][0]["amount"]
            self.assertEqual(conn.request.call_count, count)
            return amount

        def fill():
            trade.leagues.cache_clear()
            trade._listings.cache_clear()
            replies.clear()
            self.clock.return_value += 100
            for market, amount in (("global", 999), ("kakao", 5)):
                replies.append(names("Old", "Standard"))
                offer(market, "Old", amount)
            offer("global", "Standard", 7)
            self.clock.return_value += 4

        def others_remain():
            self.assertEqual((cached("kakao", "Old"), cached("global", "Standard")), (5, 7))

        for refused in (True, False):
            with self.subTest(refused=refused):
                fill()
                if refused:
                    # The server refuses another search of the same league.
                    replies.append((400, {"error": {"message": "Unknown league"}}))
                    with self.assertRaises(trade.LeagueRejected):
                        trade._listings("global", "Old", '{"b":1}')
                    others_remain()
                    self.clock.return_value += 62
                    others_remain()
                else:
                    # A refreshed list no longer has the league.
                    trade.leagues.cache_clear()
                replies.append(names("New", "Standard"))
                trade.leagues("global")
                count = conn.request.call_count
                with self.assertRaises(trade.UnknownLeague):
                    trade._listings("global", "Old", "{}")
                self.assertEqual(conn.request.call_count, count)
                others_remain()

        # An expired list or a failed refresh says nothing about the league.
        fill()
        trade.leagues.cache_clear()
        replies.append((404, {}))
        with self.assertRaises(ValueError):
            trade.leagues("global")
        self.assertEqual(cached("global", "Old"), 999)
        others_remain()

    @patch.object(trade, "HTTPSConnection")
    def test_limited_league_list_keeps_offers_and_is_not_requested_again(self, connect):
        conn = connect.return_value

        def reply(status, data, **headers):
            response = Mock(status=status)
            response.getheader.side_effect = lambda name, default="": headers.get(name.replace("-", "_"), default)
            response.read.return_value = json.dumps(data).encode()
            return response

        conn.getresponse.side_effect = [
            reply(200, {"id": "q", "result": ["a"], "total": 1}),
            reply(200, {"result": [{"id": "a", "listing": {"price": {"amount": 7, "currency": "chaos"}}}]}),
            reply(429, {}, Retry_After="60"), reply(200, {"result": [{"realm": "poe2", "id": "New", "text": "New"}]})]
        trade._listings("global", "Standard", "{}")
        self.clock.return_value += 4
        for waited in (0, 20):
            self.clock.return_value += waited
            with self.assertRaises(economy.RetryLater) as caught:
                trade.leagues("global")
            self.assertGreaterEqual(caught.exception.retry_after, 60 - waited)
            self.assertEqual(trade._listings("global", "Standard", "{}")["rows"][0]["amount"], 7)
            self.assertEqual(conn.request.call_count, 3)
        self.clock.return_value += 60
        self.assertEqual(list(trade.leagues("global")), ["New"])

    def test_conflicting_copies_of_one_listing_drop_it_in_any_order(self):
        def entry(key, amount, **item):
            return {"id": key, "item": item, "listing": {"price": {"amount": amount, "currency": "chaos"}}}

        orb = dict(baseType="Divine Orb", stackSize=1)
        ring = dict(baseType="Gold Ring", rarity="Rare")
        gear = ("Gold Ring", "Rare", None, False, False, None, (), (), None)
        for name, good, bad, options in (
            ("league", {**orb, "league": "Standard"}, {**orb, "league": "Hardcore"}, {"stack_type": "Divine Orb"}),
            ("item", {**orb, "league": "Standard"}, {**orb, "league": "Standard", "baseType": "Chaos Orb"}, {"stack_type": "Divine Orb"}),
            ("gear league", {**ring, "league": "Standard"}, {**ring, "league": "Hardcore"}, {"gear": gear}),
            ("corruption", ring, {**ring, "corrupted": True}, {"gear": gear}),
            ("identified", ring, {**ring, "identified": False}, {"gear": gear}),
        ):
            rows = [entry("x", 1, **good), entry("x", 100, **bad)]
            for order in (rows, rows[::-1]):
                with self.subTest(name=name, first=order[0]["listing"]["price"]["amount"]):
                    offers = trade._offers([*order, entry("y", 3, **good)], {"x": None, "y": None}, {"Standard"}, **options)
                    self.assertEqual([row["amount"] for row, _ in offers], [3])
                    with self.assertRaises(ValueError):
                        trade._offers(order, {"x": None}, {"Standard"}, **options)

    def test_unreadable_copy_drops_its_listing_in_any_order(self):
        def entry(key, amount=1, **changes):
            return {"id": key, "item": {"league": "Standard", "baseType": "Divine Orb", "stackSize": 2},
                    "listing": {"price": {"currency": "chaos", "amount": amount}}, **changes}

        item = entry("x")["item"]
        for name, bad in (("stock", entry("x", 100, item={**item, "stackSize": 0})),
                          ("amount", entry("x", 0)), ("price", entry("x", listing={"price": "?"})),
                          ("listing", entry("x", listing=None))):
            for order in ([entry("x"), bad], [bad, entry("x")]):
                with self.subTest(name=name, first=order[0] is bad):
                    offers = trade._offers([*order, entry("y", 3)], {"x": None, "y": None}, {"Standard"}, "Divine Orb")
                    self.assertEqual([row["amount"] for row, _ in offers], [3])
        # A sold copy and a row without a known ID say nothing about other listings.
        for other in (None, entry("x", listing={"price": None}), entry("z", 9), {"id": ["x"]}):
            offers = trade._offers([entry("x"), other], {"x": None}, {"Standard"}, "Divine Orb")
            self.assertEqual([row["amount"] for row, _ in offers], [1])

    @patch.object(trade, "_request")
    def test_oversized_details_are_refused_and_not_cached(self, request):
        ids = [str(n) for n in range(10)]
        rows = [{"id": n, "listing": {"price": {"currency": "chaos", "amount": int(n) + 1}}} for n in ids]
        conflict = {"id": "0", "listing": {"price": {"currency": "chaos", "amount": 100}}}
        search = {"id": "q", "result": ids}
        request.side_effect = [search, {"result": [*rows, conflict]}, search, {"result": [conflict, *rows[::-1]]},
                               search, {"result": rows}]
        for _ in range(2):
            with self.assertRaisesRegex(ValueError, "해석하지 못했습니다"):
                trade._listings("global", "Standard", "{}")
            self.clock.return_value += 4
        self.assertEqual([r["amount"] for r in trade._listings("global", "Standard", "{}")["rows"]], list(range(1, 11)))
        self.assertEqual(request.call_count, 6)

    def test_medians_average_the_printed_decimals(self):
        def median(*amounts):
            return trade._summary([(dict(currency="c", amount=n), None) for n in amounts])["groups"][0]["median"]
        self.assertEqual((median(.1, .2), median(1, 2), median(1, 3, 2)), (.15, 1.5, 2))
        self.assertEqual(median(123456789012345.5), 123456789012345.5)
        self.assertEqual(median(2**53 - 1), 2**53 - 1)

    def test_median_sends_a_decimal_text_only_when_a_number_would_lose_it(self):
        def group(*offers):
            return trade._summary([(dict(currency="c", amount=n), seller) for n, seller in offers])["groups"][0]
        low, high = 2**53 - 2, 2**53 - 1
        for offers in ([(low, None), (high, None)], [(float(high), None), (float(low), None)]):
            self.assertEqual(group(*offers)["medianText"], "9,007,199,254,740,990.5")
            self.assertIsInstance(group(*offers)["median"], float)
        both = group((low, "A"), (low, "A"), (high, "B"))
        self.assertEqual((both["median"], both["distinctMedianText"]), (low, "9,007,199,254,740,990.5"))
        self.assertNotIn("medianText", both)
        self.assertEqual(group((1.0000000000000002, None), (1.0000000000000004, None))["medianText"],
                         "1.0000000000000003")
        for amounts in ((.1, .2), (1, 2), (low, low), (high,), (123456789012345.5, 123456789012346.5), (.0125, 1000)):
            self.assertNotIn("medianText", group(*((n, None) for n in amounts)))

    def test_listing_periods_keep_fractional_seconds(self):
        checked = 1798761600.5
        ring = items.parse("희귀\n시험\n황금 반지\n--------\n아이템 레벨: 78")
        def stamp(when, hours=0):
            return datetime.fromtimestamp(when, timezone(timedelta(hours=hours))).isoformat()
        def search(when, hours=0, **options):
            trade._listings.cache_clear()
            trade._WAIT.clear()
            entries = [{"id": key, "listing": {"indexed": text, "account": {"name": "same"},
                                               "price": {"amount": amount, "currency": "chaos"}}}
                       for key, amount, text in (("x", 1, stamp(when, hours)), ("y", 99, stamp(checked - 1)))]
            with (patch.object(trade, "_request", side_effect=[{"id": "q", "result": ["x", "y"]}, {"result": entries}]) as request,
                  patch.object(trade, "time", return_value=checked) as now):
                first = trade.price(ring, "Standard", [], "global", options=options)
                now.return_value += 60  # Cached offers keep the age they had when searched.
                self.assertEqual(trade.price(ring, "Standard", [], "global", options=options), first)
                self.assertEqual((first["checkedAt"], request.call_count), (checked, 2))
            return first
        for period, limit in (("1hour", 3600), ("3hours", 10800), ("1day", 86400), (None, 86400)):
            for age, kept in ((0, True), (.4, True), (limit - .4, True), (limit, True),
                              (-.4, False), (limit + .4, False)):
                for hours in (0, 9, -5.5):
                    with self.subTest(period=period, age=age, hours=hours):
                        result = search(checked - age, hours, **({"period": period} if period else {}))
                        if not period:
                            result = result.get("recent", result)
                        self.assertEqual([row["amount"] for row in result["rows"]], [1, 99] if kept else [99])
                        self.assertEqual(result["groups"][0]["median"], 50 if kept else 99)
        # An offer outside the period must not stand for its seller.
        for age, low in ((3600, 1), (3600.4, 99), (-.4, 99)):
            self.assertEqual(search(checked - age, period="1hour", collapse=True)["groups"][0]["low"], low)

    def test_listing_totals_use_domains_signs_and_separate_chaos(self):
        def mod(key, text, kind="explicit"):
            return dict(domain=kind,hash=f"stat.{kind}.stat_{key}",description=text)
        ring = {"implicitMods":[mod(2901986750, "모든 원소 저항 +10%", "implicit")],
                "explicitMods":[mod(3372524247,"화염 저항 +17%"),mod(4220027924,"-5% to Cold Resistance"),
                                mod(1978899297,"모든 원소 저항 최대치 +2%"),mod(378817135,"화염 및 카오스 저항 +8%"),
                                mod(1379411836,"+7 to all Attributes"),mod(4080418644,"힘 +10")]}
        details = trade._details(ring,items.catalog("listing_stats.json"))
        self.assertEqual(details["pseudo.pseudo_total_elemental_resistance"],"총 원소 저항 +50% (확인분)")
        self.assertEqual(details["pseudo.pseudo_total_chaos_resistance"],"총 카오스 저항 +8% (확인분)")
        self.assertEqual(details["pseudo.pseudo_total_attributes"],"총 능력치 +31 (확인분)")

    def test_duplicate_or_unreadable_roll_cannot_inflate_a_listing_total(self):
        labels = items.catalog("listing_stats.json")
        fire = dict(domain="explicit", hash="stat.explicit.stat_3372524247", description="화염 저항 +15%")
        strength = dict(domain="explicit", hash="stat.explicit.stat_4080418644", description="힘 +9")
        def check(desc):
            return trade._details({"explicitMods":[fire,strength,dict(fire,description=desc)]},labels)
        self.assertIn("+15%",check("화염 저항 +15%")["pseudo.pseudo_total_elemental_resistance"])
        for desc in ("화염 저항 -4%", "PRIVATE", None):
            d = check(desc)
            self.assertNotIn("pseudo.pseudo_total_elemental_resistance",d)
            self.assertIn("pseudo.pseudo_total_attributes",d)
            self.assertNotIn("PRIVATE",str(d))

    def test_totals_survive_the_detail_limit_and_truncated_data_is_not_summed(self):
        labels = items.catalog("listing_stats.json")
        ring = {}
        for kind in ("explicit","implicit","rune","fractured"):
            ring[kind+"Mods"] = [
                dict(domain=kind,hash=f"stat.{kind}.stat_{key}",description=entry[0].replace("#","5"))
                for key,entry in labels.items() if kind in entry[2] and
                entry[0] in ("냉기 저항 #%","번개 저항 #%","힘 #","민첩 #","지능 #")]
        self.assertGreater(sum(map(len,ring.values())),16)
        details=trade._details(ring,labels)
        self.assertEqual(len(details),16)
        self.assertIn("pseudo.pseudo_total_attributes",details)
        self.assertIn("pseudo.pseudo_total_elemental_resistance",details)
        ring["explicitMods"] *= 3
        self.assertFalse(any(k.startswith("pseudo.") for k in trade._details(ring,labels)))

    def test_signed_additive_roll_matches_the_entire_localized_description(self):
        labels = items.catalog("listing_stats.json")
        def cold(desc):
            mod = dict(domain="explicit", hash="stat.explicit.stat_4220027924", description=desc)
            return trade._listing_stat(mod, "explicit", labels)
        for desc in ("냉기 저항 −15%", "-15% to Cold Resistance"):
            self.assertEqual(cold(desc)[1:], ("냉기 저항 -15%", ("냉기 저항 #%", -15)))
        self.assertEqual(cold("+20% to Cold Resistance")[2][1],20)
        for desc in ("냉기 저항 +-15%", "냉기 저항 -15% 부가", "-15% to Fire Resistance"):
            self.assertIsNone(cold(desc))

    def test_listing_mod_must_match_both_id_and_full_description(self):
        labels = items.catalog("listing_stats.json")
        def stat(number, text):
            mod = dict(domain="explicit", hash="stat.explicit.stat_" + number, description=text)
            return trade._listing_stat(mod, "explicit", labels)

        for desc in ("냉기 저항 +18%", "+80 to maximum Mana", "PRIVATE 123456", "생명력 최대치 +80#",
                     "생명력 최대치 -80", "생명력 최대치 5.5.5", "생명력 최대치 +1,20"):
            self.assertIsNone(stat("3299347043", desc), desc)
        for desc in ("생명력 최대치 +1,200", "+1,200 to maximum [Life]"):
            self.assertEqual(stat("3299347043", desc)[1], "생명력 최대치 1200")
        for desc in ("1초마다 생명력 2.00 재생", "2.00 Life Regeneration per second"):
            self.assertEqual(stat("3325883026", desc)[1], "1초마다 생명력 2.00 재생")
        self.assertIsNone(stat("3325883026", "2초마다 생명력 1 재생"))
        self.assertEqual(stat("4231559485", "기본 에너지 보호막 재충전 지연 -0.5초")[1],
                         "기본 에너지 보호막 재충전 지연 -0.5초")
        self.assertIsNone(stat("4231559485", "기본 에너지 보호막 재충전 지연 0.5초"))
        self.assertEqual(stat("2160282525", "30% reduced Freeze Duration on you")[1],
                         "플레이어에게 적용되는 동결 지속시간 30% 감소")
        for desc in ("Adds 4 / 30 to maximum Life", "Adds 14 to 8 Cold Damage to Attacks",
                     "공격 시 냉기 피해 8/14 추가"):
            self.assertIsNone(stat("4067062424", desc), desc)
        self.assertEqual(stat("4067062424", "Adds 8 to 14 Cold Damage to Attacks")[1],
                         "공격 시 냉기 피해 8~14 추가")
        self.assertIsNone(stat("2163764037", "생명력 최대치의 50%~20%와 동일한 물리 가시 피해 획득"))

    @patch.object(items, "catalog")
    def test_listing_catalog_is_optional_and_read_once_per_batch(self, catalog):
        mod = dict(domain="explicit", hash="stat.explicit.stat_3299347043", description="+100 to maximum Life")
        row = {"listing": {"price": {"currency": "chaos", "amount": 3}},
               "item": {"explicitMods": [mod], "ilvl": 72}}
        for result in (FileNotFoundError(), [], {"3299347043": [None]}):
            catalog.reset_mock()
            catalog.side_effect = [result, {}]
            offers = trade._offers([row] * 10, {}, {"Standard"})
            self.assertEqual(len(offers), 10)
            self.assertEqual(offers[0][0], {"currency": "카오스 오브", "amount": 3,
                                           "details": {"type.ilvl": "아이템 레벨 72"}})
            self.assertEqual([c.args[0] for c in catalog.call_args_list][:2],
                             ["listing_stats.json", "stat_flags.json"][:catalog.call_count])

    @patch.object(trade, "HTTPSConnection")
    def test_login_walls_and_redirects_never_follow_links_or_use_another_market(self, connect):
        conn = connect.return_value
        response = conn.getresponse.return_value
        response.getheader.return_value = ""
        for status in (301, 302, 307, 401, 403, 500):
            with self.subTest(status=status):
                response.status = status
                connect.reset_mock()
                trade._WAIT.clear()
                trade._guard = trade.TradeLimits()
                with self.assertRaisesRegex(ValueError, "비로그인" if status != 500 else "HTTP 500"):
                    trade._listings("kakao", "Standard", "{}")
                connect.assert_called_once_with("poe.kakaogames.com", timeout=10)
                conn.request.assert_called_once()
                conn.close.assert_called_once()
                response.read.assert_not_called()
                self.assertNotIn("global", trade._WAIT)

    @patch.object(trade, "HTTPSConnection")
    def test_gateway_failures_report_actual_retry_delay(self,connect):
        response=connect.return_value.getresponse.return_value
        response.getheader.side_effect=lambda name,fallback="": "95" if name=="Retry-After" else fallback
        for status in (500,502,504):
            response.status=status
            with self.assertRaisesRegex(economy.RetryLater, f"HTTP {status}") as err:
                trade._request("global","data/leagues")
            self.assertEqual(err.exception.retry_after,96)

    @patch.object(trade, "HTTPSConnection")
    def test_invalid_payloads_are_closed_and_never_cached_as_zero_matches(self, connect):
        conn = connect.return_value
        response = conn.getresponse.return_value
        response.getheader.return_value = ""
        response.status = 200
        response.read.side_effect = [b"invalid", b"x" * 1_048_577, TimeoutError("private"),
                                     trade.socket.gaierror("private"), ssl.SSLError("private"),
                                     b'{"result":[],"total":0}']
        for message in ("응답", "응답", "시간이 초과", "DNS", "보안 연결"):
            with self.assertRaisesRegex(ValueError, message) as failed:
                trade._listings("global", "Standard", "{}")
            self.assertNotIn("private", str(failed.exception))
            self.clock.return_value += 4
        self.assertEqual(trade._listings("global", "Standard", "{}")["matches"], 0)
        self.assertEqual(conn.close.call_count, 6)

    @patch.object(trade, "HTTPSConnection")
    def test_limit_windows_match_by_duration_not_header_order(self, connect):
        response = connect.return_value.getresponse.return_value
        response.status = 200
        headers = {"X-Rate-Limit-Policy": "shared", "X-Rate-Limit-Ip": "5:10:30,20:60:120",
                   "X-Rate-Limit-Ip-State": "1:60:0,5:10:0"}
        # A shared policy must still block the next call, even if it's a fetch.
        trade._guard.routes["global.fetch"] = "shared"
        response.getheader.side_effect = lambda name, default: headers.get(name, default)
        response.read.side_effect = [b'{"id":"q","result":["a"]}', b'{"result":[]}']
        with self.assertRaises(economy.RetryLater) as caught:
            trade._listings("global", "Standard", "{}")
        self.assertEqual(caught.exception.retry_after, 11)
        connect.assert_called_once()

        # The longer window has more hits but the short one has capacity again.
        self.clock.return_value += 11
        headers["X-Rate-Limit-Ip-State"] = "8:60:0,1:10:0"
        self.assertEqual(trade._listings("global", "Standard", "{}")["rows"], [])
        self.assertEqual(trade._WAIT["global"], 114)

    @patch.object(trade, "HTTPSConnection")
    def test_state_penalty_without_matching_limit_stops_fetch(self, connect):
        response = connect.return_value.getresponse.return_value
        response.status = 200
        headers = {"X-Rate-Limit-Ip-State": "3:10:0, 4:60:125"}
        response.getheader.side_effect = lambda name, default: headers.get(name, default)
        response.read.side_effect = [b'{"id":"q","result":["a"]}', b'{"result":[]}']
        with self.assertRaises(economy.RetryLater) as caught:
            trade._listings("kakao", "Standard", "{}")
        self.assertEqual(caught.exception.retry_after, 126)
        connect.assert_called_once()
        self.assertNotIn("global", trade._WAIT)

    @patch.object(trade, "HTTPSConnection")
    def test_bad_windows_do_not_swallow_the_retry_after(self, connect):
        response = connect.return_value.getresponse.return_value
        response.status = 429
        headers = {"Retry-After": "80", "X-Rate-Limit-Ip": "5:10:60",
                   "X-Rate-Limit-Ip-State": "5:10:" + "9" * 400}
        response.getheader.side_effect = lambda name, default: headers.get(name, default)
        with self.assertRaises(economy.RetryLater) as caught:
            trade._listings("global", "Standard", "{}")
        self.assertEqual(caught.exception.retry_after, 81)
        connect.assert_called_once()

    @patch.object(trade, "_request")
    def test_corruption_is_verified_for_type_line_fallback_before_summarizing(self, request):
        for market, base in (("kakao", "황금 반지"), ("global", "Gold Ring")):
            simple = {"typeLine": base}
            single = dict(simple, corrupted=True)
            double = dict(single, doubleCorrupted=True)
            rows = [{"id": str(n), **({"item": item} if item is not None else {}),
                     "listing": {"price": {"amount": n, "currency": "chaos"}}}
                    for n, item in enumerate((None, simple, single, double), 1)]
            for marker, wide, expected in (("타락", False, [3]), ("두 번 타락", False, [4]),
                                             ("타락", True, [1, 2, 3, 4])):
                with self.subTest(market=market, marker=marker, wide=wide):
                    self.clock.return_value += 4
                    ring = items.parse("희귀\n시험\n황금 반지\n--------\n" + marker)
                    request.side_effect = [{"id": "q", "result": [r["id"] for r in rows]}, {"result": rows}]
                    quote = trade.price(ring, "Standard", [], market, broader=wide)
                    self.assertEqual([r["amount"] for r in quote["rows"]], expected)
                    self.assertEqual(quote["groups"][0]["median"], 2.5 if wide else expected[0])
                    if wide:
                        self.assertEqual([r.get("corrupted") for r in quote["rows"]], [None, False, True, True])
                        self.assertTrue(quote["rows"][-1]["twiceCorrupted"])

    @patch.object(trade, "_request")
    def test_fetch_keeps_search_order_and_rejects_impossible_corruption(self, request):
        item = items.parse("희귀\n테스트\n황금 반지\n--------\n두 번 타락")
        def row(key, amount, **props):
            return {"id":key, "listing":{"price":{"currency":"chaos","amount":amount}},
                    "item":{"baseType":"Gold Ring","corrupted":True,"doubleCorrupted":True,**props}}
        request.side_effect = [{"id":"q","result":list("abcde")}, {"result":[row("b",6),row("a",3),
            row("c",1,doubleCorrupted=False),row("d",2,corrupted=False),row("e",1,corrupted="true")]}]
        quote = trade.price(item, "Standard", [], "global")
        self.assertEqual([r["amount"] for r in quote["rows"]], [3,6])
        self.assertEqual(quote["excluded"],3)
        self.assertEqual(quote["groups"][0]["median"],4.5)

    @patch.object(trade, "_request")
    def test_conflicting_prices_for_one_listing_never_win_by_order(self, request):
        search = {"id": "q", "total": 3, "result": ["a", "b", "c"]}
        rows = [
            {"id": key, "listing": {"price": {"currency": currency, "amount": amount}}}
            for key, currency, amount in (
                ("a", "chaos", 1), ("a", "chaos", 20), ("a", "chaos", 1),
                ("b", "chaos", 1), ("b", "divine", 1),
                ("c", "chaos", 9), ("c", "chaos", 9),
            )
        ]
        for market, batch in (("global", rows), ("kakao", rows[::-1])):
            request.side_effect = [search, {"result": batch}]
            quote = trade._listings(market, "Standard", "{}")
            self.assertEqual(quote["rows"], [{"currency": "카오스 오브", "amount": 9}])
            self.assertEqual(quote["groups"], [dict(currency="카오스 오브", count=1, low=9, median=9)])
        self.assertEqual(request.call_count, 4)

    @patch.object(trade, "_request")
    def test_conflict_only_batch_cannot_poison_cache(self, request):
        search = {"id": "q", "total": 1, "result": ["a"]}
        rows = [{"id": "a", "listing": {"price": {"currency": "chaos", "amount": n}}} for n in (1, 7)]
        request.side_effect = [search, {"result": rows}, search, {"result": rows[1:]}]
        with self.assertRaisesRegex(ValueError, "매물"):
            trade._listings("global", "Standard", "{}")
        self.assertEqual(request.call_count, 2)
        self.clock.return_value += 4
        quote = trade._listings("global", "Standard", "{}")
        self.assertEqual(quote["groups"][0]["median"], 7)
        self.assertEqual(request.call_count, 4)

    @patch.object(trade, "_request")
    def test_fetch_cannot_add_anonymous_rows_beyond_requested_sample(self, request):
        request.side_effect = [{"id":"q", "result":["a"],"total":100}, {"result":[
            {"listing":{"price":{"currency":"chaos","amount":n}}} for n in (1,7)]}]
        with self.assertRaisesRegex(ValueError,"응답"):
            trade._listings("global","Standard","{}")

    @patch.object(trade, "_request")
    def test_more_unidentified_prices_than_total_is_not_a_valid_sample(self, request):
        request.side_effect = [
            {"id": "q", "result": ["a"], "total": 1},
            {"result": [{"listing": {"price": {"currency": "chaos", "amount": n}}} for n in (1, 4)]},
        ]
        with self.assertRaisesRegex(ValueError, "응답"):
            trade._listings("global", "Standard", "{}")
        self.assertEqual(request.call_count, 2)

    @patch.object(trade, "_request")
    @patch.object(trade, "time", return_value=1767312000)
    def test_duplicate_metadata_conflict_preserves_price_only(self, now, request):
        request.side_effect = [{"id": "q", "result": ["a", "b"]}, {"result": [
            {"id": key, "listing": {"price": {"currency": "chaos", "amount": 9},
                                    "account": {"name": seller}, "indexed": stamp}}
            for key, seller, stamp in (
                ("a", "PRIVATE1", "2026-01-01T23:00:00Z"),
                ("a", "PRIVATE2", "2025-12-01T23:00:00Z"),
                ("b", "PRIVATE1", "2026-01-01T23:00:00Z"),
            )
        ]}]
        quote = trade._listings("global", "Standard", "{}")
        self.assertEqual(quote["rows"][0], dict(currency="카오스 오브", amount=9))
        self.assertEqual(quote["groups"], [dict(currency="카오스 오브", count=2, low=9, median=9)])
        self.assertEqual(quote["recent"]["rows"], quote["rows"][1:])
        self.assertNotIn("PRIVATE", str(quote))

    @patch.object(trade, "_request")
    def test_bad_fetch_is_not_cached_in_place_of_real_prices(self, request):
        search = {"id": "q", "result": ["a"]}
        valid = {"id": "a", "listing": {"price": {"currency": "chaos", "amount": 7}}}
        for idx, bad in enumerate(({"id": "different", "listing": valid["listing"]}, {},
                                   {"id": "a", "listing": {"price": {"currency": "chaos", "amount": True}}})):
            with self.subTest(bad=bad):
                request.side_effect = [search, {"result": [bad]}, search, {"result": [valid]}]
                with self.assertRaisesRegex(ValueError, "응답"):
                    trade._listings("global", "Standard", str(idx))
                self.clock.return_value += 4
                quote = trade._listings("global", "Standard", str(idx))
                self.assertEqual(quote["groups"][0]["median"], 7)
            self.clock.return_value += 4

    @patch.object(trade, "_request")
    def test_vanished_and_unpriced_listings_can_still_return_empty_results(self, request):
        request.side_effect = [{"id": "q", "result": ["a", "b", "c"], "total": 3}, {"result": [
            None, {"id": "b", "listing": {"price": None}}, {"id": "c", "listing": {}},
        ]}]
        result = trade._listings("global", "Standard", "{}")
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["matches"], 3)
        self.assertEqual(result["excluded"],3)
        with self.assertRaises(economy.RetryLater):
            trade._listings("global","Standard","{}")
        self.clock.return_value += 4
        request.side_effect = [{"id":"new","result":["d"]},{"result":[
            {"id":"d","listing":{"price":{"currency":"divine","amount":12}}}]}]
        self.assertEqual(trade._listings("global","Standard","{}")["rows"][0]["amount"],12)

    @patch.object(trade, "_request")
    @patch.object(trade, "time", return_value=1_800_000_000.9)
    def test_clock_fraction_is_not_lost_before_the_three_minute_deadline(self, now, request):
        request.side_effect = [
            {"result": [], "total": 0},
            {"result": ["a"], "id": "q"},
            {"result": [{"id": "a", "listing": {"price": {"currency": "chaos", "amount": 7}}}]},
        ]
        for market in ("global", "kakao"):
            with self.subTest(market=market):
                quote = trade._listings(market, "Standard", "{}")
                self.assertEqual(quote["checkedAt"], now.return_value)

    @patch.object(trade, "_request")
    def test_suspend_during_fetch_cannot_relabel_an_expired_price_as_fresh(self, request):
        def fetch(market, path, body=None):
            if body:
                return {"result": ["a"], "id": "q"}
            if request.call_count == 2:
                self.clock.return_value += 181
                amount = 1
            else:
                amount = 4
            return {"result": [{"id": "a", "listing": {"price": {"currency": "chaos", "amount": amount}}}]}

        request.side_effect = fetch
        with self.assertRaisesRegex(ValueError, "만료"):
            trade._listings("global", "Standard", "{}")
        self.assertEqual(request.call_count, 2)
        quote = trade._listings("global", "Standard", "{}")
        self.assertEqual(quote["groups"][0]["median"], 4)
        self.assertEqual(request.call_count, 4)

    @patch.object(trade, "_request", return_value={"result": []})
    def test_expired_recent_hit_does_not_evict_a_live_quote(self, request):
        for key in range(12):
            trade._listings("global", "Standard", str(key))
            self.clock.return_value += 4
        self.clock.return_value = 279
        trade._listings("global", "Standard", "0")  # Most recently used, expires at 280.
        self.clock.return_value = 280
        trade._listings("global", "Standard", "new")
        # Key 1 is still usable until 284, including during the manual wait.
        trade._listings("global", "Standard", "1")
        self.assertEqual(request.call_count, 13)

    @patch.object(trade, "HTTPSConnection")
    def test_http_success_with_embedded_error_is_not_cached_as_empty(self, connect):
        response = connect.return_value.getresponse.return_value
        response.status = 200
        response.getheader.side_effect = lambda name, default: default
        response.read.side_effect = [b'{"error":{"message":"PRIVATE"},"result":[]}', b'{"result":[],"total":0}']
        with self.assertRaisesRegex(ValueError, "응답") as caught:
            trade._listings("global", "Standard", "{}")
        self.assertNotIn("PRIVATE", str(caught.exception))
        connect.assert_called_once()
        self.clock.return_value += 4
        self.assertEqual(trade._listings("global", "Standard", "{}")["matches"], 0)
        self.assertEqual(connect.call_count, 2)

    @patch.object(trade, "_request")
    def test_suspend_during_search_stops_a_stale_fetch(self, request):
        def suspended(market, path, body=None):
            if body:
                self.clock.return_value += 181
                return {"result": ["a"], "id": "q"}
            return {"result": []}

        request.side_effect = suspended
        with self.assertRaisesRegex(ValueError, "만료"):
            trade._listings("global", "Standard", "{}")
        request.assert_called_once()
