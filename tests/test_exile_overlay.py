import asyncio
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import AsyncMock, Mock, patch

from exiledeck import active_game, Overlay, items, trade
from main import Plugin

RING = """아이템 종류: 반지
아이템 희귀도: 희귀
유저가 붙인 임의 이름
황금 반지
--------
아이템 레벨: 82
--------
생명력 최대치 +100
화염 저항 +39%
마나 최대치 +40 (고정)
알 수 없는 옵션 +99
--------
메모: 보내지 말아야 하는 정보"""
CURRENCY = "아이템 종류: 중첩 가능 화폐\n아이템 희귀도: 화폐\n신성한 오브\n--------\n중첩 개수: 3/10"


class ItemTests(unittest.TestCase):
    def test_minimum_preserves_fractional_regeneration_and_dps(self):
        item = items.parse("희귀\n테스트\n이중시위 활\n--------\n물리 피해: 10-20\n초당 공격 횟수: 1.54\n"
                           "--------\n1초마다 생명력 1.5 재생\n화염 저항 +39%")
        self.assertEqual([m["minimum"] for m in item["mods"]], [1.2, 31, 31, 18.48, 18.48])
        q = json.loads(trade.query(item, item["selected"], "kakao"))["query"]
        self.assertEqual(q["stats"][0]["filters"][0]["value"], {"min": 1.2})

    def test_korean_rare_private_and_option_selection(self):
        item = items.parse(RING.replace("\n", "\r\n"))
        self.assertEqual(item["selected"], [0, 1])
        self.assertEqual(item["mods"][0]["minimum"], 80)
        self.assertEqual(item["mods"][1]["minimum"], 31)
        self.assertEqual(item["mods"][2]["id"].split(".")[0], "implicit")
        q = json.loads(trade.query(item, [1], "global"))["query"]
        self.assertNotIn("name", q)
        self.assertNotIn("메모", str(item))
        self.assertEqual(q["type"], "Gold Ring")
        self.assertEqual(q["stats"][0]["filters"], [
            {"id": "explicit.stat_3372524247", "value": {"min": 31}}])
        self.assertTrue(str(q).isascii())
        kr = json.loads(trade.query(item, [1], "kakao"))["query"]
        self.assertEqual(kr, {**q, "type": "황금 반지"})

    def test_currency_and_unique(self):
        self.assertEqual(items.parse(CURRENCY)["stack"], 3)
        item = items.parse("아이템 희귀도: 고유\n헤드헌터\n무거운 허리띠\n--------\n타락")
        q = json.loads(trade.query(item, [], "global"))["query"]
        self.assertEqual((q["name"], q["type"]), ("Headhunter", "Heavy Belt"))
        kr = json.loads(trade.query(item, [], "kakao"))["query"]
        self.assertEqual(kr, {**q, "name": "헤드헌터", "type": "무거운 허리띠"})
        self.assertEqual(q["filters"]["misc_filters"]["filters"]["corrupted"], {"option": "true"})

    def test_other_types(self):
        normal = items.parse("아이템 희귀도: 일반\n상급 황금 반지\n--------\n아이템 레벨: 80")
        self.assertEqual(normal["base"], "Gold Ring")
        magic = items.parse("아이템 희귀도: 마법\n민첩한 루비 반지\n--------\n이동 속도 20% 증가")
        self.assertEqual(magic["base"], "Ruby Ring")
        self.assertEqual(magic["mods"][0]["minimum"], 16)
        gem = items.parse("아이템 종류: 스킬 젬\n아이템 희귀도: 젬\n미가공 스킬 젬\n--------\n레벨: 15")
        self.assertEqual(gem["base"], "Uncut Skill Gem (Level 15)")
        self.assertEqual(json.loads(trade.query(gem, [], "kakao"))["query"]["type"], "미가공 스킬 젬 (15레벨)")

    def test_unknown_items_do_not_fall_back_to_unrelated_prices(self):
        for text in ("", "복사한 문장", RING + "\n미확인", RING.replace("황금 반지", "임의 반지")):
            with self.assertRaises(ValueError):
                items.parse(text)

    def test_korean_numeric_literals_and_overlapping_names(self):
        text = RING.split("생명력")[0] + "생명력 최대치 +95(90-99)\n1초마다 생명력 25 재생"
        self.assertEqual([m["minimum"] for m in items.parse(text)["mods"]], [76, 20, 82])
        gem = items.parse("아이템 희귀도: 화폐\n미가공 스킬 젬\n--------\n젬 레벨: 18\n요구사항:\n레벨: 66")
        self.assertEqual(gem["base"], "Uncut Skill Gem (Level 18)")
        self.assertEqual(items.parse("아이템 희귀도: 일반\n우수한 창\n--------\n퀄리티: +0%")["baseLabel"], "우수한 창")
        self.assertEqual(items.parse("아이템 희귀도: 고유\n가시밭\n황금 반지\n--------\n타락")["rarity"], "Unique")


