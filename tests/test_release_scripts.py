"""Publishing and data generation with fake input only. Nothing here reaches a server."""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.request

from scripts import price_check_data, publish, restore_assets

ROOT = Path(__file__).resolve().parents[1]
REPO = 'https://api.github.com/repos/sunim87/decky-poe-launcher'


class PublishTests(unittest.TestCase):
    def test_import_has_no_side_effects(self):
        # The module used to ask Git for the password as soon as it was imported.
        code = ('import subprocess, urllib.request\n'
                'def refuse(*a, **k): raise SystemExit("side effect")\n'
                'subprocess.run = subprocess.Popen = subprocess.check_output = urllib.request.urlopen = refuse\n'
                'import scripts.publish, scripts.price_check_data, scripts.restore_assets, scripts.package\n'
                'print("clean")')
        result = subprocess.run([sys.executable, '-B', '-c', code], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stdout.strip()), (0, 'clean'), result.stderr)

    def test_credential_only_goes_to_the_fixed_repository(self):
        opener = Mock()
        opener.open.return_value.__enter__ = lambda _: io.BytesIO(b'{"ok":true}')
        opener.open.return_value.__exit__ = Mock(return_value=False)
        request = publish.sender('Basic mock', opener)
        for path in ('/user', '/repos/' + publish.REPO, '/repos/' + publish.REPO + '/releases/tags/v1',
                     'https://uploads.github.com/repos/' + publish.REPO + '/releases/1/assets?name=a.zip'):
            self.assertEqual(request(path), {'ok': True})
            sent = opener.open.call_args.args[0]
            self.assertEqual(sent.unredirected_hdrs['Authorization'], 'Basic mock')
            # An ordinary header would be copied to a redirected request.
            self.assertNotIn('Authorization', sent.headers)
        count = opener.open.call_count
        for path in ('https://example.invalid/repos/' + publish.REPO, 'http://api.github.com/user', '/user/keys',
                     REPO + '-other/releases', '/repos/other/project', REPO + '/../other', REPO + '/%2e%2e/other',
                     'https://api.github.com.example.invalid/user', 'https://uploads.github.com/user'):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, 'Refusing'):
                request(path)
        self.assertEqual(opener.open.call_count, count)

    def test_redirects_are_not_followed(self):
        req = urllib.request.Request('https://api.github.com/user')
        self.assertIsNone(publish.NoRedirect().redirect_request(req, None, 302, 'Found', {}, 'https://example.invalid/'))

    def test_wrong_account_command_or_credential_stops_with_an_error(self):
        request = Mock(return_value={'login': 'someone'})
        with self.assertRaisesRegex(RuntimeError, 'Unexpected GitHub account'):
            publish.publish('notes', request, '1.0.0')
        request.assert_called_once_with('/user')
        with patch.object(publish, 'credential') as credential:
            for args in ([], ['unknown'], ['release', 'extra']):
                with self.assertRaises(SystemExit):
                    publish.main(args)
            credential.assert_not_called()
        with patch.object(publish.subprocess, 'run') as run:
            for code, output in ((1, 'username=a\npassword=private\n'), (0, 'username=a\n')):
                run.return_value = Mock(returncode=code, stdout=output)
                with self.assertRaises(RuntimeError) as error:
                    publish.credential()
                self.assertNotIn('private', str(error.exception))

    def test_release_uses_only_checked_assets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'repo'
            (root / 'bin').mkdir(parents=True)
            (root / 'RELEASE_NOTES.md').write_text('notes', encoding='utf8')
            files = [root.parent / 'Decky-POE-Launcher-v1.0.0.zip', root / 'bin/launcher.zip', root / 'bin/launcher-update.json']
            for file in files: file.write_bytes(file.name.encode())
            release = {'id': 7, 'draft': True, 'assets': [], 'html_url': 'mock',
                       'upload_url': 'https://uploads.github.com/repos/' + publish.REPO + '/releases/7/assets{?name,label}'}
            damaged = []

            def request(path, data=None, method=None, binary=False):
                publish.target(path)
                if path == '/user': return {'login': 'sunim87'}
                if binary:
                    return {'id': 1, 'size': len(data), 'digest': 'sha256:' + ('0' * 64 if damaged else hashlib.sha256(data).hexdigest())}
                return release
            sent = Mock(side_effect=request)
            with patch.object(publish, 'root', root), patch.object(publish.subprocess, 'check_output', return_value='abc\n'), \
                    patch('builtins.print'):
                publish.publish('release', sent, '1.0.0')
                self.assertEqual([c.args[1] for c in sent.call_args_list if c.kwargs.get('binary')],
                                 [file.read_bytes() for file in files])
                self.assertEqual(sent.call_args.args[1], {'draft': False})
                damaged.append(True)
                sent.reset_mock()
                with self.assertRaisesRegex(RuntimeError, 'does not match'):
                    publish.publish('release', sent, '1.0.0')
                self.assertNotIn({'draft': False}, [c.args[1] for c in sent.call_args_list if len(c.args) > 1])


class PriceDataTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.folder = self.root / 'price_check'
        self.folder.mkdir()
        for name in price_check_data.MINIMUM:
            shutil.copyfile(ROOT / 'price_check' / name, self.folder / name)
        for target in (patch.object(price_check_data, 'ROOT', self.root), patch('builtins.print')):
            target.start()
            self.addCleanup(target.stop)
        self.before = self.contents()

    def contents(self):
        return {file.relative_to(self.root).as_posix(): file.read_bytes() for file in self.root.rglob('*') if file.is_file()}

    def test_empty_or_cut_off_input_keeps_the_previous_set(self):
        empty = self.root / 'empty'
        empty.touch()
        self.before['empty'] = b''
        with self.assertRaisesRegex(ValueError, 'at least'):
            price_check_data.build(empty, empty)
        self.assertEqual(self.contents(), self.before)
        empty.write_text('{"result":[]}')
        self.before['empty'] = empty.read_bytes()
        with self.assertRaisesRegex(ValueError, 'at least'):
            price_check_data.official(empty)
        self.assertEqual(self.contents(), self.before)

    def test_failed_replacement_restores_every_file(self):
        files = {name: json.loads((self.folder / name).read_bytes()) for name in price_check_data.MINIMUM}
        files['ko.json']['ITEM']['새 아이템'] = 'New Item'
        replace = Path.replace
        for failing in files:
            def fail(file, target, failing=failing):
                if file.parent != self.folder and target == self.folder / failing and not file.name.startswith('old-'):
                    raise PermissionError('locked')
                return replace(file, target)
            with self.subTest(failing=failing), patch.object(Path, 'replace', fail), self.assertRaises(PermissionError):
                price_check_data._write(files)
            self.assertEqual(self.contents(), self.before)
        price_check_data._write(files)
        self.assertIn('새 아이템', json.loads((self.folder / 'ko.json').read_bytes())['ITEM'])
        self.assertEqual({p.name for p in self.root.iterdir()}, {'price_check'})

    def test_shipped_catalogs_have_the_expected_structure(self):
        for name in price_check_data.MINIMUM:
            price_check_data.check(name, json.loads((ROOT / 'price_check' / name).read_bytes()))
        with self.assertRaisesRegex(ValueError, 'unexpected row'):
            price_check_data.check('listing_stats.json', {str(n): ['a', 'b'] for n in range(5000)})
        for ids in ('1234', [], ['1', '1'], [1]):
            with self.subTest(ids=ids), self.assertRaisesRegex(ValueError, 'unexpected row'):
                price_check_data.check('stat_variants.json', {str(n): ids for n in range(500)})


class AssetTests(unittest.TestCase):
    def test_failed_dll_replacement_restores_the_first_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            pairs = []
            for index, name in enumerate(('a.dll', 'sub/b.dll', 'new.dll')):
                (folder / str(index)).write_bytes(b'new')
                target = folder / 'assets' / name
                target.parent.mkdir(parents=True, exist_ok=True)
                if name != 'new.dll': target.write_bytes(b'old ' + name.encode())
                pairs.append((folder / str(index), target))
            replace = Path.replace
            for failing in (pairs[1][0], pairs[2][0]):
                def fail(file, target, failing=failing):
                    if file == failing: raise PermissionError('in use')
                    return replace(file, target)
                with patch.object(Path, 'replace', fail), self.assertRaises(PermissionError):
                    restore_assets.swap(pairs, folder)
                self.assertEqual([t.read_bytes() if t.exists() else None for _, t in pairs], [b'old a.dll', b'old sub/b.dll', None])
                for index in range(3): (folder / str(index)).write_bytes(b'new')
            restore_assets.swap(pairs, folder)
            self.assertEqual({t.read_bytes() for _, t in pairs}, {b'new'})

    @unittest.skipUnless(shutil.which('node'), 'requires Node')
    def test_failed_artwork_keeps_the_previous_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'scripts').mkdir()
            shutil.copyfile(ROOT / 'scripts/artwork.cjs', root / 'scripts/artwork.cjs')
            (root / 'sharp.cjs').write_text("""
const fs = require('node:fs');
module.exports = () => {
  const image = {
    resize: () => image, png: () => image, composite: () => image,
    metadata: async () => ({ width: 1, height: 1 }), toBuffer: async () => Buffer.from('x'),
    toFile: async file => {
      if (file.includes(process.env.FAIL_AT || '?')) throw Error('mock failure');
      fs.writeFileSync(file, 'new');
    },
  };
  return image;
};""")
            assets = root / 'assets'
            assets.mkdir()
            names = ['capsule.png', 'hero.png', 'icon.png', 'logo.png', 'wide.png', 'compression.json']
            for name in [*names, 'keep.txt']: (assets / name).write_text('old')

            def run(fail=''):
                return subprocess.run(['node', 'scripts/artwork.cjs'], cwd=root, capture_output=True,
                                      env={**os.environ, 'SHARP_MODULE': str(root / 'sharp.cjs'), 'FAIL_AT': fail}).returncode
            self.assertEqual(run('icon.png'), 1)
            self.assertEqual({file.read_text() for file in assets.iterdir()}, {'old'})
            self.assertEqual(run(), 0)
            self.assertEqual({name for name in names if (assets / name).read_text() == 'old'}, set())
            self.assertEqual((assets / 'keep.txt').read_text(), 'old')
            self.assertEqual({p.name for p in root.iterdir()}, {'scripts', 'sharp.cjs', 'assets'})
