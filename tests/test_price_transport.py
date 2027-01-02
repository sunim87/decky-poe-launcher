"""Real http.client parsing over in-memory or loopback replies. No outside network access."""
from http.client import HTTPConnection, HTTPResponse, IncompleteRead
import io
import json
import socket
import ssl
import threading
import time
import unittest
from unittest.mock import Mock, patch

from price_check import economy, trade


def reply(data, *, missing=0, cut=0, framing="length", status=200, headers=""):
    raw = data if isinstance(data, bytes) else json.dumps(data).encode()
    head = f"HTTP/1.1 {status} Reply\r\n{headers}"
    if framing == "length":
        head += f"Content-Length: {len(raw) + missing}\r\n"
    elif framing == "chunked":
        head += "Transfer-Encoding: chunked\r\n"
    body = raw[:len(raw) - cut]
    if framing == "chunked":
        body = b"%x\r\n%s\r\n%s" % (len(raw), body, b"" if cut else b"0\r\n\r\n")
    sock = Mock()
    sock.makefile.return_value = io.BytesIO(head.encode() + b"\r\n" + body)
    response = HTTPResponse(sock)
    response.begin()
    return response


LEAGUES = {"economyLeagues": [{"name": "Standard"}]}
PRICES = {"core": {"primary": "divine", "rates": {"chaos": 20}}, "items": [], "lines": []}
SEARCH = {"id": "q", "result": ["a"], "total": 1}
FETCH = {"result": [{"id": "a", "listing": {"price": {"currency": "chaos", "amount": 7}}}]}
NAMES = {"result": [{"id": "Standard", "text": "Standard", "realm": "poe2"}]}
CUT = (dict(missing=500), dict(cut=3), dict(cut=3, framing="none"), dict(cut=3, framing="chunked"))


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(trade, "_guard", trade.TradeLimits()))
        self.enterContext(patch.object(economy, "_retry_at", 0))
        self.clock = Mock(return_value=100.0)
        for module in (trade, economy):
            self.enterContext(patch.object(module, "monotonic", self.clock))
        self.connect = Mock()
        for module in (trade, economy):
            self.enterContext(patch.object(module, "HTTPSConnection", return_value=self.connect))
        for clear in (trade._WAIT.clear, trade.leagues.cache_clear, trade._listings.cache_clear,
                      economy._league_names.cache_clear, economy._prices.cache_clear):
            clear()
            self.addCleanup(clear)

    def replies(self, *responses):
        self.connect.request.reset_mock()
        self.connect.getresponse.side_effect = responses

    def check(self, fetch, before, data, after, value):
        """A short reply at each stage is an error, is not cached and does not block the next one."""
        for short in CUT:
            with self.subTest(short=short):
                self.replies(*map(reply, before), reply(data, **short))
                with self.assertRaises(ValueError) as caught:
                    fetch()
                self.assertNotIsInstance(caught.exception, economy.RetryLater)
                self.clock.return_value += 1000
                self.replies(*map(reply, before), reply(data), *map(reply, after))
                self.assertEqual(value(fetch()), value(fetch()))
                self.assertEqual(self.connect.request.call_count, len(before) + 1 + len(after))
                self.clock.return_value += 1000
        for framing in ("length", "none", "chunked"):
            with self.subTest(framing=framing):
                self.replies(*map(reply, before), reply(data, framing=framing), *map(reply, after))
                fetch()
                self.clock.return_value += 1000

    def test_short_search_and_details_are_not_prices(self):
        def fetch():
            return trade._listings("global", "Standard", "{}")
        self.check(fetch, [], SEARCH, [FETCH], lambda quote: quote["groups"][0]["median"])
        self.check(fetch, [SEARCH], FETCH, [], lambda quote: quote["groups"][0]["median"])
        self.check(fetch, [], {"result": [], "total": 0}, [], lambda quote: quote["matches"])

    def test_short_league_lists_are_not_kept(self):
        self.check(lambda: trade.leagues("global"), [], NAMES, [], dict)
        self.check(economy.leagues, [], LEAGUES, [], list)

    def test_short_estimates_are_not_prices(self):
        def fetch():
            economy._league_names.cache_clear()
            return economy.quote("신성한 오브", "Standard")
        for short in CUT:
            with self.subTest(short=short):
                economy._prices.cache_clear()
                self.replies(reply(LEAGUES), reply(PRICES, **short))
                with self.assertRaises(ValueError):
                    fetch()
                self.replies(reply(LEAGUES), reply(PRICES))
                self.assertEqual(fetch()["amount"], 20)
                self.assertEqual(self.connect.request.call_count, 2)

    def test_wait_ends_by_the_time_of_the_headers(self):
        """Reading the explanation can be interrupted by a suspend."""
        wall = Mock(return_value=5000.0)
        for module in (trade, economy):
            self.enterContext(patch.object(module, "time", wall))
        for slept in (0, 10, 90):
            for status, message in ((400, "invalid item type"), (400, "Unknown league"), (429, "")):
                with self.subTest(slept=slept, status=status, message=message):
                    self.clock.return_value += 1000
                    started = wall.return_value = wall.return_value + 1000
                    response = reply({"error": {"message": message}}, status=status, headers="Retry-After: 61\r\n")
                    read = response.read

                    def slow(size):
                        self.clock.return_value += slept
                        wall.return_value += slept
                        return read(size)
                    response.read = slow
                    self.replies(response, reply({"result": [], "total": 0}))
                    with self.assertRaises(economy.RetryLater) as caught:
                        trade._listings("global", "Standard", "{}")
                    self.assertEqual((caught.exception.retry_after, caught.exception.retry_at), (62, started + 62))
                    if status == 400 and slept == 90:
                        # The server allows a search again. So must the time shown.
                        self.assertLess(caught.exception.retry_at, wall.return_value)
                        trade._listings("global", "Standard", "{}")
                    else:
                        with self.assertRaises(economy.RetryLater) as blocked:
                            trade._listings("global", "Standard", "{}")
                        self.assertEqual(blocked.exception.retry_at, started + 62)
                    trade._listings.cache_clear()

    def test_short_refusal_keeps_the_league_and_its_offers(self):
        refusal = {"error": {"message": "Unknown league"}}
        after = "Retry-After: 61\r\n"
        for market in ("global", "kakao"):
            names = {"result": [{"id": "Season", "text": "Season", "realm": "poe2"}]}
            for body, sizes, known in (
                    (refusal, {}, False), (refusal, {"framing": "none"}, False), (refusal, {"missing": 500}, True),
                    (refusal, {"cut": 3}, True), (refusal, {"cut": 3, "framing": "chunked"}, True),
                    # Longer than any explanation that is read.
                    (json.dumps(refusal).encode().ljust(8193), {}, True)):
                with self.subTest(market=market, sizes=sizes, known=known):
                    self.replies(reply(names), reply(SEARCH), reply(FETCH))
                    trade.leagues(market)
                    kept = trade._listings(market, "Season", "{}")
                    self.clock.return_value += 10
                    self.replies(reply(body, status=400, headers=after, **sizes))
                    with self.assertRaises(economy.RetryLater) as caught:
                        trade._listings(market, "Season", '{"other":1}')
                    self.assertEqual(caught.exception.retry_after, 62)
                    self.assertIn("HTTP 400", caught.exception.message)
                    self.assertEqual(isinstance(caught.exception, trade.UnknownLeague), not known)
                    self.clock.return_value += 62
                    if known:
                        self.replies(reply(SEARCH), reply(FETCH))
                        self.assertEqual(trade.leagues(market), {"Season": "Season"})
                        self.assertIs(trade._listings(market, "Season", "{}"), kept)
                        self.assertEqual(self.connect.request.call_count, 0)
                        self.assertEqual(trade._listings(market, "Season", '{"other":1}')["groups"][0]["median"], 7)
                    else:
                        self.replies(reply(names))
                        trade.leagues(market)
                        self.assertEqual(self.connect.request.call_count, 1)
                    self.clock.return_value += 2000

    def test_oversized_replies_are_still_refused(self):
        self.replies(reply(b" " * (economy._LIMIT + 2)))
        with self.assertRaisesRegex(ValueError, "너무 큽니다"):
            economy.leagues()
        self.replies(reply(b" " * 1_048_578))
        with self.assertRaisesRegex(ValueError, "해석"):
            trade.leagues("global")

    def test_lost_reply_reports_the_limit_that_it_used_up(self):
        def headers(state, windows="300:21600:3600"):
            return f"X-Rate-Limit-Policy: one\r\nX-Rate-Limit-Ip: {windows}\r\nX-Rate-Limit-Ip-State: {state}\r\n"
        empty = {"id": "q", "result": [], "total": 0}
        failures = ((TimeoutError(), "응답 시간이 초과됐습니다"),
                    (ConnectionResetError(), "연결하지 못했습니다"), (IncompleteRead(b""), "연결하지 못했습니다"),
                    (ssl.SSLError(), "보안 연결을 맺지 못했습니다"))
        for failure, text in failures:
            # A price needs two slots in a shared policy, so 298 used ones are the last that still allow it.
            for used, blocked in ((296, False), (298, True)):
                with self.subTest(failure=type(failure).__name__, used=used):
                    trade._guard = trade.TradeLimits()
                    for clear in (trade._WAIT.clear, trade._listings.cache_clear):
                        clear()
                    self.clock.return_value = 10
                    self.replies(reply(empty, headers=headers(f"{used}:21600:0")), failure, reply(empty))
                    trade._request("global", "fetch/a", None)  # Names the shared policy of both routes.
                    trade._guard.routes["global.search"] = "one"
                    self.clock.return_value = 14
                    with self.assertRaisesRegex(ValueError, text) as caught:
                        trade._listings("global", "Standard", "{}")
                    self.assertEqual(isinstance(caught.exception, economy.RetryLater), blocked)
                    self.assertEqual(self.connect.request.call_count, 2)
                    if not blocked:
                        self.assertNotIn("한도", str(caught.exception))
                        continue
                    self.assertRegex(str(caught.exception), "조회 한도에도 도달했습니다")
                    self.assertNotIn("잠시 후", str(caught.exception))
                    # The slots seen at 10 end at 21611. The next press agrees and sends nothing.
                    self.assertEqual(caught.exception.retry_after, 21597)
                    self.clock.return_value = 20
                    with self.assertRaises(economy.RetryLater) as again:
                        trade._listings("global", "Standard", "{}")
                    self.assertEqual(again.exception.retry_after, 21591)
                    self.assertEqual(self.connect.request.call_count, 2)
                    self.clock.return_value = 21611
                    self.assertEqual(trade._listings("global", "Standard", "{}")["matches"], 0)
                    self.assertEqual(self.connect.request.call_count, 3)

    def test_lost_reply_of_each_route_checks_what_the_next_attempt_needs(self):
        for path, body, blocked in (("search/poe2/Standard", "{}", True), ("fetch/a", None, True), ("data/leagues", None, False)):
            with self.subTest(path=path):
                trade._guard = trade.TradeLimits()
                trade._guard.budgets[trade._guard._key("kakao", "search")] = (0, {"ip:60": (1, [150])})
                self.replies(TimeoutError())
                with self.assertRaises(ValueError) as caught:
                    trade._request("kakao", path, body)
                self.assertEqual(isinstance(caught.exception, economy.RetryLater), blocked)
        # A list with its own used up limit waits too.
        trade._guard.budgets["kakao.data"] = (0, {"ip:60": (1, [])})
        self.replies(TimeoutError())
        with self.assertRaises(economy.RetryLater) as caught:
            trade._request("kakao", "data/leagues")
        self.assertEqual(caught.exception.retry_after, 61)

    def blocked_until(self, fetch, end, requests):
        """The failure names the first second at which the next request is really sent."""
        sent = self.connect.request.call_count
        with self.assertRaises(economy.RetryLater) as caught:
            fetch()
        self.assertEqual(self.connect.request.call_count - sent, requests)
        error = caught.exception
        self.assertEqual(self.clock.return_value + error.retry_after, end)
        self.assertEqual(error.retry_at, self.wall.return_value + error.retry_after)
        sent = self.connect.request.call_count
        self.clock.return_value = end - 1
        with self.assertRaises(economy.RetryLater) as again:
            fetch()
        self.assertEqual((again.exception.retry_after, self.connect.request.call_count), (1, sent))
        self.clock.return_value = end
        fetch()
        self.assertGreater(self.connect.request.call_count, sent)
        return error.message

    def fresh(self, now):
        trade._guard = trade.TradeLimits()
        for clear in (trade._WAIT.clear, trade.leagues.cache_clear, trade._listings.cache_clear):
            clear()
        self.clock.return_value = now
        self.wall = self.enterContext(patch.object(economy, "time", return_value=1_800_000_000))

    def test_unusable_reply_reports_the_limit_that_it_used_up(self):
        def prices():
            return trade._listings("global", "Standard", "{}")

        def names():
            return trade.leagues("global")
        empty = {"id": "q", "result": [], "total": 0}
        row = FETCH["result"][0]
        bad = [(data, dict(missing=50)) for data in (empty, FETCH, NAMES)]
        broken = [(b"{", {}), ({"result": None}, {}), ({"error": 1, "result": []}, {}), ([], {}),
                  (b" " * 1_048_577, {}), (empty, dict(cut=3, framing="chunked"))]
        routes = (
            # Earlier replies, a good reply, the structures that only this route can refuse, and the requests of a success.
            (prices, [], [empty], [bad[0], ({"id": "q", "result": [1]}, {}), ({"id": "", "result": ["a"]}, {})]),
            (prices, [SEARCH], [SEARCH, FETCH], [bad[1], ({"result": [row] * 11}, {}), ({"result": [1]}, {}),
                                                 ({"result": [dict(row, listing=None)]}, {})]),
            (names, [], [NAMES], [bad[2], ({"result": []}, {}), ({"result": [1]}, {})]))
        for fetch, before, after, own in routes:
            for data, short in (*own, *broken):
                # A price needs one slot in each of two policies. 300 of 300 leaves none.
                for used, blocked in ((299, False), (300, True)):
                    with self.subTest(fetch=fetch.__name__, before=len(before), data=str(data)[:60], short=short, used=used):
                        self.fresh(10)
                        headers = f"X-Rate-Limit-Ip: 300:21600:3600\r\nX-Rate-Limit-Ip-State: {used}:21600:0\r\n"
                        self.replies(*map(reply, before), reply(data, headers=headers, **short), *map(reply, after))
                        if blocked:
                            message = self.blocked_until(fetch, 21611, len(before) + 1)
                            self.assertRegex(message, "^(거래소 응답을 해석하지|선택한 거래소에서|거래소에 연결하지).*(못했습니다|연결을 확인해 주세요)\\. 조회 한도에도 도달했습니다\\.$")
                        else:
                            with self.assertRaises(ValueError) as caught:
                                fetch()
                            self.assertNotIsInstance(caught.exception, economy.RetryLater)
                            self.assertNotIn("한도", str(caught.exception))
                            self.clock.return_value += 3
                            fetch()

    def test_excluded_offers_report_the_used_up_limit_with_their_reason(self):
        self.fresh(10)
        other = {"result": [dict(FETCH["result"][0], item={"league": "Other"})]}
        headers = "X-Rate-Limit-Ip: 300:21600:3600\r\nX-Rate-Limit-Ip-State: 300:21600:0\r\n"
        self.replies(reply(SEARCH), reply(other), reply(SEARCH), reply(other, headers=headers), reply(SEARCH), reply(FETCH))
        with self.assertRaises(ValueError) as plain:
            trade._listings("global", "Standard", "{}")
        self.assertNotIsInstance(plain.exception, economy.RetryLater)
        self.clock.return_value = 20  # The details read at 10 hold the slot that ends first.
        message = self.blocked_until(lambda: trade._listings("global", "Standard", "{}"), 21611, 2)
        self.assertEqual(message, str(plain.exception) + " 조회 한도에도 도달했습니다.")

    def test_short_limits_never_announce_a_time_before_the_manual_interval(self):
        empty = {"id": "q", "result": [], "total": 0}
        for failure in (ConnectionResetError(), TimeoutError(), IncompleteRead(b""), {"result": None}):
            # The first search at 100 frees its slot at 111. Searches may start 3 seconds apart.
            for started, lasted, end in ((110, 0, 113), (109, 0, 112), (108, 0, 111), (105, 0, 111),
                                         (109, 1, 112), (107, 3, 111), (106, 4, 111)):
                with self.subTest(failure=str(failure)[:30], started=started, lasted=lasted):
                    self.fresh(100)
                    self.replies(reply(empty, headers="X-Rate-Limit-Ip: 2:10:30\r\nX-Rate-Limit-Ip-State: 1:10:0\r\n"))
                    trade._listings("global", "Standard", "{}")
                    self.clock.return_value = started

                    def answer():
                        self.clock.return_value = started + lasted
                        if isinstance(failure, Exception):
                            raise failure
                        return reply(failure)
                    self.replies()
                    answers = iter((answer, lambda: reply(empty)))
                    self.connect.getresponse.side_effect = lambda: next(answers)()
                    with self.assertRaises(economy.RetryLater) as caught:
                        trade._listings("global", "Standard", "{1}")
                    self.assertEqual(started + lasted + caught.exception.retry_after, end)
                    # Another market and the league list keep their own pace.
                    self.assertNotIn("kakao", trade._WAIT)
                    trade._guard.check("kakao", started + lasted, "data")
                    self.clock.return_value = end - 1
                    with self.assertRaises(economy.RetryLater):
                        trade._listings("global", "Standard", "{1}")
                    self.assertEqual(self.connect.request.call_count, 1)
                    self.clock.return_value = end
                    trade._listings("global", "Standard", "{1}")
                    self.assertEqual(self.connect.request.call_count, 2)

    def test_interval_alone_is_not_reported_as_a_limit(self):
        for failure in (ConnectionResetError(), TimeoutError(), reply({"result": None})):
            self.fresh(100)
            self.replies(failure, reply({"result": [], "total": 0}))
            with self.assertRaises(ValueError) as caught:
                trade._listings("global", "Standard", "{}")
            self.assertNotIsInstance(caught.exception, economy.RetryLater)
            self.assertNotIn("한도", str(caught.exception))
            # The interval itself is unchanged.
            with self.assertRaises(economy.RetryLater) as again:
                trade._listings("global", "Standard", "{}")
            self.assertEqual((again.exception.retry_after, self.connect.request.call_count), (3, 1))

    def test_other_short_waits_include_the_manual_interval(self):
        penalty = "X-Rate-Limit-Ip: 9:10:1\r\nX-Rate-Limit-Ip-State: 1:10:1\r\n"
        empty = {"id": "q", "result": [], "total": 0}
        # A one-second penalty ends after 2 seconds, on the search itself or on its details.
        for before in ([], [SEARCH]):
            self.fresh(100)
            self.replies(*map(reply, before), reply(FETCH if before else empty, headers=penalty), reply(empty))
            self.blocked_until(lambda: trade._listings("global", "Standard", "{}"), 103, len(before) + 1)
        # A search reply can use up the policy that it shares with the details.
        self.fresh(100)
        trade._guard.routes = {"global.search": "one", "global.fetch": "one"}
        self.replies(reply(SEARCH, headers="X-Rate-Limit-Policy: one\r\nX-Rate-Limit-Ip: 2:1:1\r\nX-Rate-Limit-Ip-State: 2:1:0\r\n"),
                     reply(empty))
        self.blocked_until(lambda: trade._listings("global", "Standard", "{}"), 103, 1)
        # The league list has no manual interval.
        self.fresh(100)
        trade._WAIT["global"] = 103
        self.replies(reply(NAMES, headers=penalty), reply(NAMES))
        self.blocked_until(lambda: trade.leagues("global"), 102, 1)

    def test_request_that_was_never_sent_uses_no_slot(self):
        trade._guard.budgets["trade-search-request-limit"] = (0, {"ip:60": (1, [])})
        self.connect.request.side_effect = ConnectionRefusedError()
        self.addCleanup(setattr, self.connect.request, "side_effect", None)
        with self.assertRaises(ValueError) as caught:
            trade._request("global", "search/poe2/Standard", "{}")
        self.assertNotIsInstance(caught.exception, economy.RetryLater)
        self.assertEqual(trade._guard.budgets["trade-search-request-limit"], (0, {"ip:60": (1, [])}))

    def test_refused_search_keeps_its_wait_when_the_explanation_is_lost(self):
        for problem in (TimeoutError("PRIVATE"), IncompleteRead(b"PRIVATE Unknown league"), ConnectionResetError("PRIVATE")):
            with self.subTest(problem=type(problem).__name__):
                refused = reply({}, status=400, headers="Retry-After: 120\r\n")
                refused.read = Mock(side_effect=problem)
                self.replies(refused)
                with self.assertRaises(economy.RetryLater) as first:
                    trade._listings("global", "Standard", "{}")
                self.assertEqual(first.exception.retry_after, 121)
                self.assertNotIsInstance(first.exception, trade.UnknownLeague)
                self.assertIn("HTTP 400", first.exception.message)
                self.assertNotIn("PRIVATE", first.exception.message)
                with self.assertRaises(economy.RetryLater) as blocked:
                    trade._listings("global", "Standard", "{}")
                self.assertEqual(blocked.exception.retry_after, 121)
                self.assertEqual(self.connect.request.call_count, 1)
                self.clock.return_value += 121
                self.replies(reply(SEARCH), reply(FETCH))
                self.assertEqual(trade._listings("global", "Standard", "{}")["groups"][0]["median"], 7)
                trade._listings.cache_clear()
                self.clock.return_value += 1000


