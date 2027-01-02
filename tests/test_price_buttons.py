"""Synthetic controller reports only. No hardware or game access."""
import asyncio
import gc
from contextlib import contextmanager
import unittest
from unittest.mock import AsyncMock, Mock, patch

from price_check.buttons import PricePad, _controller


DECK = 'HID_ID=0003:000028DE:00001205'
LEGION = 'HID_ID=0003:000028DE:000012FB'


def report(*bits):
    data = bytearray(64)
    data[2] = 9
    for bit in bits:
        data[8 + bit // 8] |= 1 << (bit % 8)
    return bytes(data)


class ButtonTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.press = AsyncMock()
        self.pad = PricePad(self.press)

    def test_only_handheld_controller_interface(self):
        self.assertTrue(_controller([DECK, 'HID_PHYS=usb-0000:00-3/input2']))
        self.assertFalse(_controller([DECK, 'HID_PHYS=usb-0000:00-3/input1']))
        self.assertTrue(_controller([LEGION, 'HID_NAME=Legion Go 2 Controller']))
        self.assertFalse(_controller([LEGION, 'HID_NAME=Keyboard']))
        self.assertFalse(_controller(['HID_NAME=Legion Go 2 Controller']))

    async def test_physical_button_edges(self):
        for key, bit in [('L5', 15), ('R5', 16), ('L4', 41), ('R4', 42), ('L3', 22), ('R3', 26)]:
            with self.subTest(key=key):
                self.press.reset_mock()
                self.pad = PricePad(self.press)
                self.pad.fd, self.pad.key = 12, key
                # Already held on activation, release, unrelated button,
                # malformed reports, rising edge, repeat, release, new press.
                sequence = [report(bit), report(bit), report(), report(7), b'bad',
                            bytes(64), report(bit), report(bit), report(), report(bit)]
                with patch('price_check.buttons.os.read', side_effect=sequence):
                    for _ in sequence:
                        self.pad.receive()
                        await asyncio.sleep(0)
                self.assertEqual(self.press.await_count, 2)
                self.press.assert_awaited_with(key)

    async def test_chord_and_no_queued_repeats(self):
        self.pad.fd, self.pad.key = 12, 'L3+R3'
        sequence = [report(), report(22), report(26), report(26, 22),
                    report(26, 22), report(), report(22, 26)]
        with patch('price_check.buttons.os.read', side_effect=sequence):
            for _ in sequence:
                self.pad.receive()
        await asyncio.sleep(0)
        self.press.assert_awaited_once_with('L3+R3')

    async def test_disconnected_decky_drops_press_without_replaying_on_reconnect(self):
        self.pad.fd, self.pad.key = 12, 'L5'
        self.press.side_effect = [ConnectionError(), None]
        sequence = [report(), report(15), report(15), report(), report(15)]
        with patch('price_check.buttons.os.read', side_effect=sequence):
            for _ in sequence:
                self.pad.receive()
                await asyncio.sleep(0)
                if self.pad.pending:
                    self.assertIsNone(self.pad.pending.exception())
        self.assertEqual(self.press.await_count, 2)

    async def test_stalled_decky_send_expires_without_swallowing_next_press(self):
        self.pad.fd, self.pad.key = 12, 'L5'
        blocked = asyncio.Event()

        async def slow_send(key):
            await blocked.wait()

        self.press.side_effect = slow_send
        loop = asyncio.get_running_loop()
        with patch.object(loop, 'call_later') as timeout, \
                patch('price_check.buttons.os.read', side_effect=[report(), report(15), report(15), report(), report(15)]):
            self.pad.receive()
            self.pad.receive()
            await asyncio.sleep(0)
            self.assertFalse(self.pad.pending.done())
            timeout.assert_called_once()
            seconds, expire = timeout.call_args.args
            self.assertTrue(0 < seconds <= 3)
            expire()
            await asyncio.sleep(0)
            self.assertTrue(self.pad.pending.done())
            timeout.return_value.cancel.assert_called_once()
            blocked.set()
            self.pad.receive()  # Still held. The missed event must not replay.
            self.press.assert_awaited_once_with('L5')
            self.pad.receive()
            self.pad.receive()
            await self.pad.pending
            self.assertEqual(self.press.await_count, 2)
            self.assertEqual(timeout.return_value.cancel.call_count, 2)

    async def test_any_send_failure_ends_quietly_and_the_next_press_works(self):
        self.pad.fd, self.pad.key = 12, 'L5'
        self.press.side_effect = [RuntimeError('closed'), None]
        unhandled = []
        asyncio.get_running_loop().set_exception_handler(lambda loop, context: unhandled.append(context))
        with patch('price_check.buttons.os.read', side_effect=[report(), report(15), report(), report(15)]):
            for _ in range(4):
                self.pad.receive()
                if self.pad.pending:
                    await asyncio.wait({self.pad.pending})
                    self.assertIsNone(self.pad.pending.exception())
        self.pad.pending = None
        gc.collect()
        await asyncio.sleep(0)
        self.assertEqual((self.press.await_count, unhandled), (2, []))

    async def test_missing_controller_is_opened_by_selecting_again_without_polling(self):
        opened = []

        def open_device(key):
            opened.append(key)
            if len(opened) == 1:
                return False
            self.pad.fd, self.pad.key = 13, key
            return True

        with patch.object(self.pad, '_open', open_device), patch('price_check.buttons.os'), \
                patch.object(asyncio.get_running_loop(), 'remove_reader'):
            self.assertFalse(self.pad.select('L5'))
            # Nothing looks for the device in the meantime.
            self.assertIsNone(self.pad.retry)
            self.assertTrue(self.pad.select('L5'))
            self.assertTrue(self.pad.select('L5'))  # Already open.
            self.assertEqual(opened, ['L5', 'L5'])
            self.pad.stop()

    async def test_register_once_and_release_on_disconnect(self):
        loop = asyncio.get_running_loop()
        with patch('price_check.buttons.Path') as path, patch('price_check.buttons.os') as os, \
                patch.object(loop, 'add_reader') as add, patch.object(loop, 'remove_reader') as remove:
            self.assertFalse(self.pad.select('ENTER'))
            self.assertFalse(self.pad.select([]))
            self.assertTrue(self.pad.select(''))
            path.assert_not_called()
            device = Mock()
            device.name = 'hidraw6'
            device.__truediv__ = Mock(return_value=device)
            device.read_text.return_value = LEGION + '\nHID_NAME=Legion Go 2 Controller'
            path.return_value.glob.return_value = [device]
            os.open.return_value = 12
            self.assertTrue(self.pad.select('L5'))
            os.open.assert_called_once_with('/dev/hidraw6', os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
            add.assert_called_once_with(12, self.pad.receive)
            os.read.assert_not_called()
            os.read.side_effect = [BlockingIOError, OSError]
            self.pad.receive()
            remove.assert_not_called()
            self.pad.receive()
            await asyncio.sleep(0)
            self.press.assert_awaited_once_with('')
            self.pad.stop()
            self.pad.stop()
            remove.assert_called_once_with(12)
            os.close.assert_called_once_with(12)

    async def test_reconnect_reopens_the_same_button_and_ignores_a_held_key(self):
        loop = asyncio.get_running_loop()
        real_sleep = asyncio.sleep
        delays = []

        async def sleep(seconds):
            delays.append(seconds)
            await real_sleep(0)

        def reopen(key):
            if len(delays) < 7:
                return False
            self.pad.fd, self.pad.key = 13, key
            return True

        self.pad.fd, self.pad.key = 12, 'R4'
        with patch('price_check.buttons.os') as os, patch.object(loop, 'remove_reader'), \
                patch('price_check.buttons.asyncio.sleep', sleep), patch.object(self.pad, '_open', reopen):
            os.read.side_effect = [OSError, report(42), report(), report(42)]
            self.pad.receive()
            await self.pad.retry
            await self.pad.pending
            self.assertEqual(delays, [1, 2, 4, 8, 16, 30, 30])
            self.assertEqual([c.args for c in self.press.await_args_list], [('',), ('ready',)])
            for _ in range(3):
                self.pad.receive()
            await self.pad.pending
            self.assertEqual(self.press.await_args.args, ('R4',))
            self.assertEqual(self.press.await_count, 3)
            self.pad.stop()

    @contextmanager
    def reconnected(self, press):
        """Drop and reopen the device. Yield the delays and a function that sends button reports."""
        real_sleep, delays = asyncio.sleep, []

        async def sleep(seconds):
            delays.append(seconds)
            await real_sleep(0)

        def reopen(key):
            self.pad.fd, self.pad.key = 13, key
            return True

        self.press.side_effect = press
        with patch.object(asyncio.get_running_loop(), 'remove_reader'), patch.object(self.pad, '_open', reopen), \
                patch('price_check.buttons.asyncio.sleep', sleep), patch('price_check.buttons.os') as os:
            async def send(*reports):
                for data in reports:
                    os.read.return_value = data
                    self.pad.receive()
                    if self.pad.pending:
                        await asyncio.wait({self.pad.pending})

            self.pad.fd, self.pad.key = 12, 'L5'
            os.read.return_value = b''
            self.pad.receive()
            yield delays, send
            self.pad.stop()

    async def test_lost_ready_is_sent_again_without_replaying_a_press(self):
        for failure in (ConnectionResetError(), TimeoutError(), asyncio.CancelledError()):
            self.press.reset_mock()
            with self.subTest(failure=type(failure).__name__), \
                    self.reconnected([None, failure, failure, None, None]) as (delays, send):
                await self.pad.retry
                # One wait for the device, then one after each failed message.
                self.assertEqual(delays, [1, 1, 2])
                # A key held since before is not a press.
                await send(report(15), report(), report(15))
                self.assertEqual([c.args[0] for c in self.press.await_args_list], ['', 'ready', 'ready', 'ready', 'L5'])

    async def test_ready_retries_end_and_a_later_press_announces_first(self):
        with self.reconnected([None, *[ConnectionResetError()] * 6, None, None]) as (delays, send):
            await self.pad.retry
            self.assertEqual(delays, [1, 1, 2, 4, 8, 0])
            # Steam Input may count these two presses, so neither is sent as a button.
            await send(report(), report(15), report(), report(15), report(), report(15))
            self.assertEqual([c.args[0] for c in self.press.await_args_list], ['', *['ready'] * 7, 'L5'])

    async def test_unbind_stops_announcing(self):
        reached = asyncio.Event()

        async def fail(key):
            if self.press.call_count == 3:  # The third message is on its way.
                reached.set()
                await asyncio.Event().wait()
            if key:
                raise ConnectionResetError

        with self.reconnected(fail):
            await asyncio.wait_for(reached.wait(), 1)
            retry, pending = self.pad.retry, self.pad.pending
            self.pad.select('')
            await asyncio.wait({retry, pending})
            self.assertTrue(retry.cancelled() and pending.cancelled())
            self.assertEqual([c.args[0] for c in self.press.call_args_list], ['', 'ready', 'ready'])

    async def test_unbind_stops_reconnecting(self):
        loop = asyncio.get_running_loop()
        self.pad.fd, self.pad.key = 12, 'L5'
        with patch('price_check.buttons.os') as os, patch.object(loop, 'remove_reader'), \
                patch.object(self.pad, '_open') as reopen:
            os.read.return_value = b''
            self.pad.receive()
            retry = self.pad.retry
            self.pad.select('')
            await asyncio.wait({retry})
            self.assertTrue(retry.cancelled())
            reopen.assert_not_called()

    async def test_shutdown_still_closes_device_when_loop_is_unavailable(self):
        self.pad.fd, self.pad.key, self.pad.held = 12, 'L5', True
        pending = self.pad.pending = Mock()
        pending.done.return_value = False
        pending.cancel.side_effect = RuntimeError('Event loop is closed')
        with patch('price_check.buttons.os.close') as close, \
                patch('price_check.buttons.asyncio.get_running_loop', side_effect=RuntimeError('No running loop')):
            self.pad.stop()
            self.pad.stop()
            close.assert_called_once_with(12)
            pending.cancel.assert_called_once_with()
            self.assertEqual((self.pad.fd, self.pad.key, self.pad.held, self.pad.pending), (None,) * 4)

    async def test_no_open_device_if_loop_does_not_support_readers(self):
        loop = asyncio.get_running_loop()
        with patch('price_check.buttons.Path') as path, patch('price_check.buttons.os') as os, \
                patch.object(loop, 'add_reader', side_effect=NotImplementedError), \
                patch.object(loop, 'remove_reader', side_effect=NotImplementedError):
            device = path.return_value
            device.name = 'hidraw6'
            (device / 'device/uevent').read_text.return_value = LEGION + '\nHID_NAME=Legion Go 2 Controller'
            device.glob.return_value = [device]
            os.open.return_value = 12
            self.assertFalse(self.pad.select('L5'))
            self.assertIsNone(self.pad.fd)
            os.close.assert_called_once_with(12)
            with patch.object(loop, 'add_reader', side_effect=RuntimeError('Event loop is closed')):
                self.assertFalse(self.pad.select('L5'))
            self.assertIsNone(self.pad.fd)
            self.assertEqual(os.close.call_count, 2)

    async def test_unbind_cancels_pending_event(self):
        loop = asyncio.get_running_loop()
        self.pad.fd, self.pad.key = 12, 'L5'
        with patch('price_check.buttons.os') as os, patch.object(loop, 'remove_reader'):
            os.read.side_effect = [report(), report(15)]
            self.pad.receive()
            self.pad.receive()
            self.assertTrue(self.pad.select(''))
            self.pad.receive()
            self.assertEqual(os.read.call_count, 2)
        await asyncio.sleep(0)
        self.press.assert_not_awaited()
