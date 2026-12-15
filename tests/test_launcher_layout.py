import hashlib
import os
from pathlib import Path
import struct
import unittest
from zipfile import ZipFile

from scripts.launcher_layout import LAUNCHER, SOURCE_SHA256, page_aligned_launcher


class LauncherLayoutTests(unittest.TestCase):
    def test_unknown_builds_are_left_untouched(self):
        data = b"unknown executable"
        self.assertIs(page_aligned_launcher(data), data)

    def test_packaged_electron_layout(self):
        source = Path(os.environ.get("POE_TEST_RUNTIME", "bin/launcher.zip"))
        if not source.is_file():
            self.skipTest("requires local unsigned runtime")
        with ZipFile(source) as archive:
            original = archive.read(LAUNCHER)
        if hashlib.sha256(original).hexdigest() != SOURCE_SHA256:
            self.skipTest("requires the reference Electron build")
        aligned = page_aligned_launcher(original)
        self.assertGreater(len(aligned), len(original))
        self.assertIs(page_aligned_launcher(aligned), aligned)
        pe, = struct.unpack_from("<I", original, 60)
        count, = struct.unpack_from("<H", original, pe + 6)
        opt = pe + 24
        table = opt + struct.unpack_from("<H", original, pe + 20)[0]
        self.assertEqual(struct.unpack_from("<II", aligned, opt + 32), (4096, 4096))
        self.assertEqual(struct.unpack_from("<I", aligned, opt + 60)[0], 4096)
        self.assertEqual(original[opt + 16:opt + 32], aligned[opt + 16:opt + 32])
        self.assertEqual(original[opt + 112:table], aligned[opt + 112:table])
        debug, = struct.unpack_from("<I", original, opt + 112 + 48)
        old, new = memoryview(original), memoryview(aligned)
        checked_debug = False
        for i in range(count):
            pos = table + 40 * i
            self.assertEqual(old[pos:pos + 16], new[pos:pos + 16])
            self.assertEqual(old[pos + 24:pos + 40], new[pos + 24:pos + 40])
            rva, size, before = struct.unpack_from("<III", old, pos + 12)
            padded, after = struct.unpack_from("<II", new, pos + 16)
            self.assertEqual((padded % 4096, after % 4096), (0, 0))
            self.assertTrue(size <= padded < size + 4096)
            self.assertFalse(any(new[after + size:after + padded]))
            if rva <= debug < rva + size:
                pointer = debug - rva + 24
                size_debug, _, a = struct.unpack_from("<III", old, before + pointer - 8)
                b, = struct.unpack_from("<I", new, after + pointer)
                self.assertEqual(old[a:a + size_debug], new[b:b + size_debug])
                self.assertEqual(old[before:before + pointer], new[after:after + pointer])
                before += pointer + 4
                after += pointer + 4
                size -= pointer + 4
                checked_debug = True
            self.assertTrue(old[before:before + size] == new[after:after + size])
        self.assertTrue(checked_debug)