if __name__ == "__main__":
    unittest.main()

class TimeLimitTests(unittest.TestCase):
    """A loopback server that keeps every single read inside the socket timeout."""
    def serve(self, *pieces, pause=.05):
        server = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)

        def run():
            for data in pieces:
                try:
                    client, _ = server.accept()
                except OSError:
                    return
                with client:
                    client.recv(65536)
                    try:
                        for part in data:
                            client.sendall(part)
                            time.sleep(pause)
                    except OSError:
                        pass  # The reader has given up, as intended.
        threading.Thread(target=run, daemon=True).start()
        return lambda host, timeout, **_: HTTPConnection("127.0.0.1", server.getsockname()[1], timeout=timeout)

    def test_trickling_reply_ends_and_the_next_lookup_works(self):
        head = b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n"
        good = json.dumps({"result": [], "total": 0, "id": "q"}).encode()
        whole = [head % len(good) + good]
        for name, slow in (("body", [head % 500, *[b" "] * 400]), ("headers", [b"HTTP/1.1 200 OK\r\n", *[b"X-A: b\r\n"] * 90])):
            for module, call in ((economy, lambda: economy._get("x")), (trade, lambda: trade._request("global", "search/x", "{}"))):
                with self.subTest(name=name, module=module.__name__), patch.object(economy, "_TOTAL", .5), \
                        patch.object(economy, "_retry_at", 0), patch.object(trade, "_guard", trade.TradeLimits()), \
                        patch.object(module, "HTTPSConnection", self.serve(slow, whole)):
                    started = time.monotonic()
                    with self.assertRaisesRegex(ValueError, "시간이 초과"):
                        call()
                    self.assertLess(time.monotonic() - started, 3)
                    self.assertEqual(call()["total"], 0)
        self.assertFalse([t for t in threading.enumerate() if isinstance(t, threading.Timer) and not t.finished.is_set()])
