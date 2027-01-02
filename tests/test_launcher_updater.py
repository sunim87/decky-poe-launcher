from pathlib import Path
import hashlib
import io
import json
import shlex
import shutil
import tempfile
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

from launcher_updater import LauncherUpdater, ensure_stopped, validate_manifest, main
from manager import Manager


class Tests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name) / 'POE2-Launcher'; self.base.mkdir()
        self.updater = LauncherUpdater(self.base, 'test-request')
        self.updater.app.mkdir()
        (self.updater.app / 'POE2 Unofficial Launcher.exe').write_bytes(b'old')
        (self.updater.app / '.launcher-build.json').write_text(json.dumps({'build':1,'version':'old'}))
        self.game = self.base / 'compatdata/game.dat'; self.game.parent.mkdir(); self.game.write_bytes(b'game')
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer,'w') as z:
            z.writestr('POE2 Unofficial Launcher.exe', b'new')
            z.writestr('resources/app.asar', b'app')
        self.data = buffer.getvalue()
        self.manifest = {'schema':1,'build':2,'version':'new','url':'https://github.com/sunim87/decky-poe-launcher/releases/download/v0.1.1/runtime.zip','size':len(self.data),'sha256':hashlib.sha256(self.data).hexdigest()}
        self.updater.opener = lambda *args, **kwargs: io.BytesIO(self.data)
        self.guard = patch('launcher_updater.ensure_stopped'); self.guard.start(); self.addCleanup(self.guard.stop)

    def test_busy_download_does_not_overwrite_owner_progress(self):
        self.updater.status('downloading', progress=45)
        partial = self.base / '.launcher-update.download'
        partial.write_bytes(b'active download')
        status = self.base / 'launcher-update-status.json'
        previous = status.read_bytes()
        def busy(*args): raise BlockingIOError()
        fcntl = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=busy)
        with patch.dict(sys.modules, fcntl=fcntl), patch('launcher_updater.time.sleep') as sleep, \
             patch.object(sys, 'argv', ['update', '--base', str(self.base), '--request-id', 'other', '--download-only']):
            self.assertEqual(main(), 75)
        self.assertEqual(sleep.call_count, 6)
        self.assertEqual(status.read_bytes(), previous)
        self.assertEqual(partial.read_bytes(), b'active download')

    def test_transient_update_lock_retries_and_acknowledges_request_before_network(self):
        status = self.base / 'launcher-update-status.json'
        def manifest():
            self.assertEqual(json.loads(status.read_text()), {'state':'starting', 'requestId':'second'})
            return {**self.manifest, 'build':1}
        fcntl = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=None)
        with patch.dict(sys.modules, fcntl=fcntl), patch.object(fcntl, 'flock', side_effect=[BlockingIOError(),None]), \
             patch('launcher_updater.time.sleep'), patch.object(LauncherUpdater, 'fetch_manifest', side_effect=manifest), \
             patch.object(sys, 'argv', ['update', '--base', str(self.base), '--request-id', 'second', '--download-only']):
            self.assertEqual(main(), 0)
        self.assertEqual(json.loads(status.read_text())['state'], 'idle')

    def test_download_verify_apply_only_replaces_launcher(self):
        self.assertTrue(self.updater.download(self.manifest))
        self.assertEqual((self.updater.app / 'POE2 Unofficial Launcher.exe').read_bytes(), b'old')
        self.assertTrue(self.updater.apply())
        self.assertEqual((self.updater.app / 'POE2 Unofficial Launcher.exe').read_bytes(), b'new')
        self.assertEqual(self.game.read_bytes(),b'game')
        self.assertEqual(self.updater.current(),2)
        self.assertEqual((self.updater.backup / 'POE2 Unofficial Launcher.exe').read_bytes(),b'old')

    def test_space_before_download_and_extraction(self):
        with patch('launcher_updater.shutil.disk_usage') as usage:
            usage.return_value.free = 0
            with self.assertRaisesRegex(ValueError, '공간'):
                self.updater.download(self.manifest)
            self.assertFalse(self.updater.pending.exists())
            usage.return_value.free = len(self.data)
            self.updater.download(self.manifest)
            usage.return_value.free = 0
            with self.assertRaisesRegex(ValueError, '공간'):
                self.updater.apply()
        self.assertEqual(self.updater.current(), 1)
        self.assertEqual(self.game.read_bytes(), b'game')
        self.assertTrue(self.updater.apply())

    def test_no_restart_offer_without_extraction_space_on_download_or_retry(self):
        def available(_):
            received = self.updater.archive.is_file() or self.updater.partial.is_file()
            return SimpleNamespace(free=0 if received else len(self.data))
        with patch('launcher_updater.shutil.disk_usage', side_effect=available):
            for attempt in range(2):
                with self.subTest(attempt=attempt), self.assertRaisesRegex(ValueError, '공간'):
                    self.updater.download(self.manifest)
                state = json.loads((self.base / 'launcher-update-status.json').read_text())
                self.assertNotEqual(state['state'], 'downloaded')
                self.assertEqual(self.updater.current(), 1)
                self.assertEqual(self.updater.archive.read_bytes(), self.data)
                self.updater.opener = lambda *a, **k: self.fail("should reuse verified archive")
        self.assertTrue(self.updater.download(self.manifest))
        self.assertTrue(self.updater.apply())
        self.assertEqual(self.game.read_bytes(), b'game')

    def test_nested_game_blocks_restart_offer_and_survives_offline_retry(self):
        game = self.updater.app / 'Games/PoE2/Content.ggpk'
        game.parent.mkdir(parents=True)
        game.write_bytes(b'keep')
        with self.assertRaisesRegex(ValueError, 'Content.ggpk'):
            self.updater.download(self.manifest)
        self.assertEqual(game.read_bytes(), b'keep')
        self.assertNotEqual(json.loads((self.base / 'launcher-update-status.json').read_text())['state'], 'downloaded')
        game.rename(self.base / 'moved.ggpk')
        self.assertTrue(self.updater.apply())
        self.assertEqual((self.base / 'moved.ggpk').read_bytes(), b'keep')

    def test_invalid_runtime_does_not_replace_an_older_verified_download(self):
        self.updater.download(self.manifest)
        package = io.BytesIO()
        with zipfile.ZipFile(package, 'w') as z:
            z.writestr("POE2 Unofficial Launcher.exe", b'new')
            z.writestr('resources/app.asar', b'')
        data = package.getvalue()
        self.updater.opener = lambda *a, **k: io.BytesIO(data)
        newer = {**self.manifest, 'build':3, 'size':len(data), 'sha256':hashlib.sha256(data).hexdigest()}
        with self.assertRaisesRegex(ValueError, 'Incomplete'):
            self.updater.download(newer)
        self.assertEqual(self.updater.archive.read_bytes(), self.data)
        self.assertEqual(json.loads(self.updater.pending.read_text()), self.manifest)
        self.assertTrue(self.updater.apply())
        self.assertEqual(self.updater.current(), 2)

    def test_manifest_write_failure_preserves_previous_offline_update(self):
        self.updater.download(self.manifest)
        data = self.data + b'new build'
        newer = {**self.manifest, 'build':3, 'size':len(data), 'sha256':hashlib.sha256(data).hexdigest()}
        self.updater.opener = lambda *a, **k: io.BytesIO(data)
        from launcher_updater import atomic_json
        def write(file, value):
            if value == newer: raise OSError('No space left on device')
            atomic_json(file, value)
        with patch('launcher_updater.atomic_json', side_effect=write), self.assertRaises(OSError):
            self.updater.download(newer)
        self.assertEqual(self.updater.archive.read_bytes(), self.data)
        self.assertTrue(self.updater.apply())
        self.assertEqual(self.updater.current(), 2)
        self.assertEqual(self.game.read_bytes(), b'game')

    def test_interruption_either_side_of_archive_swap_uses_matching_manifest(self):
        data = self.data + b'new build'
        newer = {**self.manifest, 'build':3, 'size':len(data), 'sha256':hashlib.sha256(data).hexdigest()}
        self.updater.download(self.manifest)
        candidate = self.base / '.launcher-update-next.json'
        candidate.write_text(json.dumps(newer))
        self.updater.recover()
        self.assertEqual(json.loads(self.updater.pending.read_text()), self.manifest)
        self.assertFalse(candidate.exists())
        candidate.write_text(json.dumps(newer))
        self.updater.archive.write_bytes(data)
        self.assertTrue(LauncherUpdater(self.base).apply())
        self.assertFalse(candidate.exists())
        self.assertEqual(self.updater.current(), 3)
        self.assertEqual(self.game.read_bytes(), b'game')

    def test_interrupted_download_frees_its_own_space_before_retry(self):
        partial = self.base / '.launcher-update.download'
        partial.write_bytes(self.data[:-1])
        def available(_):
            return SimpleNamespace(free=1 if partial.exists() else len(self.data))
        with patch('launcher_updater.shutil.disk_usage', side_effect=available):
            self.assertTrue(self.updater.download(self.manifest))
        self.assertFalse(partial.exists())
        self.assertEqual(self.updater.archive.read_bytes(), self.data)

    def test_full_disk_after_interruption_releases_partial_before_starting_status(self):
        partial = self.base / '.launcher-update.download'
        partial.write_bytes(self.data[:-1])
        write = LauncherUpdater.status
        def status(updater, state, **extra):
            if partial.exists():
                raise OSError('No space left on device')
            write(updater, state, **extra)
        fcntl = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=lambda *args: None)
        with patch.dict(sys.modules, fcntl=fcntl), patch.object(LauncherUpdater, 'status', status), \
             patch.object(LauncherUpdater, 'fetch_manifest', return_value={**self.manifest, 'build':1}), \
             patch.object(sys, 'argv', ['update', '--base', str(self.base), '--download-only']):
            self.assertEqual(main(), 0)
        self.assertFalse(partial.exists())
        self.assertEqual(self.game.read_bytes(), b'game')

    def test_offline_apply_reclaims_interrupted_download_before_space_check(self):
        for mode in ('--apply-only', '--check-and-apply'):
            with self.subTest(mode=mode):
                (self.updater.app / '.launcher-build.json').write_text(json.dumps({'build': 1}))
                self.updater.download(self.manifest)
                self.updater.partial.write_bytes(b'interrupted')
                def usage(_):
                    return SimpleNamespace(free=0 if self.updater.partial.exists() else 2**32)
                fcntl = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=lambda *args: None)
                with patch.dict(sys.modules, fcntl=fcntl), patch('launcher_updater.shutil.disk_usage', usage), \
                     patch.object(LauncherUpdater, 'fetch_manifest', side_effect=OSError('offline')), \
                     patch.object(sys, 'argv', ['update', '--base', str(self.base), mode]):
                    self.assertEqual(main(), 0)
                self.assertFalse(self.updater.partial.exists())
                self.assertEqual(self.updater.current(), 2)
                self.assertEqual(self.game.read_bytes(), b'game')

    def test_plugin_repair_supersedes_pending_update_and_reclaims_archive(self):
        self.updater.download(self.manifest)
        (self.updater.app / '.launcher-build.json').write_text(json.dumps({'build': 3}))
        self.assertFalse(self.updater.apply())
        self.assertEqual(self.updater.current(), 3)
        self.assertFalse(self.updater.archive.exists())
        self.assertFalse(self.updater.pending.exists())
        self.assertEqual(self.game.read_bytes(), b'game')

    def test_missing_or_damaged_marker_cannot_allow_a_pending_downgrade(self):
        self.updater.download(self.manifest)
        asar = self.updater.app / 'resources/app.asar'
        asar.parent.mkdir()
        asar.write_bytes(b'newer')
        marker = self.updater.app / '.launcher-build.json'
        marker.unlink()
        for contents in (None, '{', '{}', '{"build":false}'):
            with self.subTest(contents=contents):
                if contents is not None:
                    marker.write_text(contents)
                with self.assertRaisesRegex(ValueError, '버전'):
                    self.updater.apply()
                self.assertEqual(asar.read_bytes(), b'newer')
                self.assertTrue(self.updater.pending.exists())
                self.assertFalse(self.updater.backup.exists())

    def test_damaged_pending_record_is_set_aside_once_and_next_update_applies(self):
        helper = self.updater.app / 'resources/launcher_updater.py'
        for damaged in (b'{', b'\xff', b'[]', json.dumps({**self.manifest, 'url': 'https://example.invalid/a.zip'}).encode()):
            with self.subTest(damaged=damaged[:20]):
                (self.updater.app / '.launcher-build.json').write_text(json.dumps({'build': 1, 'version': 'old'}))
                self.updater.download(self.manifest)
                self.updater.pending.write_bytes(damaged)
                with patch('builtins.print'):
                    self.assertFalse(self.updater.apply())
                self.assertFalse(self.updater.apply())
                self.assertEqual(self.updater.current(), 1)
                self.assertEqual(self.updater.invalid.read_bytes(), damaged)
                self.assertFalse(self.updater.pending.exists())
                # The verified archive needs no second download.
                with patch.object(self.updater, 'opener', side_effect=AssertionError('downloaded again')):
                    self.assertTrue(self.updater.download(self.manifest))
                self.assertTrue(self.updater.apply())
                self.assertEqual(self.updater.current(), 2)
                self.assertEqual(self.game.read_bytes(), b'game')
        self.assertFalse(helper.exists())

    def test_crawling_download_releases_the_update_instead_of_running_for_days(self):
        clock = [0]
        class Slow(io.BytesIO):
            def read1(stream, size=-1):
                clock[0] += 44  # Always inside the socket timeout.
                return super().read1(1)
        self.updater.opener = lambda *a, **k: Slow(self.data)
        with patch('launcher_updater.time.monotonic', side_effect=lambda: clock[0]), \
                self.assertRaisesRegex(ValueError, '느려'):
            self.updater.download(self.manifest)
        self.assertLess(clock[0], 200)
        self.assertFalse(self.updater.partial.exists())
        self.assertFalse(self.updater.pending.exists())
        # A slow but steady connection still completes.
        class Steady(io.BytesIO):
            def read1(stream, size=-1):
                clock[0] += 60
                return super().read1(64)
        self.updater.opener = lambda *a, **k: Steady(self.data)
        with patch('launcher_updater.time.monotonic', side_effect=lambda: clock[0]), \
                patch('launcher_updater.STALL_BYTES', 100):
            self.assertTrue(self.updater.download(self.manifest))

    def test_atomic_json_uses_its_own_file_and_keeps_the_original_on_failure(self):
        from launcher_updater import atomic_json
        file = self.base / 'state.json'
        other = self.base / 'state.tmp'
        other.write_bytes(b'not ours')
        atomic_json(file, {'value': 1})
        self.assertEqual(json.loads(file.read_text()), {'value': 1})
        for target in ('write_text', 'replace'):
            with self.subTest(target=target), patch.object(Path, target, side_effect=OSError('disk full')), \
                    self.assertRaises(OSError):
                atomic_json(file, {'value': 2})
            self.assertEqual(json.loads(file.read_text()), {'value': 1})
            self.assertEqual(other.read_bytes(), b'not ours')
            self.assertEqual(list(self.base.glob('.state.json-*')), [])

    def test_bad_checksum_preserves_old_launcher(self):
        self.manifest['sha256']='0'*64
        with self.assertRaisesRegex(ValueError,'checksum'): self.updater.download(self.manifest)
        self.assertEqual((self.updater.app/'POE2 Unofficial Launcher.exe').read_bytes(),b'old')
        self.assertFalse(self.updater.pending.exists())

    def test_pending_build_with_empty_app_is_repaired_instead_of_reported_installed(self):
        self.updater.download(self.manifest)
        (self.updater.app / '.launcher-build.json').write_text('{"build":2}')
        (self.updater.app / 'resources').mkdir()
        (self.updater.app / 'resources/app.asar').touch()
        self.assertTrue(self.updater.apply())
        self.assertEqual((self.updater.app / 'resources/app.asar').read_bytes(), b'app')
        self.assertEqual(self.game.read_bytes(), b'game')

    def test_wrapper_migration_does_not_install_an_empty_helper(self):
        current = self.base / 'launcher_updater.py'
        current.write_bytes(b'working')
        (self.updater.app / 'resources').mkdir()
        (self.updater.app / 'resources/launcher_updater.py').touch()
        with self.assertRaisesRegex(ValueError, 'launcher_updater'):
            self.updater.install_helper()
        self.assertEqual(current.read_bytes(), b'working')

    def test_retries_helper_install_after_launcher_swap(self):
        old_helper = self.base / 'launcher_updater.py'
        old_helper.write_bytes(b'old helper')
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, 'w') as archive:
            archive.writestr('POE2 Unofficial Launcher.exe', b'new')
            archive.writestr('resources/app.asar', b'app')
            archive.writestr('resources/launcher_updater.py', b'new helper')
        data = buffer.getvalue()
        self.updater.opener = lambda *args, **kwargs: io.BytesIO(data)
        self.manifest.update(size=len(data), sha256=hashlib.sha256(data).hexdigest())
        self.updater.download(self.manifest)
        with patch('launcher_updater.shutil.copy2', side_effect=OSError('disk error')):
            with self.assertRaisesRegex(OSError, 'disk error'):
                self.updater.apply()
        self.assertTrue(self.updater.pending.exists())
        self.assertEqual(old_helper.read_bytes(), b'old helper')
        self.assertTrue(self.updater.apply())
        self.assertEqual(old_helper.read_bytes(), b'new helper')
        self.assertFalse(self.updater.pending.exists())

    def test_tampered_stage_cannot_apply(self):
        self.updater.download(self.manifest)
        self.updater.archive.write_bytes(b'corrupt')
        with self.assertRaisesRegex(ValueError,'checksum'):self.updater.apply()
        self.assertEqual(self.updater.current(),1)

    def test_unsafe_archive_cannot_touch_game(self):
        buffer=io.BytesIO()
        with zipfile.ZipFile(buffer,'w') as z:z.writestr('../compatdata/game.dat',b'destroy')
        data=buffer.getvalue();self.updater.opener=lambda *a,**k:io.BytesIO(data)
        self.manifest.update(size=len(data),sha256=hashlib.sha256(data).hexdigest())
        with self.assertRaisesRegex(ValueError,'Unsafe'):self.updater.download(self.manifest)
        # Older launchers may already have staged an invalid archive.
        self.updater.pending.write_text(json.dumps(self.manifest))
        self.updater.archive.write_bytes(data)
        with self.assertRaisesRegex(ValueError,'Unsafe'):self.updater.apply()
        self.assertEqual(self.game.read_bytes(),b'game')

    def test_running_game_blocks_apply_but_keeps_download(self):
        self.updater.download(self.manifest)
        with patch('launcher_updater.ensure_stopped',side_effect=RuntimeError('Close game')):
            with self.assertRaisesRegex(RuntimeError,'Close game'):self.updater.apply()
        self.assertTrue(self.updater.pending.exists());self.assertEqual(self.updater.current(),1)

    def test_wine_installers_patchers_and_game_block_update_but_steam_arguments_do_not(self):
        proc = self.base / '412'
        proc.mkdir()
        with patch.object(Path, 'iterdir', return_value=[proc]):
            for command in (b'C:/Game/PathOfExile_Setup.exe', b'C:/Game/PathOfExile2_Setup.exe',
                            b'/usr/bin/wine64\0C:\\Game\\POE_Launcher.exe',
                            b'/proton/files/bin/wine64-preloader\0C:\\Game\\PathOfExile_x64_KG.exe'):
                with self.subTest(command=command):
                    (proc / 'cmdline').write_bytes(command + b'\0')
                    with self.assertRaises(RuntimeError):
                        ensure_stopped()
            (proc / 'cmdline').write_bytes(b'steam.exe\0C:/Game/PathOfExile_KG.exe\0')
            ensure_stopped()

    def test_game_started_during_extraction_keeps_old_runtime_and_backup(self):
        self.updater.download(self.manifest)
        self.updater.backup.mkdir()
        previous = self.updater.backup / 'previous'
        previous.write_bytes(b'saved')
        with patch('launcher_updater.ensure_stopped', side_effect=[None, RuntimeError('Close game')]), \
             self.assertRaisesRegex(RuntimeError, 'Close game'):
            self.updater.apply()
        self.assertEqual(self.updater.current(), 1)
        self.assertEqual(previous.read_bytes(), b'saved')
        self.assertTrue(self.updater.pending.is_file())
        self.assertFalse(list(self.base.glob('.launcher-update-stage-*')))
        self.assertTrue(self.updater.apply())

    def test_game_data_in_runtime_or_backup_stops_update_before_swapping(self):
        self.updater.download(self.manifest)
        for parent in (self.updater.app, self.updater.backup):
            with self.subTest(parent=parent):
                game = parent / 'games/Path of Exile/content.ggpk'
                game.parent.mkdir(parents=True)
                game.write_bytes(b'game data')
                with self.assertRaisesRegex(ValueError, 'Content.ggpk'):
                    self.updater.apply()
                self.assertEqual(game.read_bytes(), b'game data')
                self.assertEqual(self.updater.current(), 1)
                self.assertTrue(self.updater.pending.exists())
                self.assertFalse(list(self.base.glob('.launcher-update-stage-*')))
                game.unlink()
        self.assertTrue(self.updater.apply())

    def test_empty_runtime_or_missing_installed_helpers_cannot_replace_launcher(self):
        (self.updater.app / 'resources').mkdir()
        files = ['POE2 Unofficial Launcher.exe', 'resources/app.asar',
                 'resources/launch_memory.py', 'resources/gamepad_bridge.py', 'resources/launcher_updater.py']
        for name in files[2:]:
            (self.updater.app / name).write_bytes(b'old helper')
        for bad in files:
            with self.subTest(bad=bad):
                buffer = io.BytesIO()
                with zipfile.ZipFile(buffer, 'w') as archive:
                    for name in files:
                        if name == bad and name in files[2:]:
                            continue
                        archive.writestr(name, b'' if name == bad else b'new')
                self.data = buffer.getvalue()
                self.manifest.update(size=len(self.data), sha256=hashlib.sha256(self.data).hexdigest())
                with self.assertRaisesRegex(ValueError, 'Incomplete'):
                    self.updater.download(self.manifest)
                self.updater.pending.write_text(json.dumps(self.manifest))
                self.updater.archive.write_bytes(self.data)
                with self.assertRaisesRegex(ValueError, 'Incomplete'):
                    self.updater.apply()
                self.assertEqual(self.updater.current(), 1)
                self.assertEqual(self.game.read_bytes(), b'game')

    def test_recovers_interrupted_folder_swap(self):
        self.updater.download(self.manifest)
        self.updater.app.replace(self.updater.backup)
        self.assertFalse(self.updater.app.exists())
        self.updater.recover()
        self.assertEqual(self.updater.current(),1)
        self.assertTrue(self.updater.apply())

    def test_recovery_prefers_a_complete_backup_over_a_damaged_newer_one(self):
        shutil.rmtree(self.updater.app)
        def runtime(folder, build, *files):
            (folder / 'resources').mkdir(parents=True)
            (folder / '.launcher-build.json').write_text(json.dumps({'build': build, 'version': str(build)}))
            for name in files: (folder / name).write_bytes(str(build).encode())
        complete = ('POE2 Unofficial Launcher.exe', 'resources/app.asar')
        runtime(self.updater.backup, 5, complete[0])
        runtime(self.base / '.launcher-previous', 3, *complete)
        self.updater.recover()
        self.assertEqual(self.updater.current(), 3)
        # With nothing better, the damaged one still allows a later repair.
        shutil.rmtree(self.updater.app)
        self.updater.recover()
        self.assertEqual(self.updater.current(), 5)

    def test_interruption_between_renames_tracks_extracted_stage_until_recovery(self):
        self.updater.download(self.manifest)
        replace = Path.replace
        def interrupt(source, target):
            if target == self.updater.app:
                raise SystemExit()
            return replace(source, target)
        # Simulate a hard stop, skipping the normal cleanup on process exit.
        with patch.object(Path, 'replace', interrupt), patch.object(self.updater, 'remove_owned_directory'), \
             self.assertRaises(SystemExit):
            self.updater.apply()
        self.assertFalse(self.updater.app.exists())
        stage, = self.base.glob('.launcher-update-stage-*')
        self.assertTrue((stage / 'resources/app.asar').is_file())
        self.updater.recover()
        self.assertEqual(self.updater.current(), 1)
        self.assertFalse(stage.exists())
        self.assertFalse((self.base / '.launcher-extraction.json').exists())
        self.assertTrue(self.updater.apply())
        self.assertEqual(self.game.read_bytes(), b'game')

    def test_interrupted_extraction_retries_before_it_checks_disk_space(self):
        self.updater.download(self.manifest)
        orphan = self.base / '.launcher-update-stage-abcdefgh'
        orphan.mkdir()
        (orphan / 'partial').write_bytes(b'partial')
        journal = self.base / '.launcher-extraction.json'
        journal.write_text(json.dumps({'stage':orphan.name, 'device':orphan.stat().st_dev,
                                      'inode':orphan.stat().st_ino}))
        def available(_):
            return SimpleNamespace(free=0 if orphan.exists() else 2**30)
        original = zipfile.ZipFile.extractall
        def verify_journal(archive, stage):
            record = json.loads(journal.read_text())
            self.assertEqual(record['stage'], stage.name)
            self.assertEqual(record['inode'], stage.stat().st_ino)
            original(archive, stage)
        with patch('launcher_updater.shutil.disk_usage', side_effect=available):
            with patch.object(zipfile.ZipFile, 'extractall', verify_journal):
                self.assertTrue(self.updater.apply())
        self.assertFalse(orphan.exists())
        self.assertFalse(journal.exists())
        self.assertEqual(self.game.read_bytes(), b'game')

    def test_extraction_recovery_ignores_unrelated_paths_and_protects_game_data(self):
        journal = self.base / '.launcher-extraction.json'
        for name in ('compatdata', '.launcher-update-stage-abcdefgh', '.launcher-stage-12345678'):
            folder = self.base / name
            folder.mkdir(exist_ok=True)
            original = folder / 'data'
            original.write_bytes(b'keep')
            inode = folder.stat().st_ino
            if name.startswith('.launcher-update-'):
                inode += 1
            if name.startswith('.launcher-stage-'):
                (folder / 'old-launch-poe2.sh').write_bytes(b'rollback')
            journal.write_text(json.dumps({'stage':name, 'device':folder.stat().st_dev, 'inode':inode}))
            self.updater.recover()
            self.assertEqual(original.read_bytes(), b'keep')
        folder = self.base / '.launcher-update-stage-abcdefgh'
        nested = folder / 'Game/Content.ggpk'
        nested.parent.mkdir()
        nested.write_bytes(b'game')
        journal.write_text(json.dumps({'stage':folder.name, 'device':folder.stat().st_dev,
                                      'inode':folder.stat().st_ino}))
        with self.assertRaisesRegex(ValueError, 'Content.ggpk'):
            self.updater.recover()
        self.assertEqual(nested.read_bytes(), b'game')

    def test_recovers_newest_runtime_when_plugin_swap_was_interrupted(self):
        self.updater.app.replace(self.updater.backup)
        previous = self.base / '.launcher-previous'
        (previous / 'resources').mkdir(parents=True)
        (previous / '.launcher-build.json').write_text('{"build":3,"version":"latest"}')
        (previous / 'resources/app.asar').write_bytes(b'latest')
        (previous / 'POE2 Unofficial Launcher.exe').write_bytes(b'latest')
        self.updater.recover()
        self.assertEqual(self.updater.current(), 3)
        self.assertTrue(self.updater.backup.is_dir())

    def test_never_installs_older_build(self):
        self.manifest['build']=1
        self.assertFalse(self.updater.download(self.manifest))
        self.assertFalse(self.updater.pending.exists())

    def test_migrates_legacy_wrapper_once(self):
        bridge = self.updater.app / 'resources/gamepad_bridge.py'
        bridge.parent.mkdir()
        bridge.touch()
        wrapper = self.base / 'launch-poe2.sh'
        wrapper.write_text(
            '#!/bin/bash\nexport POE_LAUNCHER_BASE="$base"\n'
            'python3 "$base/launcher_updater.py" --base "$base" --check-and-apply\n'
            'while true; do\n  break\ndone\n'
        )
        wrapper.chmod(0o755)
        self.updater.migrate_wrapper()
        updated = wrapper.read_text()
        self.assertIn('"$POE_GAMEPAD_STATE.paused"', updated)
        previous = updated.replace(' "$POE_GAMEPAD_STATE.paused"', '')
        wrapper.write_text(previous)
        self.updater.migrate_wrapper()
        self.assertEqual(wrapper.read_text(), updated)
        self.assertIn('--apply-only', updated)
        self.assertNotIn('--check-and-apply', updated)
        self.assertLess(updated.index('export POE_GAMEPAD_STATE'), updated.index('while true; do'))
        self.updater.migrate_wrapper()
        self.assertEqual(wrapper.read_text(), updated)

    def test_existing_launch_wrapper_matches_fresh_install_after_memory_upgrade(self):
        m = Manager(self.base, self.base.parent)
        m.base, m.app = self.base, self.updater.app
        bridge = m.app / 'resources/gamepad_bridge.py'
        bridge.parent.mkdir()
        bridge.touch()
        wrapper = m.base / 'launch-poe2.sh'
        runtime = self.base / "Deck's Library/SteamLinuxRuntime_sniper/_v2-entry-point"
        fresh = m._wrapper(self.base / 'Proton 10.0/proton', runtime)
        old = (fresh[:fresh.index('  poe_run=()')] +
               '  "$slr_entry" --verb=run -- ' +
               fresh[fresh.index('"$POE_PROTON_PATH" run '):])
        helper = bridge.with_name('launch_memory.py')
        wrapper.write_text(old)
        self.updater.migrate_wrapper()
        self.assertEqual(wrapper.read_text(), old)
        helper.touch()
        for _ in range(2):
            self.updater.migrate_wrapper()
            self.assertEqual(wrapper.read_text(), fresh)
        helper.unlink()
        self.updater.migrate_wrapper()
        self.assertEqual(wrapper.read_text(), fresh)
        helper.touch()
        # Legacy wrappers used the literal runtime path, including spaces and quotes.
        wrapper.write_text(old.replace('"$slr_entry"', shlex.quote(str(runtime))))
        self.updater.migrate_wrapper()
        self.assertEqual(wrapper.read_text(), fresh.replace('"$slr_entry"', shlex.quote(str(runtime))))
        for custom in [old.replace('POE2 Unofficial Launcher.exe', 'another.exe'),
                       old + '  /sniper --verb=run -- "$POE_PROTON_PATH" run another.exe\n']:
            wrapper.write_text(custom)
            self.updater.migrate_wrapper()
            self.assertEqual(wrapper.read_text(), custom)

    def test_rejects_foreign_feed_downloads(self):
        prefix='https://github.com/sunim87/decky-poe-launcher/releases/download/'
        for url in ['https://example.com/runtime.zip', prefix+'../../../other/a.zip', prefix+'v1/../a.zip',
                    prefix+'%2e%2e/a.zip', prefix+'v1/a.zip?x=.zip', prefix+'v1/b/a.zip']:
            with self.subTest(url=url):
                self.manifest['url']=url
                with self.assertRaisesRegex(ValueError,'repository'):validate_manifest(self.manifest)
        self.manifest['url']=prefix+'v0.1.17/POE-Launcher-runtime-v0.1.17.zip'
        validate_manifest(self.manifest)

    def test_rejects_manifest_values_that_cannot_be_used_by_launcher(self):
        for key, value in [('version', ''), ('version', '  '), ('schema', True),
                           ('build', 2 ** 53), ('sha256', None)]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                validate_manifest({**self.manifest, key:value})


if __name__=='__main__':unittest.main()
