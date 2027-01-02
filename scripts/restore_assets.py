"""Restore external FSR DLLs without overwriting tracked settings or hashes."""
from pathlib import Path
import hashlib
import json
import shutil
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def swap(verified, folder):
    """Replace every file or none. A DLL can be locked by a running launcher."""
    changes = []
    try:
        for candidate, target in verified:
            target.parent.mkdir(parents=True, exist_ok=True)
            previous = None
            if target.exists():
                previous = target.replace(folder / ('old-' + candidate.name))
            changes.append((target, previous))
            candidate.replace(target)
    except BaseException:
        for target, previous in reversed(changes):
            if previous is None: target.unlink(missing_ok=True)
            else: previous.replace(target)
        raise


def restore(root, installer):
    assets = root / 'launcher-source/src/main/assets/fsr-lite'
    expected = json.loads((root / 'bin/release.json').read_text(encoding='utf8'))['sha256']
    hashes = json.loads((assets / 'hashes.json').read_text(encoding='utf8'))
    with tempfile.TemporaryFile() as payload:
        digest = hashlib.sha256()
        with zipfile.ZipFile(installer) as outer, outer.open('decky-poe-launcher/bin/launcher.zip') as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(block)
                payload.write(block)
        if digest.hexdigest() != expected:
            raise ValueError('Installer payload checksum mismatch')
        with zipfile.ZipFile(payload) as inner, tempfile.TemporaryDirectory(dir=assets) as temp:
            verified = []
            for name, checksum in hashes.items():
                if not name.lower().endswith('.dll'): continue
                target = (assets / name).resolve()
                if not target.is_relative_to(assets.resolve()):
                    raise ValueError('Invalid FSR asset path')
                candidate = Path(temp) / str(len(verified))
                with inner.open('resources/assets/fsr-lite/' + name) as src, candidate.open('wb') as dst:
                    shutil.copyfileobj(src, dst)
                if hashlib.sha256(candidate.read_bytes()).hexdigest() != checksum:
                    raise ValueError('Invalid FSR DLL: ' + name)
                verified.append((candidate, target))
            swap(verified, Path(temp))
    print('External launcher DLLs restored and payload checksum verified.')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('Usage: python scripts/restore_assets.py <Decky-POE-Launcher ZIP>')
    restore(ROOT, sys.argv[1])
