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
        self.price_lock = Lock()

    async def _unload(self):
        self._detach_price_pad()

    def _detach_price_pad(self):
        if self.price_pad:
            self.price_pad.stop()
        self.overlay = self.price_pad = None

    async def exiledeck_bind(self, key):
        if key == "":
            self._detach_price_pad()
            return True
        from exiledeck import Overlay
        from exiledeck.buttons import BUTTONS, PricePad
        import decky
        if not isinstance(key, str) or key not in BUTTONS:
            return False
        if not self.price_pad:
            self.price_pad = PricePad(lambda button: decky.emit("exiledeck_button", button))
        self.overlay = Overlay(self.manager.base)
        return self.price_pad.select(key)

    async def _price_call(self, method, *args):
        binding = self.overlay
        # Cancelling the Decky call does not stop its worker. Keep the lock there.
        def run():
            if not self.price_lock.acquire(blocking=False):
                return {"error": "시세 조회 중입니다. 잠시 후 다시 눌러 주세요."}
            try:
                if binding is not self.overlay:
                    return {"inactive": True, "error": "시세 조회 설정이 변경됐습니다. 다시 시도해 주세요."}
                return method(*args)
            finally:
                self.price_lock.release()

        try:
            return await asyncio.to_thread(run)
        except ValueError as error:
            return {"error": str(error)}
        except Exception:
            return {"error": "시세 조회 중 오류가 발생했습니다. 다시 시도해 주세요."}

    async def exiledeck_leagues(self):
        from exiledeck.economy import leagues
        return await self._price_call(leagues)

    async def exiledeck_capture(self, mode="auto"):
        if not self.overlay:
            return {"inactive": True}
        return await self._price_call(self.overlay.capture, mode)

    async def exiledeck_price(self, serial, league, selected, minimums=None):
        if not self.overlay:
            return {"error": "시세 조회 기능이 꺼져 있습니다."}
        return await self._price_call(self.overlay.lookup, serial, league, selected, minimums)

    async def _call(self, method, *args):
        try:
            async with self.lock:
                return await asyncio.to_thread(getattr(self.manager, method), *args)
        except Exception as error:
            return {'ok': False, 'error': str(error)}

    async def status(self, user): return await self._call('status', user)
    async def installation_dependencies(self, user): return await self._call('installation_dependencies', user)
    async def prepare_install(self, user): return await self._call('prepare_install', user)
    async def finish_install(self, user, appid): return await self._call('finish_install', user, appid)
    async def prepare_remove(self, user): return await self._call('prepare_remove', user)
    async def finish_remove(self, user, appid): return await self._call('finish_remove', user, appid)
    async def artwork(self, name): return await self._call('artwork', name)
