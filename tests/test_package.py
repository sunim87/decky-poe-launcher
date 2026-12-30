"""Exercise packaging and manual installation with tiny, isolated payloads."""
import hashlib
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from scripts.package import BIN_FILES, FSR, LAUNCHER, PLUGIN_FILES, ROOT, package, replace_outputs


class PackageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / 'plugin'
        self.app = self.root.parent / 'runtime'
        self.installer = self.root.parent / 'Decky-POE-Launcher-v1.0.0.zip'
        for name in (*PLUGIN_FILES, 'dist/index.js', 'release-config.json'):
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
        (self.app / LAUNCHER).write_bytes(b'launcher')
        (self.app / 'resources/app.asar').write_bytes(b'app')
        self.hashes = {}
        for name in ('OptiScaler.dll', 'OptiScaler.ini', 'amd_fidelityfx_upscaler_dx12.dll'):
            (assets / name).write_bytes(name.encode())
            self.hashes[name] = hashlib.sha256(name.encode()).hexdigest()
        (assets / 'hashes.json').write_text(json.dumps(self.hashes))

    def test_deckyhub_repository_in_installer(self):
        for reuse in (False, True):
            with self.subTest(reuse=reuse):
                package(self.root, self.app, reuse)
                with zipfile.ZipFile(self.installer) as archive:
                    manifest = json.loads(archive.read('decky-poe-launcher/package.json'))
                    self.assertEqual(manifest['repository'], 'https://github.com/sunim87/decky-poe-launcher')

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

    def test_manual_install_skips_wrong_zip_and_recovers_after_failed_swap(self):
        package(self.root, self.app, False)
        spec = importlib.util.spec_from_file_location('manual', ROOT / 'scripts/install-plugin.py')
        manual = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(manual)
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
