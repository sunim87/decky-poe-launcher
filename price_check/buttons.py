"""Read only the chosen button from a supported handheld's DeckState reports."""

import asyncio
from contextlib import suppress
import os
from pathlib import Path


# Byte and bit in the 64-byte report, including the header.
# https://github.com/torvalds/linux/blob/master/drivers/hid/hid-steam.c
BUTTONS = {
    'L5': ((9, 128),), 'R5': ((10, 1),),
    'L4': ((13, 2),), 'R4': ((13, 4),),
    'L3': ((10, 64),), 'R3': ((11, 4),),
}
BUTTONS['L3+R3'] = BUTTONS['L3'] + BUTTONS['R3']


def _controller(info):
    if 'HID_ID=0003:000028DE:000012FB' in info:
        # InputPlumber's Steam Deck-compatible controller on Legion Go 2.
        return 'HID_NAME=Legion Go 2 Controller' in info
    # On a Deck only USB interface 2 carries controller reports.
    return ('HID_ID=0003:000028DE:00001205' in info and
            any(line.startswith('HID_PHYS=usb-') and line.endswith('/input2') for line in info))


class PricePad:
    def __init__(self, press):
        self.press = press
        self.fd = self.key = self.held = self.pending = self.retry = None
        self.announced = True

    def select(self, key):
        if key and key == self.key and self.fd is not None:
            return True  # Selected again while it works.
        self.stop()
        if key == '':
            return True
        if not isinstance(key, str) or key not in BUTTONS:
            return False
        return self._open(key)

    def _open(self, key):
        for device in Path('/sys/class/hidraw').glob('hidraw[0-9]*'):
            try:
                info = (device / 'device/uevent').read_text(errors='replace').splitlines()
                if not _controller(info):
                    continue
                self.fd = os.open('/dev/' + device.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
                self.key = key
                asyncio.get_running_loop().add_reader(self.fd, self.receive)
                return True
            except (OSError, RuntimeError):  # Includes unsupported or closed event loops.
                self._close()
        return False

    async def _reconnect(self, key):
        # A controller can drop out briefly, for example while the device resumes.
        # Back off to one short look at the device list every 30 seconds.
        delay = 1
        while True:
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)
            if self._open(key):
                break
        # The frontend ignores this button until it knows that the controller is back.
        self.announced = False
        for delay in (1, 2, 4, 8, 0):
            # Never let an unsent disconnect overtake this message.
            if self.pending and not self.pending.done():
                await asyncio.wait({self.pending})
            if not self.announced:
                self.pending = asyncio.create_task(self._emit('ready'))
                await asyncio.wait({self.pending})
            if self.announced:
                break
            await asyncio.sleep(delay)

    async def _emit(self, key):
        # A stalled Decky connection must not block all subsequent presses.
        # Expire just this send, without retrying stale input on reconnect.
        timeout = asyncio.get_running_loop().call_later(2, asyncio.current_task().cancel)
        try:
            # Nobody waits for this task, so any failure must end here. Cancelling still works.
            with suppress(Exception):
                await self.press(key)
                if key == 'ready':
                    self.announced = True
        finally:
            timeout.cancel()

    def receive(self):
        if self.fd is None:
            return
        try:
            report = os.read(self.fd, 64)
        except BlockingIOError:
            return
        except OSError:
            report = b''
        if not report:
            key = self.key
            self.stop()
            # Use Steam Input until the controller is back.
            self.pending = asyncio.create_task(self._emit(''))
            self.retry = asyncio.create_task(self._reconnect(key))
            return
        if len(report) != 64 or report[2] != 9:
            return
        buttons = BUTTONS[self.key]
        index, mask = buttons[0]
        down = bool(report[index] & mask)
        if down and len(buttons) == 2:
            index, mask = buttons[1]
            down = bool(report[index] & mask)
        if down and self.held is False and (self.pending is None or self.pending.done()):
            # An unannounced press would be ignored. Steam Input may have counted it, so
            # announce the controller instead of sending both.
            self.pending = asyncio.create_task(self._emit(self.key if self.announced else 'ready'))
        self.held = down

    def _close(self):
        if self.fd is not None:
            # Decky may already have stopped its event loop during teardown.
            with suppress(OSError, RuntimeError):
                asyncio.get_running_loop().remove_reader(self.fd)
            with suppress(OSError):
                os.close(self.fd)
        self.fd = self.key = self.held = None

    def stop(self):
        self._close()
        for task in (self.pending, self.retry):
            if task and not task.done():
                with suppress(RuntimeError):
                    task.cancel()
        self.pending = self.retry = None
        self.announced = True
