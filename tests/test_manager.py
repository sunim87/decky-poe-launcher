from pathlib import Path, PurePosixPath
import hashlib
import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import zipfile

from manager import Manager


def vdf(entries):
    def obj(items):
        out = bytearray()
        for key, value in items.items():
            if isinstance(value, dict): out += b'\0' + key.encode() + b'\0' + obj(value)
            elif isinstance(value, int): out += b'\2' + key.encode() + b'\0' + struct.pack('<I', value)
            else: out += b'\1' + key.encode() + b'\0' + value.encode() + b'\0'
        return out + b'\10'
    return obj({'shortcuts': {str(i): e for i, e in enumerate(entries)}})


class Tests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'plugin'
        self.home = Path(self.temp.name) / 'home'
        self.manager = Manager(self.root, self.home)
        for path in [self.root / 'bin', self.root / 'assets', self.manager.steam / 'userdata/123/config']:
            path.mkdir(parents=True)
        for name in ['Proton 10.0/proton', 'SteamLinuxRuntime_sniper/_v2-entry-point']:
            p = self.manager.steam / 'steamapps/common' / name
            p.parent.mkdir(parents=True); p.write_text('fixture'); p.chmod(0o755)
        archive = self.root / 'bin/launcher.zip'
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('POE2 Unofficial Launcher.exe', 'fixture')
            z.writestr('resources/app.asar', 'fixture')
        (self.root / 'bin/release.json').write_text(json.dumps({'version': 'test', 'sha256': hashlib.sha256(archive.read_bytes()).hexdigest()}))
        for name in ['capsule','hero','logo','wide','icon']:
            (self.root / 'assets' / (name+'.png')).write_bytes(b'fixture')
        (self.root / 'launcher_updater.py').write_text('fixture')
        self.patcher = patch.object(Manager, 'ensure_stopped')
        self.patcher.start(); self.addCleanup(self.patcher.stop)

    def test_failed_repair_keeps_current_and_stale_backup(self):
        self.manager.prepare_install('123')
        old = self.manager.base / '.launcher-previous'
        old.mkdir()
        (old / 'old').touch()
        with patch('manager.shutil.disk_usage') as usage:
            usage.return_value.free = 0
            with self.assertRaisesRegex(ValueError, '공간'):
                self.manager.prepare_install('123')
        self.assertTrue((self.manager.app / 'resources/app.asar').exists())
        self.assertTrue((old / 'old').exists())

    def entries(self, values):
        (self.manager.account('123') / 'shortcuts.vdf').write_bytes(vdf(values))

    def registered_entry(self, appid=0x90000001):
        reply = self.manager.install_reply({})
        return {'appid': appid, 'AppName': reply['name'], 'Exe': '"/bin/bash"',
                'StartDir': reply['home'], 'LaunchOptions': reply['options']}

    def register(self, appid=0x90000001):
        self.entries([self.registered_entry(appid)])
        self.assertTrue(self.manager.finish_install('123', appid)['ok'])

    def test_waits_for_saved_shortcut_before_claiming_or_cleaning_up(self):
        m = self.manager
        m.prepare_install('123')
        m.prepare_install('123')
        saved = self.registered_entry()
        for snapshot in ([], [{**saved, 'AppName':'bash', 'LaunchOptions':''}],
                         [{**saved, 'AppName':'bash'}], [{**saved, 'StartDir':''}]):
            self.entries(snapshot)
            result = m.finish_install('123', saved['appid'])
            self.assertTrue(result['pending'])
            self.assertFalse(result['ok'])
            self.assertEqual(m.record('123')['phase'], 'registering')
            self.assertTrue((m.base / '.launcher-previous').exists())
        self.entries([{k.lower():v for k,v in saved.items()}])
        self.assertTrue(m.finish_install('123', saved['appid'])['ok'])
        self.assertFalse((m.base / '.launcher-previous').exists())

    def test_interrupted_registration_repairs_only_our_start_directory(self):
        m = self.manager
        partial = {**self.registered_entry(), 'AppName':'bash', 'LaunchOptions':''}
        other = {**partial, 'appid':0x90000002, 'StartDir':'/home/deck'}
        self.entries([other])
        first = m.prepare_install('123')
        self.assertIsNone(first['existing'])
        self.assertEqual(first['occupiedIds'], [other['appid']])
        self.assertIsNone(m.prepare_install('123')['existing'])
        self.entries([other, partial])
        self.assertIsNone(m.prepare_remove('123')['appid'])
        self.assertEqual(m.prepare_install('123')['existing'], partial['appid'])
        self.assertIsNone(m.prepare_remove('123')['appid'])
        self.entries([other, self.registered_entry()])
        self.assertTrue(m.finish_install('123', partial['appid'])['ok'])
        self.assertEqual(m.prepare_remove('123')['appid'], partial['appid'])

    def test_refuses_foreign_arguments_and_ambiguous_bash(self):
        m = self.manager
        m.prepare_install('123')
        partial = {**self.registered_entry(), 'AppName':'bash', 'LaunchOptions':''}
        self.entries([partial, {**partial, 'appid':0x90000002}])
        with self.assertRaisesRegex(ValueError, '여러 개'): m.prepare_install('123')
        self.entries([{**partial, 'LaunchOptions':'/some/other.sh'}])
        with self.assertRaisesRegex(ValueError, '변경'): m.finish_install('123', partial['appid'])
        self.assertIsNone(m.prepare_install('123')['existing'])
        self.entries([{**self.registered_entry(), 'LaunchOptions':'/some/other.sh'}])
        with self.assertRaisesRegex(ValueError, '같은 이름'): m.prepare_install('123')

    def test_remove_recovers_install_interrupted_before_shortcut_registration(self):
        self.manager.prepare_install('123')
        self.assertIsNone(self.manager.prepare_remove('123')['appid'])
        self.manager.finish_remove('123', 0)
        self.assertFalse(self.manager.app.exists())
        self.assertFalse(self.manager.manifest('123').exists())

    def test_remove_after_interrupted_repair_cleans_old_runtime_and_keeps_other_artwork(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        extra = m.base / 'artwork/my-cover.png'
        extra.write_bytes(b'custom')
        m.prepare_install('123')
        previous = m.base / '.launcher-previous'
        self.assertTrue(previous.is_dir())
        self.entries([])
        m.finish_remove('123', 0x90000001)
        self.assertEqual((previous.exists(), extra.is_file()), (False, True))
        self.assertEqual(extra.read_bytes(), b'custom')
        self.assertFalse((extra.parent / 'logo.png').exists())

    def test_other_steam_user_keeps_shared_runtime_and_artwork(self):
        m = self.manager
        other = m.steam / 'userdata/456/config'
        other.mkdir(parents=True)
        m.prepare_install('123')
        self.register()
        m.prepare_install('456')
        (other / 'shortcuts.vdf').write_bytes(vdf([self.registered_entry()]))
        m.finish_install('456', 0x90000001)
        self.entries([])
        m.finish_remove('123', 0x90000001)
        self.assertTrue(m.status('456')['installed'])
        self.assertTrue((m.base / 'artwork/icon.png').is_file())
        self.assertTrue(m.status('456')['registered'])
        (other / 'shortcuts.vdf').write_bytes(vdf([]))
        m.finish_remove('456', 0x90000001)
        self.assertFalse(m.app.exists())
        self.assertFalse((m.base / 'artwork').exists())

    def test_vdf_root_casing_cannot_hide_a_saved_shortcut(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        target = m.account('123') / 'shortcuts.vdf'
        data = target.read_bytes()
        target.write_bytes(data.replace(b'shortcuts', b'Shortcuts'))
        self.assertTrue(m.status('123')['registered'])
        with self.assertRaisesRegex(ValueError, '저장'):
            m.finish_remove('123', 0x90000001)
        target.write_bytes(data.replace(b'shortcuts', b'unknown'))
        with self.assertRaisesRegex(ValueError, '형식'):
            m.finish_remove('123', 0x90000001)
        self.assertTrue(m.wrapper.is_file())

    def test_corrupt_marker_does_not_disable_removal_or_same_runtime_repair(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        marker = m.app / '.launcher-build.json'
        for bad in ('{', '[]', '{"build":"bad"}'):
            marker.write_text(bad)
            self.assertTrue(m.status('123')['managed'])
            m.prepare_install('123')
            self.register()
            self.assertEqual(json.loads(marker.read_text())['version'], 'test')
        marker.write_text('{')
        asar = m.app / 'resources/app.asar'
        asar.write_bytes(b'possibly newer runtime')
        with self.assertRaisesRegex(ValueError, '버전'):
            m.prepare_install('123')
        self.assertEqual(asar.read_bytes(), b'possibly newer runtime')

    def test_busy_updater_blocks_install_and_removal_without_disturbing_runtime(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        asar = m.app / 'resources/app.asar'
        asar.write_bytes(b'current runtime')
        lock = m.base / '.launcher-update.lock'
        lock.touch()
        def busy(fd, flags):
            self.assertTrue(os.path.samefile(fd, lock))
            raise BlockingIOError()
        fcntl = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=busy)
        with patch.dict('sys.modules', fcntl=fcntl):
            for op in (m.prepare_install, m.prepare_remove):
                with self.assertRaisesRegex(ValueError, '업데이트'):
                    op('123')
            self.entries([])
            with self.assertRaisesRegex(ValueError, '업데이트'):
                m.finish_remove('123', 0x90000001)
        self.assertEqual(asar.read_bytes(), b'current runtime')
        self.assertTrue(lock.exists())

    def test_install_remove_preserves_game_and_prefix(self):
        game = self.manager.base / 'compatdata/pfx/drive_c/Kakaogames/Path of Exile2/Content.ggpk'
        game.parent.mkdir(parents=True); game.write_bytes(b'game-data')
        reply = self.manager.prepare_install('123')
        self.assertTrue(self.manager.app.is_dir())
        self.assertIn('Proton 10.0', self.manager.wrapper.read_text())
        self.register()
        self.assertEqual(self.manager.prepare_remove('123')['appid'], 0x90000001)
        self.entries([])
        self.manager.finish_remove('123', 0x90000001)
        self.assertFalse(self.manager.app.exists())
        self.assertFalse(self.manager.wrapper.exists())
        self.assertEqual(game.read_bytes(), b'game-data')

    def test_game_inside_launcher_blocks_repair_and_removal_before_any_file_is_lost(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        game = m.app / 'Path of Exile 2/Content.ggpk'
        game.parent.mkdir()
        game.write_bytes(b'game-data')
        for action in (m.prepare_install, m.prepare_remove):
            with self.assertRaisesRegex(ValueError, 'Content.ggpk'):
                action('123')
            self.assertTrue(m.status('123')['registered'])
            self.assertEqual(game.read_bytes(), b'game-data')
        self.entries([])
        with self.assertRaisesRegex(ValueError, 'Content.ggpk'):
            m.finish_remove('123', 0x90000001)
        self.assertTrue(m.wrapper.is_file())
        self.assertEqual(game.read_bytes(), b'game-data')
        self.assertEqual(m.record('123')['phase'], 'installed')

    def test_adopts_existing_shortcut_and_removes_only_legacy_launcher(self):
        legacy = self.manager.base / 'compatdata/pfx/drive_c/users/steamuser/AppData/Local/Programs/poe2-unofficial-launcher'
        legacy.mkdir(parents=True); (legacy / 'POE2 Unofficial Launcher.exe').write_text('old')
        self.entries([{'appid':0x90000002,'Exe':'/bin/bash','LaunchOptions':'"'+str(self.manager.wrapper)+'"'}])
        self.assertEqual(self.manager.prepare_install('123')['existing'], 0x90000002)
        self.register(0x90000002)
        self.entries([])
        self.manager.finish_remove('123', 0x90000002)
        self.assertFalse(legacy.exists())
        self.assertTrue((self.manager.base / 'compatdata').exists())

    def test_refuses_modified_shortcut_and_wrong_id(self):
        self.manager.prepare_install('123'); self.register(0x90000003)
        self.entries([{'appid':0x90000003,'Exe':'/somewhere/else','LaunchOptions':''}])
        with self.assertRaisesRegex(ValueError, '변경'): self.manager.prepare_remove('123')
        with self.assertRaisesRegex(ValueError, '다릅니다'): self.manager.finish_remove('123', 0x90000004)
        self.assertTrue(self.manager.app.exists())

    def test_bad_payload_is_rejected_without_installing(self):
        (self.root / 'bin/launcher.zip').write_bytes(b'bad')
        with self.assertRaisesRegex(ValueError, '무결성'): self.manager.prepare_install('123')
        self.assertFalse(self.manager.app.exists())

    def test_incomplete_repair_cannot_discard_installed_memory_helper(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        helper = m.app / 'resources/launch_memory.py'
        helper.write_text('memory fixture')
        with self.assertRaisesRegex(ValueError, 'launch_memory.py'):
            m.prepare_install('123')
        self.assertEqual(helper.read_text(), 'memory fixture')
        self.assertEqual(m.record('123')['phase'], 'installed')

    def test_retry_and_repair_keep_a_single_owned_app(self):
        self.manager.prepare_install('123')
        self.manager.prepare_install('123')
        self.register(0x90000005)
        self.assertFalse((self.manager.base / '.launcher-previous').exists())
        self.assertEqual(self.manager.record('123')['phase'], 'installed')

    def test_no_recursive_deletion_of_shared_prefix(self):
        prefix = self.manager.base / 'compatdata'
        prefix.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, '경로'): self.manager._remove_directory(prefix)
        self.assertTrue(prefix.exists())

    def test_old_plugin_cannot_downgrade_new_launcher(self):
        self.manager.prepare_install('123')
        marker = self.manager.app / '.launcher-build.json'
        marker.write_text(json.dumps({'build':99,'version':'newer-launcher'}))
        exe = self.manager.app / 'POE2 Unofficial Launcher.exe'
        exe.write_text('newer-binary')
        self.manager.prepare_install('123')
        self.assertEqual(exe.read_text(), 'newer-binary')
        self.assertEqual(self.manager.status('123')['version'], 'newer-launcher')

    def test_repair_after_interrupted_swap_preserves_the_latest_runtime(self):
        m = self.manager
        m.prepare_install('123')
        (m.app / '.launcher-build.json').write_text(json.dumps({'build':99,'version':'newer'}))
        exe = m.app / 'POE2 Unofficial Launcher.exe'
        exe.write_bytes(b'newer')
        for backup in ('.launcher-update-backup', '.launcher-previous'):
            with self.subTest(backup=backup):
                m.app.replace(m.base / backup)
                m.prepare_install('123')
                self.assertEqual(exe.read_bytes(), b'newer')
                self.assertEqual(m.status('123')['version'], 'newer')

    def test_repair_recovers_disk_space_only_from_its_interrupted_extraction(self):
        m = self.manager
        m.prepare_install('123')
        untracked = m.base / '.launcher-stage-other'
        untracked.mkdir()
        (untracked / 'old-launch-poe2.sh').write_bytes(b'original')
        leftover = m.base / '.launcher-stage-abcdefgh'
        (leftover / 'launcher').mkdir(parents=True)
        (leftover / 'launcher/partial').write_bytes(b'partial')
        (m.base / '.launcher-extraction.json').write_text(json.dumps({
            'stage': leftover.name, 'inode': leftover.stat().st_ino, 'device': leftover.stat().st_dev,
        }))
        def available(_):
            return SimpleNamespace(free=0 if leftover.exists() else 2**30)
        with patch('manager.shutil.disk_usage', side_effect=available):
            m.prepare_install('123')
        self.assertFalse(leftover.exists())
        self.assertFalse((m.base / '.launcher-extraction.json').exists())
        self.assertEqual((untracked / 'old-launch-poe2.sh').read_bytes(), b'original')

    def test_refuses_archive_escape(self):
        archive = self.root / 'bin/launcher.zip'
        with zipfile.ZipFile(archive, 'w') as z: z.writestr('../escape', 'bad')
        (self.root / 'bin/release.json').write_text(json.dumps({'version':'test','sha256':hashlib.sha256(archive.read_bytes()).hexdigest()}))
        with self.assertRaisesRegex(ValueError, '압축'): self.manager.prepare_install('123')
        self.assertFalse((self.manager.base / 'escape').exists())

    def test_dependencies_only_report_missing_tools(self):
        (self.manager.steam / 'steamapps/common/Proton 10.0/proton').unlink()
        reply = self.manager.installation_dependencies('123')
        self.assertEqual([d['appid'] for d in reply['dependencies'] if not d['installed']], [3658110])
        with self.assertRaisesRegex(ValueError, '필수 Steam 도구'):
            self.manager.prepare_install('123')
        self.assertFalse(self.manager.app.exists())

    def test_fresh_install_creates_proton_parent_before_first_launch(self):
        self.assertFalse((self.manager.base / 'compatdata').exists())
        self.manager.prepare_install('123')
        prefix = self.manager.base / 'compatdata'
        self.assertTrue(prefix.is_dir())
        # This failed on a fresh Bazzite install before Proton could initialize.
        with (prefix / 'pfx.lock').open('w') as lock: lock.write('lock')
        wrapper = self.manager.wrapper.read_text()
        self.assertLess(wrapper.index('mkdir -p -- "$STEAM_COMPAT_DATA_PATH"'), wrapper.index(' --verb=run -- '))

    @unittest.skipUnless(shutil.which('bash'), 'requires Bash')
    def test_sniper_argv_with_and_without_launcher_memory_helper(self):
        # Simulate an update between two iterations, and then a rollback.
        m = self.manager
        m.base = PurePosixPath("deck's files")
        m.app = m.base / 'launcher'
        m.steam = PurePosixPath('Steam Library')
        helper = m.app / 'resources/launch_memory.py'
        file = self.home / helper
        file.parent.mkdir(parents=True)
        script = """
python3() { return 0; }
sniper() {
  printf '%s\\n' "$@"
  if [ ! -f "$base/launcher/resources/launch_memory.py" ]; then
    touch "$base/launcher/resources/launch_memory.py" "$base/launcher-update-restart.flag"
  fi
  return 17
}
""" + m._wrapper('Proton 10.0/proton', 'sniper')
        for _ in range(2):
            result = subprocess.run(['bash', '-s', '--', 'test arg', '$HOME'], cwd=self.home,
                                    input=script, text=True, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 17, result.stderr)
            runtime = ['--verb=run', '--']
            proton = ['Proton 10.0/proton', 'run', str(m.app / 'POE2 Unofficial Launcher.exe'), 'test arg', '$HOME']
            log = self.home / m.base / 'launcher.log'
            self.assertEqual(log.read_text().splitlines(), runtime + proton + runtime +
                             ['python3', '-I', '-S', str(helper), 'launcher'] + proton)
            file.unlink()
            log.unlink()

    def test_dependency_waits_for_steam_download_completion(self):
        manifest = self.manager.steam / 'steamapps/appmanifest_3658110.acf'
        manifest.write_text('"StateFlags" "1026"')
        self.assertFalse(self.manager.installation_dependencies('123')['dependencies'][0]['installed'])
        manifest.write_text('"StateFlags" "4"')
        self.assertTrue(self.manager.installation_dependencies('123')['dependencies'][0]['installed'])

    def test_tools_on_another_library_are_used_in_wrapper(self):
        (self.manager.steam / 'steamapps/common/Proton 10.0/proton').unlink()
        sd = self.home / 'SD card/SteamLibrary'
        proton = sd / 'steamapps/common/Proton 10.0/proton'
        proton.parent.mkdir(parents=True); proton.write_text('tool'); proton.chmod(0o755)
        (self.manager.steam / 'steamapps/libraryfolders.vdf').write_text('"libraryfolders" { "1" { "path" "'+sd.as_posix()+'" } }')
        self.assertTrue(all(d['installed'] for d in self.manager.installation_dependencies('123')['dependencies']))
        self.manager.prepare_install('123')
        self.assertIn(str(proton), self.manager.wrapper.read_text())

    def test_unusable_steam_tool_selects_executable_copy_or_reports_permission(self):
        m = self.manager
        unusable = m.steam / 'steamapps/common/Proton 10.0/proton'
        sd = self.home / 'Other Library'
        good = sd / 'steamapps/common/Proton 10.0/proton'
        (m.steam / 'steamapps/libraryfolders.vdf').write_text('"path" "' + sd.as_posix() + '"')
        with patch('manager.os.access', side_effect=lambda path, mode: path != unusable):
            with self.assertRaisesRegex(ValueError, 'Proton 10.0.*실행 권한'):
                m.installation_dependencies('123')
            good.parent.mkdir(parents=True)
            good.write_text('tool')
            self.assertEqual(m.dependency_paths()[3658110], good)

    def test_repair_cannot_adopt_a_repurposed_shortcut(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        self.entries([{'appid': 0x90000001, 'AppName': 'Another title', 'Exe': '/bin/other'}])
        with self.assertRaisesRegex(ValueError, '변경'):
            m.prepare_install('123')
        with self.assertRaisesRegex(ValueError, '변경'):
            m.finish_install('123', 0x90000001)
        self.assertEqual(m.record('123')['phase'], 'installed')

    def test_reregistered_shortcut_uses_live_id_and_rechecks_removal(self):
        m = self.manager
        reply = m.prepare_install('123')
        self.register()
        replacement = {'appid': 0x90000002, 'Exe': '/bin/bash', 'LaunchOptions': reply['options']}
        self.entries([{'appid': 0x90000001, 'Exe': '/bin/other'}, replacement])
        self.assertEqual(m.prepare_remove('123')['appid'], 0x90000002)
        self.entries([{**replacement, 'appid': 0x90000003}])
        with self.assertRaisesRegex(ValueError, '변경'):
            m.finish_remove('123', 0x90000002)
        self.assertTrue(m.wrapper.exists())
        self.assertEqual(m.prepare_install('123')['existing'], 0x90000003)

    def test_missing_shortcut_never_falls_back_to_unverified_id(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        self.entries([])
        self.assertFalse(m.prepare_remove('123')['registered'])
        self.assertIsNone(m.prepare_install('123')['existing'])

    def test_newer_runtime_rebuilds_wrapper_and_helper_after_proton_move(self):
        m = self.manager
        m.prepare_install('123')
        (m.app / '.launcher-build.json').write_text(json.dumps({'build': 99, 'version': 'updated'}))
        (m.app / 'resources/launcher_updater.py').write_text('newer helper')
        (m.app / 'resources/app.asar').write_text('newer runtime')
        m.wrapper.unlink()
        (m.base / 'launcher_updater.py').unlink()
        self.assertFalse(m.status('123')['installed'])
        sd = self.home / 'SD card/SteamLibrary'
        new_proton = sd / 'steamapps/common/Proton 10.0/proton'
        new_proton.parent.mkdir(parents=True)
        (m.steam / 'steamapps/common/Proton 10.0/proton').rename(new_proton)
        (m.steam / 'steamapps/libraryfolders.vdf').write_text('"path" "' + sd.as_posix() + '"')
        m.prepare_install('123')
        self.assertIn(str(new_proton), m.wrapper.read_text())
        self.assertEqual((m.base / 'launcher_updater.py').read_text(), 'newer helper')
        self.assertEqual((m.app / 'resources/app.asar').read_text(), 'newer runtime')
        self.assertTrue(m.status('123')['installed'])
        (m.app / 'resources/app.asar').unlink()
        with self.assertRaisesRegex(ValueError, '최신 Decky ZIP'):
            m.prepare_install('123')

    def test_repair_rolls_back_wrapper_helper_artwork_runtime_and_record(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        previous = m.base / '.launcher-previous'
        previous.mkdir()
        paths = [m.wrapper, m.base / 'launcher_updater.py', m.app / 'resources/app.asar',
                 previous / 'old', *list((m.base / 'artwork').glob('*.png'))]
        for i, path in enumerate(paths):
            path.write_text('old-' + str(i))
        from manager import atomic_json
        def fail_record(file, value):
            if file == m.manifest('123'): raise OSError('manifest write failed')
            atomic_json(file, value)
        with patch('manager.atomic_json', side_effect=fail_record), self.assertRaisesRegex(OSError, 'manifest'):
            m.prepare_install('123')
        for i, path in enumerate(paths):
            self.assertEqual(path.read_text(), 'old-' + str(i))
        self.assertEqual(m.record('123')['phase'], 'installed')

    def test_poe1_patcher_and_ggg_processes_block_mutations(self):
        self.patcher.stop()
        proc = self.home / '715'
        proc.mkdir()
        with patch.object(Path, 'iterdir', return_value=[proc]):
            for name in ['POE_Launcher.exe', 'PathOfExile.exe', 'PathOfExile_x64.exe', 'PathOfExile_Setup.exe']:
                (proc / 'cmdline').write_bytes(('C:/Game/' + name).encode() + bytes(1))
                with self.assertRaisesRegex(ValueError, '종료'):
                    self.manager.ensure_stopped()
            (proc / 'cmdline').write_bytes(b'/bin/wine64-preloader\0"C:/Game/PathOfExile2_Setup.exe"\0')
            with self.assertRaisesRegex(ValueError, '종료'):
                self.manager.ensure_stopped()


if __name__ == '__main__': unittest.main()