class TradeTests(unittest.TestCase):
    def setUp(self):
        trade._WAIT.clear()
        trade._listings.cache_clear()
        self.addCleanup(trade._WAIT.clear)
        self.addCleanup(trade._listings.cache_clear)
        self.item = items.parse(RING)

    @patch("exiledeck.trade._request")
    def test_single_batch_median_by_unit_and_cache(self, get):
        get.side_effect = [{"id": "x" * 234, "total": 1234, "result": [f"abc{i}" for i in range(30)]}, {"result": [
            {"listing": {"account": "PRIVATE", "price": {"currency": c, "amount": n}}}
            for c, n in [("exalted", 1), ("exalted", 3), ("divine", 1), ("chaos", -2), ("chaos", True)]]}]
        with patch("exiledeck.trade.monotonic", return_value=100), patch("exiledeck.trade.time", side_effect=[123, 456]):
            reply = trade.price(self.item, "Standard", [0, 1], "global")
            self.assertEqual(reply["checkedAt"], 123)
            self.assertEqual(reply["matches"], 1234)
            self.assertEqual(reply, trade.price(self.item, "Standard", [1, 0], "global"))
            minimums = [m["minimum"] for m in self.item["mods"]]
            minimums[0] = float(minimums[0])
            self.assertEqual(reply, trade.price(self.item, "Standard", [0, 1], "global", minimums))
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args.args[1].count("abc"), 10)
        self.assertNotIn("PRIVATE", str(reply))
        self.assertEqual(len(reply["rows"]), 3)
        self.assertEqual([g["median"] for g in reply["groups"]], [2, 1])

    @patch("exiledeck.trade._request")
    def test_invalid_match_count_is_omitted(self, get):
        for i, bad in enumerate((-1, 2**60, True, "account", {"query": "private"}, None)):
            get.return_value = {"total": bad, "result": []}
            trade._WAIT.clear()
            self.assertIsNone(trade._listings("global", "Standard", "{}", i)["matches"])

    @patch("exiledeck.trade._request")
    def test_repeated_listing_does_not_skew_low_or_median(self, get):
        get.side_effect = [{"id": "q", "result": ["a"] * 10 + ["b", "c"]}, {"result": [
            {"id": ident, "listing": {"price": {"currency": "chaos", "amount": n}}}
            for ident, n in [("a", 1), ("a", 1), ("b", 5), ("c", 5)]]}]
        reply = trade.price(self.item, "Standard", [], "kakao")
        self.assertEqual(reply["groups"], [dict(currency="카오스 오브", low=1, count=3, median=5)])
        self.assertIn("fetch/a,b,c?", get.call_args.args[1])

    @patch("exiledeck.trade._request")
    def test_invalid_search_key_or_listing_id_never_fetched(self, get):
        for i, (key, ident) in enumerate((("q", []), ("q", "a/b"), ("\ud800", "id"))):
            trade._WAIT.clear()
            get.return_value = {"id": key, "result": [ident]}
            with self.assertRaisesRegex(ValueError, "응답"):
                trade._listings("global", "Standard", "{}", i)
        self.assertEqual(get.call_count, 3)

    @patch("exiledeck.trade._request")
    def test_market_query_uses_only_enabled_stats_and_custom_minimums(self, get):
        get.return_value = {"result": []}
        item = items.parse("희귀\n테스트\n이중시위 활\n--------\n물리 피해: 50-100\n초당 공격 횟수: 1.6\n"
                           "홈: S S\n아이템 레벨: 83\n--------\n힘 +30\n민첩 +25")
        limits = {"type.ilvl": 80, "equipment.total_augment_sockets": 1, "equipment.dps": 104.5,
                  "equipment.pdps": 95, "pseudo.pseudo_total_attributes": 52}
        active = [i for i, m in enumerate(item["mods"]) if m["id"] in limits]
        minimums = [limits.get(m["id"], m["minimum"]) for m in item["mods"]]
        for market in ("global", "kakao"):
            trade.price(item, "Standard", active, market, minimums)
            q = json.loads(get.call_args.args[2])["query"]
            self.assertEqual(q["stats"][0]["filters"], [{"id": "pseudo.pseudo_total_attributes", "value": {"min": 52}}])
            self.assertEqual(q["filters"]["type_filters"]["filters"]["ilvl"], {"min": 80})
            self.assertEqual(q["filters"]["equipment_filters"]["filters"], {
                "dps": {"min": 104.5}, "pdps": {"min": 95}, "total_augment_sockets": {"min": 1}})
        original = json.loads(trade.query(item, [], "kakao"))["query"]
        self.assertNotIn("equipment_filters", original["filters"])
        self.assertNotIn("ilvl", original["filters"]["type_filters"]["filters"])

    def test_gem_sockets_do_not_override_gem_level(self):
        item = items.parse("젬\n가스 화살\n--------\n레벨: 16\n퀄리티: +15%\n홈: S S S")
        q = json.loads(trade.query(item, [0], "kakao", [2]))["query"]
        misc = q["filters"]["misc_filters"]["filters"]
        self.assertEqual(misc["gem_sockets"], {"min": 2})
        self.assertEqual(misc["gem_level"], {"min": 16, "max": 16})
        self.assertEqual(q["filters"]["type_filters"]["filters"]["quality"], {"min": 15, "max": 15})
        self.assertFalse(q["stats"][0]["filters"])

    @patch("exiledeck.trade._request")
    def test_listing_time_is_numeric_and_seller_data_is_not_retained(self, get):
        get.side_effect = [{"id": "q", "result": ["a"]}, {"result": [
            {"listing": {"indexed": stamp, "account": "PRIVATE", "price": {"amount": 3, "currency": "divine"}}}
            for stamp in ("2026-01-01T00:00:00Z", "2026-01-01T09:00:00+09:00", "2026-01-01T00:00:00.123Z",
                          None, "PRIVATE", "2026-02-30T10:00:00Z", "0001-01-01T00:00:00Z",
                          "2026-01-01_00:00:00Z", "2026-01-01T09:00:00+09:60")]}]
        result = trade.price(self.item, "Standard", [], "global")
        self.assertEqual([p.get("indexed") for p in result["rows"]], [1767225600] * 3 + [None] * 6)
        self.assertNotIn("PRIVATE", str(result))

    @patch("exiledeck.trade._request")
    def test_no_hidden_retries_or_league_switches(self, get):
        get.return_value = {"result": []}
        with patch("exiledeck.trade.monotonic", return_value=1234):
            self.assertEqual(trade.price(self.item, "Standard", [1], "global")["rows"], [])
            with self.assertRaisesRegex(ValueError, "3초"):
                trade.price(self.item, "Standard", [], "global")
        self.assertEqual(get.call_count, 1)

    @patch("exiledeck.trade.HTTPSConnection")
    def test_market_is_pinned_for_fetch_and_cache(self, constructor):
        response = constructor.return_value.getresponse.return_value
        response.status = 200
        response.getheader.side_effect = lambda key, default: default
        search = b'{"id":"q","result":["a"]}'
        response.read.side_effect = [search, b'{"result":[]}', search, b'{"result":[]}']
        for market in ("kakao", "global", "kakao"):
            trade._listings(market, "Standard", "{}", 1)
        self.assertEqual([c.args[0] for c in constructor.call_args_list],
                         ["poe.kakaogames.com"] * 2 + ["www.pathofexile.com"] * 2)
        self.assertEqual([c.args[0] for c in constructor.return_value.request.call_args_list], ["POST", "GET"] * 2)

    @patch("exiledeck.trade.HTTPSConnection")
    def test_network_errors_and_backoff(self, constructor):
        response = constructor.return_value.getresponse.return_value
        response.status = 429
        response.getheader.side_effect = lambda name, default: {"Retry-After": "150"}.get(name, default)
        with self.assertRaisesRegex(ValueError, "한도.*151초"):
            trade.price(self.item, "Standard", [], "global")
        with self.assertRaisesRegex(ValueError, "조회 간격"):
            trade.price(self.item, "Standard", [0], "global")
        self.assertEqual(constructor.call_count, 1)
        constructor.return_value.close.assert_called_once()
        self.assertNotIn("Cookie", constructor.return_value.request.call_args.kwargs["headers"])

    @patch("exiledeck.trade.monotonic", return_value=100)
    @patch("exiledeck.trade.HTTPSConnection")
    def test_service_busy_honors_date_and_preserves_other_market(self, constructor, clock):
        response = constructor.return_value.getresponse.return_value
        response.status = 503
        headers = {"Retry-After": "Wed, 21 Oct 2015 07:30:00 GMT", "Date": "Wed, 21 Oct 2015 07:28:00 GMT"}
        response.getheader.side_effect = lambda name, default: headers.get(name, default)
        with self.assertRaisesRegex(ValueError, "503.*121초"):
            trade.price(self.item, "Standard", [], "kakao")
        clock.return_value += 90
        with self.assertRaisesRegex(ValueError, "31초"):
            trade.price(self.item, "Standard", [], "kakao")
        self.assertNotIn("global", trade._WAIT)
        constructor.assert_called_once()

    @patch("exiledeck.trade.HTTPSConnection")
    def test_invalid_selection_never_triggers_search(self, constructor):
        for market in ("auto", "example.com", None, []):
            with self.assertRaises(ValueError):
                trade.price(self.item, "Standard", [], market)
        with patch("exiledeck.economy.leagues") as leagues:
            for league in ("", " ", "X" * 81, "a\nb"):
                with self.assertRaisesRegex(ValueError, "리그"):
                    trade.price(self.item, league, [], "global")
            leagues.assert_not_called()
        for selected in (["explicit.stat_1"], [0, 0], [-1], [23], [False], None):
            with self.assertRaises(ValueError):
                trade.price(self.item, "Standard", selected, "global")
        defaults = [m["minimum"] for m in self.item["mods"]]
        for invalid in ([], {}, [0], *([v, *defaults[1:]] for v in ("43", True, -4, 0, 101, float("nan"), float("inf"))),
                        [*defaults[:-1], 80.5]):
            with self.assertRaises(ValueError):
                trade.price(self.item, "Standard", [0], "kakao", invalid)
        constructor.assert_not_called()

    @patch("exiledeck.economy._known", ("Verified Season",))
    @patch("exiledeck.economy.leagues", side_effect=ValueError("network error"))
    @patch("exiledeck.trade._request", return_value={"result": []})
    def test_exchange_outage_does_not_redirect_a_verified_trade_league(self, request, leagues):
        trade.price(self.item, "Verified Season", [], "global")
        self.assertIn("Verified%20Season", request.call_args.args[1])
        with self.assertRaises(ValueError):
            trade.price(self.item, "Unknown", [], "global")
        request.assert_called_once()


