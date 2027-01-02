from pathlib import Path, PurePosixPath
import hashlib
import json
import os
import shlex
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
    @unittest.skipUnless(shutil.which("bash"), "requires Bash")
    def test_steam_reaper_preserved_before_proton_selection(self):
        from manager import STEAM_SELECTION
        # Substitute a shell function for exec to inspect the exact forwarding.
        body = 'exec() { printf "%s\\n" "$@"; exit; }\n' + STEAM_SELECTION
        prefix = ['/steam/steamrt64/steam-launch-wrapper', '--oom-score-adjust',
                  '900', '--', '/steam/steamrt64/reaper', 'SteamLaunch',
                  'AppId=4266719378', '--']
        for tail in (['/bin/bash'], ['/tools/Proton-GE Latest/proton', 'waitforexitandrun', '/bin/bash']):
            result = subprocess.run(['bash', '-c', body, 'launch script', '--steam-command',
                                     '~/.lsfg', '~/.local/bin/mako-run', *prefix, *tail], check=True, text=True, capture_output=True,
                                    env=dict(os.environ, STEAM_COMPAT_CLIENT_INSTALL_PATH='/steam'))
            self.assertEqual(result.stdout.splitlines(), prefix + [
                '/bin/bash', 'launch script', '--steam-command', *tail])

    def test_repair_keeps_recognized_decky_prefixes_once(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        entry = self.registered_entry()
        args = m._steam_args()
        options = args[:-1] + ['~/.lsfg', '$HOME/.local/bin/mako-run', args[-1]]
        entry['LaunchOptions'] = shlex.join(options)
        self.entries([entry])
        for _ in range(2):
            result = m.prepare_install('123')
            self.assertEqual(shlex.split(result['options']), options)
            self.assertTrue(m.finish_install('123', entry['appid'])['ok'])

    def test_decky_wrapper_shortcut(self):
        import shlex
        args = self.manager._steam_args()
        for token in ('~/.lsfg', str(self.home / '.local/bin/mako-run'), 'unknown'):
            options = shlex.join(args[:-1] + [token, args[-1]])
            self.assertEqual(self.manager.matches({'Exe': '/bin/bash', 'LaunchOptions': options}),
                             token != 'unknown')

    def test_migrate_legacy_decky_options_preserves_id_and_profiles(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        entry = self.registered_entry()
        appid = entry['appid']
        for prefixes in (['~/.lsfg'], [str(self.home / '.local/bin/mako-run')],
                         ['$HOME/.local/bin/mako-launch', '~/.lsfg'], []):
            with self.subTest(prefixes=prefixes):
                entry['LaunchOptions'] = shlex.join([*prefixes, '%command%', str(m.wrapper)])
                self.entries([entry])
                self.assertTrue(m.status('123')['registered'])
                self.assertEqual(m.prepare_remove('123')['appid'], appid)
                reply = m.prepare_install('123')
                self.assertEqual(reply['existing'], appid)
                self.assertEqual(shlex.split(reply['options']),
                                 [*m._steam_args()[:-1], *prefixes, '%command%'])
                # We must not mark the migration complete while Steam still has old options.
                self.assertTrue(m.finish_install('123', appid)['pending'])
                entry['LaunchOptions'] = reply['options']
                self.entries([entry])
                self.assertTrue(m.finish_install('123', appid)['ok'])
                self.assertEqual(m.prepare_install('123')['options'], reply['options'])

    def test_legacy_shortcut_rejects_unrecognized_commands_and_arguments(self):
        m = self.manager
        for args in (['/other/command', '%command%', str(m.wrapper)],
                     ['~/.lsfg', '%command%', '/other/script'],
                     ['~/.lsfg', '%command%', str(m.wrapper), 'extra'],
                     ['~/.lsfg', '%command%', '%command%', str(m.wrapper)]):
            self.assertFalse(m.matches({'Exe': '/bin/bash', 'LaunchOptions': shlex.join(args)}))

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

    def test_registration_preserves_previous_runtime_if_new_install_breaks(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        m.prepare_install('123')
        (m.app / 'resources/app.asar').unlink()
        with self.assertRaisesRegex(ValueError, '설치/복구'):
            m.finish_install('123', 0x90000001)
        self.assertEqual((m.base / '.launcher-previous/resources/app.asar').read_bytes(), b'fixture')
        self.assertEqual(m.record('123')['phase'], 'registering')

    def test_interrupted_registration_repairs_only_our_start_directory(self):
        m = self.manager
        partial = {**self.registered_entry(), 'AppName':'bash', 'LaunchOptions':''}
        other = {**partial, 'appid':0x90000002, 'StartDir':'/home/deck'}
        self.entries([other])
        first = m.prepare_install('123')
        self.assertIsNone(first['existing'])
        self.assertEqual(first['occupiedIds'], [other['appid']])
        self.assertIsNone(m.prepare_install('123')['existing'])
        # Without our start directory nothing proves ownership, so it cannot block removal.
        self.assertIsNone(m.prepare_remove('123')['appid'])
        self.entries([other, partial])
        for _ in range(2):
            with self.assertRaisesRegex(ValueError, '설치/복구'): m.prepare_remove('123')
            self.assertEqual(m.prepare_install('123')['existing'], partial['appid'])
        self.entries([other, self.registered_entry()])
        self.assertTrue(m.finish_install('123', partial['appid'])['ok'])
        self.assertEqual(m.prepare_remove('123')['appid'], partial['appid'])

    def test_named_new_shortcut_is_completed_only_if_it_is_still_untouched(self):
        m = self.manager
        created = {'appid':0x90000005, 'AppName':'bash', 'Exe':'"/bin/bash"', 'StartDir':'', 'LaunchOptions':''}
        m.prepare_install('123')
        for start in ('', '"/bin/"', '/usr/bin'):
            self.entries([{**created, 'StartDir':start}])
            self.assertIsNone(m.prepare_install('123')['existing'])
            self.assertEqual(m.prepare_install('123', created['appid'])['existing'], created['appid'])
        for other in ({'LaunchOptions':'/some/other.sh'}, {'Exe':'/bin/other'}, {'AppName':'My Script'},
                      {'StartDir':'/home/deck'}, {'appid':0x90000006}):
            self.entries([{**created, **other}])
            self.assertIsNone(m.prepare_install('123', created['appid'])['existing'])
        self.entries([created, created])
        self.assertIsNone(m.prepare_install('123', created['appid'])['existing'])
        for bad in (None, '2415919109', 5, True):
            self.entries([created])
            self.assertIsNone(m.prepare_install('123', bad)['existing'])
        # A finished launcher always takes precedence.
        self.register()
        self.entries([self.registered_entry(), created])
        self.assertEqual(m.prepare_install('123', created['appid'])['existing'], 0x90000001)

    def test_unfinished_shortcut_cannot_be_orphaned_by_removal(self):
        m = self.manager
        m.prepare_install('123')
        partial = {**self.registered_entry(), 'AppName':'bash', 'LaunchOptions':''}
        duplicate = {**partial, 'appid':0x90000002}
        # Steam can save the entry before or after the removal was prepared.
        self.assertEqual(m.prepare_remove('123'), {'ok': True, 'appid': None, 'registered': False})
        for saved, message in (([partial], '설치/복구'), ([partial, duplicate], '여러 개')):
            self.entries(saved)
            before = (m.account('123') / 'shortcuts.vdf').read_bytes()
            for action in (lambda: m.prepare_remove('123'), lambda: m.finish_remove('123', 0)):
                with self.subTest(saved=len(saved)), self.assertRaisesRegex(ValueError, message): action()
            self.assertEqual((m.account('123') / 'shortcuts.vdf').read_bytes(), before)
            self.assertTrue(m.app.is_dir() and m.status('123')['managed'])
        # Finishing the registration makes the same entry removable.
        self.entries([partial])
        self.assertEqual(m.prepare_install('123')['existing'], partial['appid'])
        self.register(partial['appid'])
        self.assertEqual(m.prepare_remove('123')['appid'], partial['appid'])
        self.entries([])
        self.assertTrue(m.finish_remove('123', partial['appid'])['ok'])
        self.assertFalse(m.manifest('123').exists())

    def test_unrelated_bash_shortcut_does_not_block_removal(self):
        m = self.manager
        m.prepare_install('123')
        self.entries([{**self.registered_entry(), 'AppName':'bash', 'LaunchOptions':'', 'StartDir':'/home/deck'}])
        before = (m.account('123') / 'shortcuts.vdf').read_bytes()
        self.assertIsNone(m.prepare_remove('123')['appid'])
        self.assertTrue(m.finish_remove('123', 0)['ok'])
        self.assertEqual((m.account('123') / 'shortcuts.vdf').read_bytes(), before)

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
        candidate = self.manager.base / '.launcher-update-next.json'
        candidate.write_text('{}')
        self.manager.finish_remove('123', 0)
        self.assertFalse(self.manager.app.exists())
        self.assertFalse(self.manager.manifest('123').exists())
        self.assertFalse(candidate.exists())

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

    def test_invalid_artwork_path_blocks_removal_before_library_and_runtime_changes(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        icon = m.base / 'artwork/icon.png'
        icon.unlink()
        icon.mkdir()
        with self.assertRaisesRegex(ValueError, '이미지'):
            m.prepare_remove('123')
        self.entries([])
        with self.assertRaisesRegex(ValueError, '이미지'):
            m.finish_remove('123', 0x90000001)
        self.assertTrue(m.app.is_dir())
        self.assertTrue(m.wrapper.is_file())

    def test_invalid_cleanup_files_leave_runtime_and_account_record_intact(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        appid = 0x90000001
        grid = m.account('123') / 'grid'
        grid.mkdir(exist_ok=True)
        for invalid in (grid / f'{appid}_hero.png', m.base / 'launcher-update-status.json'):
            with self.subTest(file=invalid.name):
                invalid.mkdir()
                with self.assertRaises(ValueError):
                    m.prepare_remove('123')
                self.entries([])
                with self.assertRaises(ValueError):
                    m.finish_remove('123', appid)
                self.assertTrue(m.app.is_dir())
                self.assertTrue(m.wrapper.is_file())
                self.assertTrue(m.manifest('123').is_file())
                invalid.rmdir()
                self.entries([self.registered_entry()])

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

    def test_damaged_shortcut_records_cannot_hide_our_live_entry(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        target = m.account('123') / 'shortcuts.vdf'
        saved = target.read_bytes()
        duplicate = vdf([self.registered_entry(), {'appid': 0x90000002, 'Exe':'/bin/other'}])
        for data in (saved[:-1], saved[:-1] + vdf([]), vdf([]) + saved,
                     duplicate.replace(b'\x001\x00\x02appid', b'\x000\x00\x02appid')):
            with self.subTest(length=len(data)):
                target.write_bytes(data)
                with self.assertRaisesRegex(ValueError, '형식'):
                    m.finish_remove('123', 0x90000001)
                self.assertTrue(m.wrapper.is_file())
                self.assertTrue(m.manifest('123').is_file())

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

    def test_corrupt_account_record_can_be_rebuilt_but_cannot_authorize_removal(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        for data in (b'{', b'[]', b'{"appid":"incorrect"}', b'{"appid":123}', b'\xff'):
            with self.subTest(data=data):
                m.manifest('123').write_bytes(data)
                status = m.status('123')
                self.assertTrue(status['registered'])
                self.assertFalse(status['managed'])
                with self.assertRaisesRegex(ValueError, '관리 기록'):
                    m.prepare_remove('123')
                self.assertTrue(m.app.is_dir())
                reply = m.prepare_install('123')
                self.assertEqual(reply['existing'], 0x90000001)
                self.assertTrue(m.finish_install('123', reply['existing'])['ok'])
                self.assertTrue(m.status('123')['managed'])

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
        self.assertTrue(self.manager.finish_install('123', 0x90000002)['pending'])
        self.assertEqual(shlex.split(self.registered_entry()['LaunchOptions']),
                         ['/bin/bash', str(self.manager.wrapper), '--steam-command', '%command%'])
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

    def test_finished_install_and_removal_clear_stages_left_by_power_loss(self):
        m = self.manager
        def leave(name, file, marked=True):
            path = m.base / name / file
            path.parent.mkdir(parents=True); path.write_bytes(b'old')
            stage = m.base / name
            if marked:
                (stage / f'.decky-stage-{stage.stat().st_ino}').touch()
            return path
        m.prepare_install('123')
        stale = leave('.launcher-stage-abcdefgh', 'launcher/resources/app.asar')
        game = leave('.launcher-stage-withgame', 'stale-previous/Content.ggpk')
        unowned = leave('.launcher-stage-12345678', 'old-launch-poe2.sh', False)
        unrelated = leave('.launcher-stage-87654321', 'personal.txt')
        self.register()
        self.assertFalse(stale.exists())
        self.assertTrue(game.exists())
        self.assertTrue(m.status('123')['installed'])
        stale = leave('.launcher-stage-abcdefgh', 'old-launch-poe2.sh')
        m.prepare_remove('123')
        self.entries([])
        m.finish_remove('123', 0x90000001)
        self.assertFalse(stale.parent.exists())
        self.assertTrue(game.exists())
        self.assertTrue(unowned.exists())
        self.assertTrue(unrelated.exists())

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

    def test_ambiguous_bundle_is_rejected_before_extraction(self):
        archive = self.root / 'bin/launcher.zip'
        with zipfile.ZipFile(archive, 'a') as z:
            z.writestr('resources/./app.asar', b'wrong version')
        (self.root / 'bin/release.json').write_text(json.dumps({
            'version': 'test', 'sha256': hashlib.sha256(archive.read_bytes()).hexdigest()}))
        with self.assertRaisesRegex(ValueError, '압축'):
            self.manager.prepare_install('123')
        self.assertFalse(self.manager.app.exists())

    def test_dependencies_only_report_missing_tools(self):
        (self.manager.steam / 'steamapps/common/Proton 10.0/proton').unlink()
        reply = self.manager.installation_dependencies('123')
        self.assertEqual([d['appid'] for d in reply['dependencies'] if not d['installed']], [3658110])
        with self.assertRaisesRegex(ValueError, '필수 Steam 도구'):
            self.manager.prepare_install('123')
        self.assertFalse(self.manager.app.exists())

    def test_empty_tool_files_do_not_count_as_installed(self):
        m = self.manager
        for tool in m.dependency_paths().values():
            tool.write_bytes(b'')
        self.assertEqual([d['installed'] for d in m.installation_dependencies('123')['dependencies']],
                         [False, False])
        with self.assertRaisesRegex(ValueError, '필수 Steam 도구'):
            m.prepare_install('123')

    def test_rechecks_tool_location_after_extraction_before_committing_wrapper(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        old = m.wrapper.read_bytes()
        old_record = m.record('123')
        from manager import extract_runtime
        proton = m.dependency_paths()[3658110]
        alternative = self.home / 'SD card/SteamLibrary'
        def move_while_extracting(*args):
            extract_runtime(*args)
            moved = alternative / 'steamapps/common/Proton 10.0/proton'
            moved.parent.mkdir(parents=True)
            proton.replace(moved)
            (m.steam / 'steamapps/libraryfolders.vdf').write_text('"path" "' + alternative.as_posix() + '"')
        with patch('manager.extract_runtime', side_effect=move_while_extracting):
            m.prepare_install('123')
        self.assertNotEqual(old, m.wrapper.read_bytes())
        self.assertIn(str(alternative), m.wrapper.read_text())
        self.assertEqual(old_record['appid'], m.record('123')['appid'])

    def test_tool_disappearing_during_extraction_keeps_prior_install(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        current = m.app / 'resources/app.asar'
        current.write_bytes(b'prior installation')
        from manager import extract_runtime
        def unplug(*args):
            extract_runtime(*args)
            m.dependency_paths()[1628350].unlink()
        with patch('manager.extract_runtime', side_effect=unplug), self.assertRaisesRegex(ValueError, '필수 Steam 도구'):
            m.prepare_install('123')
        self.assertEqual(current.read_bytes(), b'prior installation')
        self.assertEqual(m.record('123')['phase'], 'installed')

    def test_empty_launcher_scripts_are_reported_as_incomplete(self):
        m = self.manager
        m.prepare_install('123')
        for file in (m.wrapper, m.base / 'launcher_updater.py', m.app / 'resources/launch_memory.py'):
            with self.subTest(file=file.name):
                original = file.read_bytes() if file.is_file() else None
                file.write_bytes(b'')
                self.assertFalse(m.status('123')['installed'])
                if original is None: file.unlink()
                else: file.write_bytes(original)
        self.assertTrue(m.status('123')['installed'])

    def test_empty_packaged_updater_cannot_replace_installed_one(self):
        m = self.manager
        m.prepare_install('123')
        self.register()
        (self.root / 'launcher_updater.py').write_bytes(b'')
        with self.assertRaisesRegex(ValueError, '도우미'):
            m.prepare_install('123')
        self.assertEqual((m.base / 'launcher_updater.py').read_text(), 'fixture')
        self.assertEqual(m.record('123')['phase'], 'installed')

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

    @unittest.skipUnless(shutil.which('bash'), 'requires Bash')
    def test_oversized_log_is_rotated_only_before_the_first_launch(self):
        m = self.manager
        m.base = PurePosixPath("deck's files")
        m.app = m.base / 'launcher'
        base = self.home / m.base
        base.mkdir(parents=True)
        log = base / 'launcher.log'
        script = """
python3() { return 0; }
sniper() {
  echo run
  if [ ! -f "$base/second" ]; then
    truncate -s 33554433 "$base/launcher.log"
    touch "$base/second" "$base/launcher-update-restart.flag"
  fi
}
""" + m._wrapper('proton', 'sniper')
        def launch():
            subprocess.run(['bash', '-s'], cwd=self.home, input=script, text=True, check=True, timeout=10)
        launch()
        self.assertGreater(log.stat().st_size, 33554433)
        self.assertFalse((base / 'launcher.log.old').exists())
        launch()
        self.assertEqual(log.read_text(), 'run\n')
        self.assertGreater((base / 'launcher.log.old').stat().st_size, 33554433)
        launch()
        self.assertEqual(log.read_text(), 'run\nrun\n')

    def test_dependency_waits_for_steam_download_completion(self):
        manifest = self.manager.steam / 'steamapps/appmanifest_3658110.acf'
        manifest.write_text('"StateFlags" "1026"')
        self.assertFalse(self.manager.installation_dependencies('123')['dependencies'][0]['installed'])
        # Started updates (1030) may be replacing files. A waiting one (6) has not touched them.
        for flags, ready in (('1030', False), ('4', True), ('6', True)):
            manifest.write_text(f'"StateFlags" "{flags}"')
            self.assertEqual(self.manager.installation_dependencies('123')['dependencies'][0]['installed'], ready)

    @unittest.skipUnless(shutil.which('bash'), 'requires Bash')
    def test_steam_proton_selection(self):
        m = self.manager
        m.base = PurePosixPath("deck's files")
        m.app = m.base / 'launcher'
        m.wrapper = m.base / 'launch-poe2.sh'
        m.steam = PurePosixPath('Steam Library')
        resources = self.home / m.app / 'resources'
        resources.mkdir(parents=True)
        (resources / 'launch_memory.py').touch()
        (self.home / m.wrapper).write_text("python3() { :; }\n" +
            m._wrapper('Proton 10.0/proton', 'sniper'))
        setup = r"""
set -e
root="$PWD/Steam tools"
tool="$root/$1/proton"
runtime="$root/SteamLinuxRuntime_sniper/_v2-entry-point"
mkdir -p "$(dirname "$tool")" "$(dirname "$runtime")"
printf '#!/bin/bash\nexit 99\n' > "$tool"
printf '#!/bin/bash\nprintf "runtime\\n"\nprintf "%%s\\n" "$POE_PROTON_PATH" "$STEAM_COMPAT_DATA_PATH" "$POE_PROTON_PINNED" "$@"\n' > "$runtime"
chmod +x "$tool" "$runtime"
sniper() { printf 'sniper\n'; "$runtime" "$@"; }
export -f sniper
export runtime
case "$2" in
  native) set -- /bin/bash ;;
  missing) set -- "$root/absent/proton" run /bin/bash ;;
  foreign) set -- "$tool" run /other/app ;;
  forced) set -- "$runtime" --verb=waitforexitandrun -- "$tool" waitforexitandrun /bin/bash ;;
esac
printf '%s\n' "$tool"
""" + m.install_reply({})['options'].replace('/bin/bash ', 'bash ', 1).replace('%command%', '"$@"')
        log = self.home / m.base / 'launcher.log'
        for version, mode in [('GE-Proton10-22','forced'), ('DWProton-11.0-19','forced'),
                              ("CachyOS-11.0-20261203-slr","forced"), ("Deck's $HOME","forced"),
                              ('GE-Proton','native'), ('GE-Proton','missing'), ('GE-Proton','foreign')]:
            with self.subTest(version=version, mode=mode):
                log.unlink(missing_ok=True)
                result = subprocess.run(['bash','-s','--',version,mode], cwd=self.home, input=setup,
                                        text=True, capture_output=True, timeout=10)
                if mode in ('missing','foreign'):
                    self.assertEqual(result.returncode, 64, result.stderr)
                    self.assertNotIn('runtime', log.read_text())
                    continue
                self.assertEqual(result.returncode, 0, result.stderr)
                proton = result.stdout.strip() if mode == 'forced' else 'Proton 10.0/proton'
                self.assertEqual(log.read_text().splitlines(), (['sniper'] if mode == 'native' else []) +
                    ['runtime', proton, str(m.base / 'compatdata'), '1', '--verb=run', '--',
                     'python3', '-I', '-S', str(m.app / 'resources/launch_memory.py'), 'launcher',
                     proton, 'run', str(m.app / 'POE2 Unofficial Launcher.exe')])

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
