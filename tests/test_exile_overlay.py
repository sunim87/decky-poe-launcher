import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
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
    def test_korean_rare_private_and_option_selection(self):
        item = items.parse(RING.replace("\n", "\r\n"))
        self.assertEqual(item["selected"], [0, 1])
        self.assertEqual(item["mods"][0]["minimum"], 80)
        self.assertEqual(item["mods"][1]["minimum"], 31)
        self.assertEqual(item["mods"][2]["id"].split(".")[0], "implicit")
        q = json.loads(trade.query(item, [1]))["query"]
        self.assertNotIn("name", q)
        self.assertNotIn("메모", str(item))
        self.assertEqual(q["type"], "Gold Ring")
        self.assertEqual(q["stats"][0]["filters"], [
            {"id": "explicit.stat_3372524247", "value": {"min": 31}}])
        self.assertTrue(str(q).isascii())

    def test_currency_and_unique(self):
        self.assertEqual(items.parse(CURRENCY)["stack"], 3)
        item = items.parse("아이템 희귀도: 고유\n헤드헌터\n무거운 허리띠\n--------\n타락")
        q = json.loads(trade.query(item, []))["query"]
        self.assertEqual((q["name"], q["type"]), ("Headhunter", "Heavy Belt"))
        self.assertEqual(q["filters"]["misc_filters"]["filters"]["corrupted"], {"option": "true"})

    def test_other_types(self):
        normal = items.parse("아이템 희귀도: 일반\n상급 황금 반지\n--------\n아이템 레벨: 80")
        self.assertEqual(normal["base"], "Gold Ring")
        magic = items.parse("아이템 희귀도: 마법\n민첩한 루비 반지\n--------\n이동 속도 20% 증가")
        self.assertEqual(magic["base"], "Ruby Ring")
        self.assertEqual(magic["mods"][0]["minimum"], 16)
        gem = items.parse("아이템 종류: 스킬 젬\n아이템 희귀도: 젬\n미가공 스킬 젬\n--------\n레벨: 15")
        self.assertEqual(gem["base"], "Uncut Skill Gem (Level 15)")

    def test_unknown_items_do_not_fall_back_to_unrelated_prices(self):
        for text in ("", "복사한 문장", RING + "\n미확인", RING.replace("황금 반지", "임의 반지")):
            with self.assertRaises(ValueError):
                items.parse(text)

    def test_korean_numeric_literals_and_overlapping_names(self):
        text = RING.split("생명력")[0] + "생명력 최대치 +95(90-99)\n1초마다 생명력 25 재생"
        self.assertEqual([m["minimum"] for m in items.parse(text)["mods"]], [76, 20])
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
        get.side_effect = [{"id": "x" * 234, "result": ["abc"] * 30}, {"result": [
            {"listing": {"account": "PRIVATE", "price": {"currency": c, "amount": n}}}
            for c, n in [("exalted", 1), ("exalted", 3), ("divine", 1), ("chaos", -2), ("chaos", True)]]}]
        with patch("exiledeck.trade.monotonic", return_value=100):
            reply = trade.price(self.item, "Standard", [0, 1])
            self.assertEqual(reply, trade.price(self.item, "Standard", [1, 0]))
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args.args[1].count("abc"), 10)
        self.assertNotIn("PRIVATE", str(reply))
        self.assertEqual(len(reply["rows"]), 3)
        self.assertEqual([g["median"] for g in reply["groups"]], [2, 1])

    @patch("exiledeck.trade._request")
    def test_no_hidden_retries_or_league_switches(self, get):
        get.return_value = {"result": []}
        with patch("exiledeck.trade.monotonic", return_value=1234):
            self.assertEqual(trade.price(self.item, "Standard", [1])["rows"], [])
            with self.assertRaisesRegex(ValueError, "3초"):
                trade.price(self.item, "Standard", [])
        self.assertEqual(get.call_count, 1)

    @patch("exiledeck.trade.HTTPSConnection")
    def test_network_errors_and_backoff(self, constructor):
        response = constructor.return_value.getresponse.return_value
        response.status = 429
        response.getheader.side_effect = lambda name, default: {"Retry-After": "150"}.get(name, default)
        with self.assertRaisesRegex(ValueError, "한도"):
            trade.price(self.item, "Standard", [])
        with self.assertRaisesRegex(ValueError, "조회 간격"):
            trade.price(self.item, "Standard", [0])
        self.assertEqual(constructor.call_count, 1)
        constructor.return_value.close.assert_called_once()
        self.assertNotIn("Cookie", constructor.return_value.request.call_args.kwargs["headers"])

    @patch("exiledeck.trade.HTTPSConnection")
    def test_invalid_selection_never_triggers_search(self, constructor):
        for selected in (["explicit.stat_1"], [0, 0], [-1], [23], [False], None):
            with self.assertRaises(ValueError):
                trade.price(self.item, "Standard", selected)
        constructor.assert_not_called()

    @patch("exiledeck.economy._known", ("Verified Season",))
    @patch("exiledeck.economy.leagues", side_effect=ValueError("network error"))
    @patch("exiledeck.trade._request", return_value={"result": []})
    def test_exchange_outage_does_not_redirect_a_verified_trade_league(self, request, leagues):
        trade.price(self.item, "Verified Season", [])
        self.assertIn("Verified%20Season", request.call_args.args[1])
        with self.assertRaises(ValueError):
            trade.price(self.item, "Unknown", [])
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
                self.assertEqual(active_game(base), (123, token))
                (folder / "ready").write_bytes(b"b" * 32)
                self.assertIsNone(active_game(base))

    @patch("exiledeck.capture.capture_item", return_value=RING)
    @patch("exiledeck.active_game")
    def test_no_key_without_poe2_no_reuse_after_exit(self, game, capture):
        overlay = Overlay(Path("."))
        game.return_value = None
        self.assertTrue(overlay.capture()["inactive"])
        capture.assert_not_called()
        game.return_value = (2048, b"a")
        result = overlay.capture()
        capture.assert_called_once_with(2048)
        game.return_value = (2048, b"b")
        with self.assertRaisesRegex(ValueError, "만료"):
            overlay.lookup(result["serial"], "Standard", [])


class PluginTests(unittest.IsolatedAsyncioTestCase):
    async def test_native_input_and_steam_fallback(self):
        d = Mock(emit=AsyncMock())
        with patch.dict(sys.modules, decky=d), patch("exiledeck.buttons.PricePad.select", return_value=False):
            plugin = Plugin()
            await plugin._main()
            self.assertEqual(await plugin.exiledeck_capture(), {"inactive": True})
            self.assertFalse(await plugin.exiledeck_bind("L5"))
            await plugin.price_pad.press("L5")
            d.emit.assert_awaited_once_with("exiledeck_button", "L5")
            with patch("exiledeck.active_game", return_value=(1, b"t")), \
                    patch("exiledeck.capture.capture_item", return_value=CURRENCY), \
                    patch("exiledeck.economy.quote", return_value={"total": 13}) as quote:
                result = await plugin.exiledeck_capture()
                self.assertEqual(await plugin.exiledeck_price(result["serial"], "Standard", []),
                                 {"exchange": {"total": 13}})
                quote.assert_called_once_with("신성한 오브", "Standard", 3)
            self.assertTrue(await plugin.exiledeck_bind(""))
            self.assertIsNone(plugin.price_pad)
            self.assertIsNone(plugin.overlay)
            await plugin._unload()
