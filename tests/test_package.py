"""Exercise packaging and manual installation with tiny, isolated payloads."""
import hashlib
import importlib.util
import json
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from scripts.package import BIN_FILES, PRICE_CHECK_FILES, FSR, LAUNCHER, PLUGIN_FILES, ROOT, package, replace_outputs


def asar(version):
    """The smallest archive whose package.json electron-builder could have written."""
    manifest = json.dumps({'version': version}).encode()
    header = json.dumps({'files': {'package.json': {'size': len(manifest), 'offset': '0'}}}).encode()
    padded = header + b'\0' * (-len(header) % 4)
    return struct.pack('<4I', 4, len(padded) + 8, len(padded) + 4, len(header)) + padded + manifest


class PackageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / 'plugin'
        self.app = self.root.parent / 'runtime'
        self.installer = self.root.parent / 'Decky-POE-Launcher-v1.0.0.zip'
        for name in (*PLUGIN_FILES, *PRICE_CHECK_FILES, 'dist/index.js', 'release-config.json'):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b'fixture')
        manifest = json.loads((ROOT / 'package.json').read_text(encoding='utf8'))
        manifest['version'] = '1.0.0'
        (self.root / 'package.json').write_text(json.dumps(manifest), encoding='utf8')
        (self.root / 'plugin.json').write_text('{"name":"Decky POE Launcher"}')
        (self.root / 'release-config.json').write_text('{"launcherVersion":"test","build":42}')
        (self.root / 'assets').mkdir()
        for name in ['capsule', 'hero', 'logo', 'wide', 'icon']:
            (self.root / 'assets' / (name + '.png')).write_bytes(b'png')
        assets = self.app / FSR
        assets.mkdir(parents=True)
        for name in ['gamepad_bridge.py', 'launch_memory.py', 'launcher_updater.py']:
            (self.root / name).write_bytes(b'fixture')
            (self.app / 'resources' / name).write_bytes(b'fixture')
        (self.app / LAUNCHER).write_bytes(b'MZ launcher')
        (self.app / 'resources/app.asar').write_bytes(asar('test'))
        self.hashes = {}
        for name in ('OptiScaler.dll', 'OptiScaler.ini', 'amd_fidelityfx_upscaler_dx12.dll'):
            (assets / name).write_bytes(name.encode())
            self.hashes[name] = hashlib.sha256(name.encode()).hexdigest()
        (assets / 'hashes.json').write_text(json.dumps(self.hashes))

    def prepare_beta(self):
        # Build a tiny stand-in for the existing stable files in an isolated directory.
        manifest = self.root / 'package.json'
        manifest.write_text('{"version":"0.1.15"}')
        package(self.root, self.app, False)
        self.stable = self.root.parent / 'Decky-POE-Launcher-v0.1.15.zip'
        self.beta = self.root.parent / 'Decky-POE-Launcher-v0.1.16-beta.6.zip'
        manifest.write_text('{"version":"0.1.16-beta.6"}')
        for name in ('licenses/LICENSE', 'assets/compression.json'):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b'fixture')
        for name in BIN_FILES[1:]:
            file = self.root / 'bin' / name
            file.write_bytes(file.read_bytes() + b'\n')

    def test_price_check_reuses_stable_runtime_without_editing_any_bin_file(self):
        self.prepare_beta()
        originals = {name: (self.root / 'bin' / name).read_bytes() for name in BIN_FILES}
        stable = self.stable.read_bytes()
        for name in ('price_check/__pycache__/mock.pyc', 'price_check/debug.txt', 'dist/local.js', 'licenses/.cache'):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b'not for distribution')
        with self.assertRaisesRegex(ValueError, '--reuse-payload'):
            package(self.root, self.app, False)
        self.assertFalse(self.beta.exists())
        package(self.root, None, True)
        self.assertEqual(stable, self.stable.read_bytes())
        self.assertFalse((self.root.parent / 'Decky-POE-Launcher-ExileDeck-v0.1.16-beta.6.zip').exists())
        prefix = 'decky-poe-launcher/'
        with zipfile.ZipFile(self.beta) as archive:
            self.assertEqual(len(archive.namelist()), len(set(archive.namelist())))
            self.assertFalse(any('exiledeck' in name.lower() for name in archive.namelist()))
            for name in (*PRICE_CHECK_FILES, 'licenses/LICENSE', 'assets/compression.json', 'dist/index.js'):
                self.assertEqual(archive.read(prefix + name), (self.root / name).read_bytes())
            for name, expected in originals.items():
                self.assertEqual(archive.read(prefix + 'bin/' + name), expected)
                self.assertEqual((self.root / 'bin' / name).read_bytes(), expected)
            self.assertNotIn(b'not for distribution', [archive.read(name) for name in archive.namelist()])

    def test_every_price_check_file_is_packaged(self):
        found = {p.relative_to(ROOT).as_posix() for p in (ROOT / 'price_check').iterdir() if p.is_file()}
        self.assertEqual(found, {name for name in PRICE_CHECK_FILES if name.startswith('price_check/')})

    def test_price_check_refuses_missing_module_or_license(self):
        self.prepare_beta()
        for name in PRICE_CHECK_FILES:
            with self.subTest(name=name):
                file = self.root / name
                file.unlink()
                with self.assertRaisesRegex(ValueError, 'Missing Decky file'):
                    package(self.root, self.app, True)
                file.write_bytes(b'fixture')
                self.assertFalse(self.beta.exists())

    def test_price_check_does_not_repair_or_package_mismatched_metadata(self):
        self.prepare_beta()
        self.beta.write_bytes(b'old beta')
        for filename, key in [('launcher-update.json', 'sha256'), ('launcher-update.json', 'size'),
                              ('launcher-update.json', 'url'), ('release.json', 'sha256'),
                              ('release.json', 'build'), ('release.json', 'version')]:
            with self.subTest(filename=filename, key=key):
                file = self.root / 'bin' / filename
                original = file.read_bytes()
                bad = json.dumps({**json.loads(original), key: 'incorrect'}).encode()
                file.write_bytes(bad)
                with self.assertRaisesRegex(ValueError, 'official v0.1.15 metadata'):
                    package(self.root, self.app, True)
                self.assertEqual(file.read_bytes(), bad)
                self.assertEqual(self.beta.read_bytes(), b'old beta')
                file.write_bytes(original)

    def test_deckyhub_repository_in_installer(self):
        for reuse in (False, True):
            with self.subTest(reuse=reuse):
                package(self.root, self.app, reuse)
                with zipfile.ZipFile(self.installer) as archive:
                    manifest = json.loads(archive.read('decky-poe-launcher/package.json'))
                    self.assertEqual(manifest['repository'], 'https://github.com/sunim87/decky-poe-launcher')
                    self.assertEqual(len(archive.namelist()), len(set(archive.namelist())))
                    for name in PRICE_CHECK_FILES:
                        self.assertEqual(archive.read('decky-poe-launcher/' + name), (self.root / name).read_bytes())
                    feed = json.loads(archive.read('decky-poe-launcher/bin/launcher-update.json'))
                    self.assertTrue(feed['url'].endswith('/v1.0.0/POE-Launcher-runtime-v1.0.0.zip'))

    def test_failure_leaves_existing_installer_and_runtime_untouched(self):
        self.installer.write_bytes(b'old installer')
        (self.root / 'bin').mkdir()
        old = self.root / 'bin/launcher.zip'
        old.write_bytes(b'old runtime')
        for file in ('dist/index.js', 'resources/app.asar', 'resources/gamepad_bridge.py', FSR + 'OptiScaler.ini'):
            with self.subTest(file=file):
                path = (self.root if file.startswith('dist') else self.app) / file
                original = path.read_bytes()
                path.write_bytes(b'')
                with self.assertRaises(ValueError):
                    package(self.root, self.app, False)
                self.assertEqual(old.read_bytes(), b'old runtime')
                self.assertEqual(self.installer.read_bytes(), b'old installer')
                path.write_bytes(original)

    def test_only_known_runtime_files_are_published(self):
        package(self.root, self.app, False)
        outputs = [*(self.root / 'bin' / name for name in BIN_FILES), self.installer]
        before = [file.read_bytes() for file in outputs]
        for name in ('.env', 'notes.txt', 'debug.log', 'resources/app.asar.map', 'resources/key.pem',
                     'resources/assets/other/file.dll', 'resources/assets/fsr-lite/capture.dmp', 'extra.dll'):
            with self.subTest(name=name):
                file = self.app / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(b'local')
                with self.assertRaisesRegex(ValueError, 'Unexpected runtime file: ' + name.replace('.', r'\.')):
                    package(self.root, self.app, False)
                file.unlink()
                # An earlier runtime may already contain one.
                payload = self.root / 'bin/launcher.zip'
                original = payload.read_bytes()
                with zipfile.ZipFile(payload, 'a') as archive:
                    archive.writestr(name, b'local')
                with self.assertRaisesRegex(ValueError, 'Unexpected runtime file'):
                    package(self.root, None, True)
                payload.write_bytes(original)
        for name in ('ffmpeg.dll', 'locales/ko.pak', 'resources/assets/fsr-lite/Licenses/a b.txt'):
            (self.app / name).parent.mkdir(parents=True, exist_ok=True)
            (self.app / name).write_bytes(b'runtime')
        self.assertEqual([file.read_bytes() for file in outputs], before)
        package(self.root, self.app, False)
        with zipfile.ZipFile(self.root / 'bin/launcher.zip') as runtime:
            self.assertIn('locales/ko.pak', runtime.namelist())

    def test_stale_or_unreadable_build_is_not_packaged(self):
        package(self.root, self.app, False)
        before = self.installer.read_bytes()
        built = self.app / 'resources/app.asar'
        for data, message in ((asar('older'), 'Launcher build older does not match'), (b'app', 'Cannot read'),
                              (asar('test')[:-4], 'Cannot read')):
            with self.subTest(message=message):
                built.write_bytes(data)
                with self.assertRaisesRegex(ValueError, message):
                    package(self.root, self.app, False)
        built.write_bytes(asar('test'))
        (self.app / LAUNCHER).write_bytes(b'not a program')
        with self.assertRaisesRegex(ValueError, 'Not a Windows executable'):
            package(self.root, self.app, False)
        (self.app / LAUNCHER).write_bytes(b'MZ launcher')
        source = self.root / 'launcher-source/package.json'
        source.parent.mkdir()
        source.write_text('{"version":"next"}')
        with self.assertRaisesRegex(ValueError, 'launcher-source next does not match'):
            package(self.root, self.app, False)
        self.assertEqual(self.installer.read_bytes(), before)
        source.write_text('{"version":"test"}')
        package(self.root, self.app, False)

    def test_locked_installer_rolls_back_all_outputs(self):
        stage = self.root / 'stage'
        stage.mkdir()
        (self.root / 'bin').mkdir()
        targets = [self.root / 'bin' / name for name in BIN_FILES] + [self.installer]
        for file in targets:
            file.write_bytes(b'old')
            (stage / file.name).write_bytes(b'new')
        replace = Path.replace
        def fail_last(file, dest):
            if file == stage / self.installer.name: raise PermissionError()
            return replace(file, dest)
        with patch.object(Path, 'replace', fail_last), self.assertRaises(PermissionError):
            replace_outputs(self.root, stage, self.installer)
        self.assertTrue(all(file.read_bytes() == b'old' for file in targets))

    def test_reuse_and_restore_only_external_dlls(self):
        package(self.root, self.app, False)
        (self.root / 'bin/scratch.zip').write_bytes(b'unrelated')
        package(self.root, self.app, True)
        with zipfile.ZipFile(self.installer) as archive:
            self.assertNotIn('decky-poe-launcher/bin/scratch.zip', archive.namelist())
            feed = json.loads(archive.read('decky-poe-launcher/bin/launcher-update.json'))
            payload = archive.read('decky-poe-launcher/bin/launcher.zip')
            self.assertEqual(feed['sha256'], hashlib.sha256(payload).hexdigest())
            self.assertEqual(feed['size'], len(payload))
        assets = self.root / 'launcher-source/src/main/assets/fsr-lite'
        assets.mkdir(parents=True)
        (assets / 'OptiScaler.ini').write_bytes(b'edited')
        (assets / 'hashes.json').write_text(json.dumps(self.hashes))
        script = self.root / 'scripts/restore_assets.py'
        script.parent.mkdir()
        shutil.copyfile(ROOT / 'scripts/restore_assets.py', script)
        subprocess.run([sys.executable, '-B', script, self.installer], check=True)
        self.assertEqual((assets / 'OptiScaler.ini').read_bytes(), b'edited')
        self.assertEqual((assets / 'OptiScaler.dll').read_bytes(), b'OptiScaler.dll')

    def test_stable_reuse_requires_the_recorded_version_build_and_hash(self):
        package(self.root, self.app, False)
        config = self.root / 'release-config.json'
        release = self.root / 'bin/release.json'
        runtime = self.root / 'bin/launcher.zip'
        original = {file: file.read_bytes() for file in (config, release, runtime)}
        outputs = [*(self.root / 'bin' / name for name in BIN_FILES), self.installer]
        with zipfile.ZipFile(self.root.parent / 'other.zip', 'w') as other, zipfile.ZipFile(runtime) as current:
            for name in current.namelist():
                other.writestr(name, current.read(name))
        for file, data in ((config, b'{"launcherVersion":"test","build":43}'),
                           (config, b'{"launcherVersion":"other","build":42}'),
                           (runtime, (self.root.parent / 'other.zip').read_bytes()),
                           (release, b'[]'), (release, None)):
            with self.subTest(file=file.name, data=data and data[:50]):
                if data is None: file.unlink()
                else: file.write_bytes(data)
                before = {f: f.read_bytes() for f in outputs if f.is_file()}
                with self.assertRaisesRegex(ValueError, 'Reused runtime does not match'):
                    package(self.root, None, True)
                self.assertEqual({f: f.read_bytes() for f in outputs if f.is_file()}, before)
                file.write_bytes(original[file])
        # A plugin release with the same runtime only moves the feed to its own tag.
        manifest = self.root / 'package.json'
        manifest.write_text(manifest.read_text(encoding='utf8').replace('1.0.0', '1.0.1'), encoding='utf8')
        package(self.root, None, True)
        self.assertEqual(json.loads(release.read_bytes()), json.loads(original[release]))
        self.assertEqual(runtime.read_bytes(), original[runtime])
        self.assertIn('/v1.0.1/', json.loads((self.root / 'bin/launcher-update.json').read_bytes())['url'])

    def manual_installer(self):
        spec = importlib.util.spec_from_file_location('manual', ROOT / 'scripts/install-plugin.py')
        manual = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(manual)
        return manual

    def test_manual_install_refuses_incomplete_price_check_before_replacing_the_plugin(self):
        manual = self.manual_installer()
        # The real sources decide which files are needed.
        for name in ('main.py', *PRICE_CHECK_FILES):
            shutil.copyfile(ROOT / name, self.root / name)
        shutil.copyfile(ROOT / 'launch_memory.py', self.app / 'resources/launch_memory.py')
        needed = manual.required_files(self.root)
        self.assertEqual(set(needed), {'dist/index.js', 'main.py', 'manager.py', 'launcher_updater.py',
                                       *(name for name in PRICE_CHECK_FILES if not name.startswith('licenses/'))})
        package(self.root, self.app, False)
        home = self.root.parent / 'deck'
        target = home / 'homebrew/plugins/decky-poe-launcher'
        target.mkdir(parents=True)
        (target / 'before').touch()
        broken = self.root.parent / 'broken.zip'
        with patch.object(manual.os, 'chown', create=True):
            for name in needed:
                for replacement in (None, b''):
                    with self.subTest(name=name, replacement=replacement):
                        with zipfile.ZipFile(self.installer) as source, zipfile.ZipFile(broken, 'w') as archive:
                            for entry in source.namelist():
                                data = source.read(entry)
                                if entry == 'decky-poe-launcher/' + name: data = replacement
                                if data is not None: archive.writestr(entry, data)
                        with self.assertRaisesRegex(ValueError, 'Incomplete plugin: ' + name):
                            manual.install(home, broken, 0, 0)
                        self.assertEqual([p.name for p in target.parent.iterdir()], [target.name])
                        self.assertEqual([p.name for p in target.iterdir()], ['before'])
                        self.assertFalse((home / 'decky-backups').exists())
            self.assertEqual(manual.install(home, self.installer, 0, 0), '1.0.0')
            self.assertTrue((target / 'price_check/trade.py').is_file())

    def test_manual_install_skips_wrong_zip_and_recovers_after_failed_swap(self):
        package(self.root, self.app, False)
        manual = self.manual_installer()
        home = self.root.parent / 'deck'
        target = home / 'homebrew/plugins/decky-poe-launcher'
        target.mkdir(parents=True)
        (target / 'before').touch()
        rename = Path.rename
        def fail_install(file, dest):
            if dest == target and file.name == target.name: raise PermissionError()
            return rename(file, dest)
        with patch.object(manual.os, 'chown', create=True):
            with self.assertRaises(ValueError):
                manual.install(home, self.root / 'bin/launcher.zip', 0, 0)
            with patch.object(Path, 'rename', fail_install), self.assertRaises(PermissionError):
                manual.install(home, self.installer, 0, 0)
            self.assertTrue((target / 'before').exists())
            self.assertEqual(manual.install(home, self.installer, 0, 0), '1.0.0')
            self.assertTrue((target / 'dist/index.js').is_file())

    def test_manual_install_limits_backups_but_keeps_the_last_complete_one(self):
        package(self.root, self.app, False)
        manual = self.manual_installer()
        home = self.root.parent / 'deck'
        target = home / 'homebrew/plugins/decky-poe-launcher'
        target.mkdir(parents=True)
        folder = home / 'decky-backups'
        for name in ('poe-launcher-1', 'poe-launcher-2', 'poe-launcher-3', 'poe-launcher-4', 'other-plugin-1', 'poe-launcher-old'):
            (folder / name).mkdir(parents=True)
        for name in ('plugin.json', 'main.py'):
            (folder / 'poe-launcher-2' / name).write_bytes(b'complete')
        with patch.object(manual.os, 'chown', create=True), patch.object(manual.time, 'time_ns', return_value=50):
            with patch.object(manual, 'MAX_EXTRACTED', 10), self.assertRaisesRegex(ValueError, 'larger than expected'):
                manual.install(home, self.installer, 0, 0)
            with patch.object(manual.shutil, 'disk_usage') as usage, self.assertRaisesRegex(ValueError, 'free space'):
                usage.return_value.free = 10
                manual.install(home, self.installer, 0, 0)
            self.assertEqual(len(list(folder.iterdir())), 6)
            manual.install(home, self.installer, 0, 0)
        # Nothing but this plugin's own numbered backups may be removed.
        self.assertEqual({item.name for item in folder.iterdir()},
                         {'poe-launcher-50', 'poe-launcher-4', 'poe-launcher-3', 'poe-launcher-2',
                          'other-plugin-1', 'poe-launcher-old'})
