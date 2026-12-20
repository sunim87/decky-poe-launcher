"""Restore external FSR DLLs without overwriting tracked settings or hashes."""
from pathlib import Path
import hashlib
import json
import shutil
import sys
import tempfile
import zipfile

root = Path(__file__).resolve().parents[1]
assets = root / 'launcher-source/src/main/assets/fsr-lite'
expected = json.loads((root / 'bin/release.json').read_text(encoding='utf8'))['sha256']
hashes = json.loads((assets / 'hashes.json').read_text(encoding='utf8'))
with tempfile.TemporaryFile() as payload:
    digest = hashlib.sha256()
    with zipfile.ZipFile(sys.argv[1]) as outer, outer.open('decky-poe-launcher/bin/launcher.zip') as stream:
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
        for candidate, target in verified:
            target.parent.mkdir(parents=True, exist_ok=True)
            candidate.replace(target)
print('External launcher DLLs restored and payload checksum verified.')