class HandoffTests(unittest.TestCase):
    @patch("exiledeck.is_client", return_value=True)
    def test_only_committed_live_poe2(self, client):
        with TemporaryDirectory() as tmp:
            base = Path(tmp) / "Applications/POE2-Launcher"
            folder = base / ".poe-sleep-abcd1234"
            folder.mkdir(parents=True)
            token = b"a" * 32
            (folder / "request").write_bytes(b"123 " + token)
            (folder / "ready").write_bytes(token)
            info = folder / "reports.json"
            def game(name):
                info.write_text(json.dumps(dict(version=1, runs=[
                    dict(id="POE2/Kakao", playing=False), dict(id=name, playing=True)])))
            game("POE1/Kakao")
            (folder / "committed").write_bytes(token)
            with patch("exiledeck.read_marker", side_effect=lambda p, n: p.read_bytes()[:n]), \
                    patch("exiledeck.Path", return_value=base):
                self.assertIsNone(active_game(base))
                client.assert_not_called()
                game("POE2/GGG")
                self.assertEqual(active_game(base), (123, token, "global"))
                game("POE2/Kakao")
                self.assertEqual(active_game(base), (123, token, "kakao"))
                other = base / ".poe-sleep-99998888"
                other.mkdir()
                for marker in ("ready", "request", "committed", "reports.json"):
                    (other / marker).write_bytes((folder / marker).read_bytes())
                game("POE2/GGG")
                self.assertIsNone(active_game(base))
                (other / "committed").write_bytes(b"")
                (folder / "ready").write_bytes(b"b" * 32)
                self.assertIsNone(active_game(base))

    @patch("exiledeck.capture.capture_item", return_value=RING)
    @patch("exiledeck.trade.price", return_value={"rows": []})
    @patch("exiledeck.active_game", return_value=(123, b"old", "kakao"))
    def test_game_restarted_during_lookup_discards_response(self, game, price, capture):
        overlay = Overlay(Path("."))
        item = overlay.capture()
        game.side_effect = [(123, b"old", "kakao"), (123, b"new", "global")]
        with self.assertRaisesRegex(ValueError, "만료"):
            overlay.lookup(item["serial"], "Standard", [])
        price.assert_called_once()
        self.assertIsNone(overlay.current)

    @patch("exiledeck.capture.capture_item", return_value=RING)
    @patch("exiledeck.active_game")
    def test_no_key_without_poe2_no_reuse_after_exit(self, game, capture):
        overlay = Overlay(Path("."))
        game.return_value = None
        self.assertTrue(overlay.capture()["inactive"])
        capture.assert_not_called()
        with self.assertRaisesRegex(ValueError, "거래소"):
            overlay.capture("example.com")
        capture.assert_not_called()
        game.return_value = (2048, b"a", "kakao")
        result = overlay.capture()
        capture.assert_called_once_with(2048)
        game.return_value = (2048, b"b", "kakao")
        with self.assertRaisesRegex(ValueError, "만료"):
            overlay.lookup(result["serial"], "Standard", [])

    @patch("exiledeck.capture.capture_item", return_value=RING)
    @patch("exiledeck.trade.price")
    @patch("exiledeck.active_game")
    def test_auto_and_manual_markets(self, game, price, capture):
        overlay = Overlay(Path("."))
        for service, other in (("global", "kakao"), ("kakao", "global")):
            game.return_value = (2048, b"a", service)
            for mode, expected in (("auto", service), (other, other)):
                data = overlay.capture(mode)
                self.assertEqual(data["market"], expected)
                for selected, limits in (([0], None), ([], None), ([1], [m["roll"] for m in data["item"]["mods"]])):
                    overlay.lookup(data["serial"], "Standard", selected, limits)
                    price.assert_called_with(data["item"], "Standard", selected, expected, limits)
            game.return_value = (2048, b"a", other)
            with self.assertRaisesRegex(ValueError, "만료"):
                overlay.lookup(data["serial"], "Standard", [])


