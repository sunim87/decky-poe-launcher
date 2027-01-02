import asyncio
import os
from pathlib import Path
import sys
from threading import Lock

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from manager import Manager


class Plugin:
    async def _main(self):
        self.manager = Manager(ROOT, os.environ.get('DECKY_USER_HOME', '/home/deck'))
        self.lock = asyncio.Lock()
        self.price_pad = self.overlay = None
        self.price_generation = 0
        self.price_lock = Lock()

    async def _unload(self):
        self._detach_price_pad()

    def _detach_price_pad(self):
        # Forget the old input first. A failed stop must not block the next bind.
        pad, self.price_pad, self.overlay = self.price_pad, None, None
        if pad:
            try:
                pad.stop()
            except Exception:
                import decky
                decky.logger.exception("Price check input did not stop cleanly")

    async def price_check_bind(self, key, generation=0):
        if key == "":
            # After a reload, the old frontend's release can arrive behind the new bind.
            if not generation or generation == self.price_generation:
                self._detach_price_pad()
            return True
        from price_check import Overlay
        from price_check.buttons import BUTTONS, PricePad
        import decky
        if not isinstance(key, str) or key not in BUTTONS:
            return False
        if generation and generation == self.price_generation and self.price_pad:
            # The same selection looks for a controller that was missing before.
            # Keep the overlay, because a price window may be open.
            try:
                return self.price_pad.select(key)
            except Exception:
                decky.logger.exception("Price check input could not start")
                return False
        self._detach_price_pad()
        # A message already on its way must stay recognizable after the next selection.
        pad = PricePad(lambda button: decky.emit("price_check_button", button, generation))
        self.overlay = Overlay(self.manager.base)
        self.price_pad = pad
        self.price_generation = generation
        try:
            return pad.select(key)
        except Exception:
            # The overlay stays. The frontend then uses Steam Input, as for False.
            decky.logger.exception("Price check input could not start")
            return False

    async def _price_call(self, method, *args, bound=True):
        binding = self.overlay
        inactive = {"inactive": True, "captureExpired": True,
                    "error": "시세 조회 설정이 변경됐습니다. 다시 시도해 주세요."}

        # Cancelling the Decky call does not stop its worker. Keep the lock there.
        def run():
            if not self.price_lock.acquire(blocking=False):
                return {"error": "시세 조회 중입니다. 잠시 후 다시 눌러 주세요."}
            try:
                if bound and binding is not self.overlay:
                    return inactive
                return method(*args)
            finally:
                self.price_lock.release()

        try:
            result = await asyncio.to_thread(run)
        except ValueError as error:
            from price_check import CaptureExpired
            from price_check.capture import CopyFailed
            from price_check.economy import RetryLater
            from price_check.trade import UnknownLeague
            if isinstance(error, RetryLater):
                result = {"error": error.message, "retryAfter": error.retry_after, "retryAt": error.retry_at}
            else:
                result = {"error": str(error)}
            if isinstance(error, CopyFailed):
                import decky
                # A fixed word in this plugin's own log file. No item, window or account data.
                decky.logger.warning("Item copy failed: %s", error.reason)
            if isinstance(error, CaptureExpired):
                result["captureExpired"] = True
            elif isinstance(error, UnknownLeague):
                result["leagueMissing"] = True
        except Exception:
            result = {"error": "시세 조회 중 오류가 발생했습니다. 다시 시도해 주세요."}
        # A handler may have been detached while the worker was copying or fetching.
        if bound and binding is not self.overlay:
            return inactive
        return result

    async def price_check_leagues(self, mode="auto"):
        from price_check import active_game
        from price_check.trade import leagues

        def read():
            if mode not in ("auto", "global", "kakao"):
                raise ValueError("거래소를 다시 선택해 주세요.")
            game = active_game(self.manager.base) if mode == "auto" else None
            if mode == "auto" and not game:
                raise ValueError("POE2 실행 후 다시 불러오거나 거래소를 직접 선택해 주세요.")
            market = game[2] if game else mode
            names = leagues(market)
            if game and active_game(self.manager.base) != game:
                raise ValueError("실행 중인 게임이 변경됐습니다. 리그 목록을 다시 불러와 주세요.")
            return {"market": market, "choices": [{"data": k, "label": v} for k, v in names.items()]}

        return await self._price_call(read, bound=False)

    async def price_check_capture(self, mode="auto", advanced=False):
        if not self.overlay:
            return {"inactive": True}
        return await self._price_call(self.overlay.capture, mode, advanced)

    async def price_check_quote(self, serial, league, selected, minimums=None, estimate=False, broader=False, options=None):
        if not self.overlay:
            return {"error": "시세 조회 기능이 꺼져 있습니다."}
        return await self._price_call(self.overlay.lookup, serial, league, selected, minimums, estimate, broader, options)

    async def _call(self, method, *args):
        try:
            async with self.lock:
                return await asyncio.to_thread(getattr(self.manager, method), *args)
        except Exception as error:
            return {'ok': False, 'error': str(error)}

    async def status(self, user): return await self._call('status', user)
    async def installation_dependencies(self, user): return await self._call('installation_dependencies', user)
    async def prepare_install(self, user, created=None): return await self._call('prepare_install', user, created)
    async def finish_install(self, user, appid): return await self._call('finish_install', user, appid)
    async def prepare_remove(self, user): return await self._call('prepare_remove', user)
    async def finish_remove(self, user, appid): return await self._call('finish_remove', user, appid)
    async def artwork(self, name): return await self._call('artwork', name)