class PluginTests(unittest.IsolatedAsyncioTestCase):
    async def test_turning_off_cancels_queued_copy_and_search(self):
        plugin = Plugin()
        await plugin._main()
        async def disable_before_start(run):
            await plugin.exiledeck_bind("")
            return run()
        with patch("main.asyncio.to_thread", side_effect=disable_before_start):
            old = Mock()
            plugin.overlay = old
            await plugin.exiledeck_capture()
            old.capture.assert_not_called()
            plugin.overlay = old
            await plugin.exiledeck_price(1, "Standard", [])
            old.lookup.assert_not_called()

    async def test_cancelled_read_holds_lock_until_copy_worker_stops(self):
        plugin = Plugin()
        await plugin._main()
        release = Event()
        started = asyncio.Event()
        loop = asyncio.get_running_loop()

        def read():
            loop.call_soon_threadsafe(started.set)
            release.wait(timeout=3)

        task = asyncio.create_task(plugin._price_call(read))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            second = Mock()
            self.assertIn("조회 중", (await plugin._price_call(second))["error"])
            second.assert_not_called()
        finally:
            release.set()
        async with asyncio.timeout(2):
            while plugin.price_lock.locked():
                await asyncio.sleep(.01)
        self.assertEqual(await plugin._price_call(lambda: 42), 42)

    async def test_rebinding_never_applies_old_minimums_to_a_different_item(self):
        with patch.dict(sys.modules, decky=Mock()), patch("exiledeck.buttons.PricePad.select", return_value=True), \
                patch("exiledeck.active_game", return_value=(123, b"live", "kakao")), \
                patch("exiledeck.capture.capture_item", side_effect=[RING, RING.replace("황금 반지", "루비 반지")]), \
                patch("exiledeck.trade._request", return_value={"result": []}) as request:
            plugin = Plugin()
            await plugin._main()
            self.addAsyncCleanup(plugin._unload)
            await plugin.exiledeck_bind("L5")
            first = await plugin.exiledeck_capture("global")
            await plugin.exiledeck_bind("")
            await plugin.exiledeck_bind("R5")
            second = await plugin.exiledeck_capture()
            self.assertNotEqual(first["serial"], second["serial"])
            stale = await plugin.exiledeck_price(first["serial"], "Standard", [0])
            self.assertIn("만료", stale["error"])
            request.assert_not_called()

    async def test_native_input_and_steam_fallback(self):
        d = Mock(emit=AsyncMock())
        with patch.dict(sys.modules, decky=d), patch("exiledeck.buttons.PricePad.select", return_value=False):
            plugin = Plugin()
            await plugin._main()
            self.assertEqual(await plugin.exiledeck_capture(), {"inactive": True})
            self.assertFalse(await plugin.exiledeck_bind("L5"))
            await plugin.price_pad.press("L5")
            d.emit.assert_awaited_once_with("exiledeck_button", "L5")
            with patch("exiledeck.active_game", return_value=(1, b"t", "global")), \
                    patch("exiledeck.capture.capture_item", return_value=CURRENCY), \
                    patch("exiledeck.economy.quote", return_value={"total": 13}) as quote:
                result = await plugin.exiledeck_capture("kakao")
                self.assertEqual(result["market"], "kakao")
                self.assertEqual(await plugin.exiledeck_price(result["serial"], "Standard", []),
                                 {"exchange": {"total": 13}})
                quote.assert_called_once_with("신성한 오브", "Standard", 3)
            self.assertTrue(await plugin.exiledeck_bind(""))
            self.assertIsNone(plugin.price_pad)
            self.assertIsNone(plugin.overlay)
            await plugin._unload()
