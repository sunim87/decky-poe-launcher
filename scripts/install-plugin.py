"""Optional manual Decky install on SteamOS. Accept the installer ZIP, not the runtime."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
import zipfile


MAX_EXTRACTED = 2 * 1024**3
KEEP_BACKUPS = 3


def backups(home):
    """This plugin's own backups, newest first. Never follow or count anything else."""
    folder = home / 'decky-backups'
    if folder.is_symlink() or not folder.is_dir():
        return []
    found = [(int(item.name.rpartition('-')[2]), item) for item in folder.iterdir()
             if re.fullmatch(r'poe-launcher-[0-9]{1,20}', item.name) and not item.is_symlink() and item.is_dir()]
    return [item for _, item in sorted(found, reverse=True)]


def prune_backups(home):
    saved = backups(home)
    # The newest backup may itself be damaged. Keep the newest complete one in any case.
    complete = next((item for item in saved if (item / 'plugin.json').is_file() and (item / 'main.py').is_file()), None)
    for item in saved[KEEP_BACKUPS:]:
        if item != complete:
            shutil.rmtree(item, ignore_errors=True)


def required_files(source):
    """Check every file that this version's own code loads, including on demand.

    Older installers have fewer price check files, so a fixed list cannot cover them.
    This script also runs without the repository. test_package.py compares the result
    with the list in package.py.
    """
    names = ['dist/index.js', 'main.py', 'manager.py', 'launcher_updater.py']
    for name in names:  # Grows while modules name further files.
        file = source / name
        if not file.is_file() or not file.stat().st_size:
            raise ValueError('Incomplete plugin: ' + name)
        if name != 'main.py' and not (name.startswith('price_check/') and name.endswith('.py')):
            continue
        text = file.read_text(encoding='utf8')
        found = []
        for module in re.findall(r'^\s*from (price_check(?:\.\w+)?|\.\w+|launch_memory) import ', text, re.M):
            module = module.rpartition('.')[2]
            if module == 'launch_memory': found.append('launch_memory.py')
            elif module == 'price_check': found.append('price_check/__init__.py')
            else: found.append('price_check/' + module + '.py')
        found += ['price_check/' + data for data in
                  re.findall(r'(?:\bcatalog\((?:filename=)?|\bwith_name\()"(\w+\.json)"', text)]
        names += [item for item in dict.fromkeys(found) if item not in names]
    return names


def install(home, archive, uid, gid):
    plugins = home / 'homebrew/plugins'
    target = plugins / 'decky-poe-launcher'
    if plugins.resolve() != plugins or target.is_symlink():
        raise ValueError('Unexpected Decky plugin path')
    with tempfile.TemporaryDirectory(prefix='.poe-install-', dir=plugins) as temp:
        stage = Path(temp)
        source = stage / target.name
        with zipfile.ZipFile(archive) as package:
            size = sum(entry.file_size for entry in package.infolist())
            if size > MAX_EXTRACTED:
                raise ValueError('The installer is larger than expected after extraction')
            if shutil.disk_usage(plugins).free < size:
                raise ValueError('Not enough free space to extract the installer')
            for entry in package.infolist():
                path = (stage / entry.filename).resolve()
                if not path.is_relative_to(source) or '\\' in entry.filename:
                    raise ValueError('Use the Decky-POE-Launcher installer ZIP')
            package.extractall(stage)
        plugin = json.loads((source / 'plugin.json').read_text(encoding='utf8'))
        version = json.loads((source / 'package.json').read_text(encoding='utf8'))['version']
        if plugin.get('name') != 'Decky POE Launcher':
            raise ValueError('Unexpected Decky plugin')
        required_files(source)
        release = json.loads((source / 'bin/release.json').read_text(encoding='utf8'))
        digest = hashlib.sha256()
        with (source / 'bin/launcher.zip').open('rb') as runtime:
            for block in iter(lambda: runtime.read(1024 * 1024), b''):
                digest.update(block)
        if digest.hexdigest() != release['sha256']:
            raise ValueError('Launcher checksum mismatch')
        for path in [source, *source.rglob('*')]:
            os.chown(path, uid, gid)
            path.chmod(0o755 if path.is_dir() else 0o644)
        # Complete validation and permission changes before replacing the live plugin.
        backup = None
        if target.exists():
            backup = home / 'decky-backups' / ('poe-launcher-' + str(time.time_ns()))
            backup.parent.mkdir(parents=True, exist_ok=True)
            target.rename(backup)
        try:
            source.rename(target)
        except OSError:
            if backup is not None:
                backup.rename(target)
            raise
    prune_backups(home)
    return version


if __name__ == '__main__':
    import pwd
    user = pwd.getpwnam('deck')
    home = Path(user.pw_dir).resolve()
    if len(sys.argv) == 2:
        archive = Path(sys.argv[1])
    else:
        config = Path(__file__).resolve().parents[1] / 'package.json'
        if len(sys.argv) != 1 or not config.is_file():
            raise SystemExit('Usage: python3 install-plugin.py /path/to/Decky-POE-Launcher-vX.Y.Z.zip')
        version = json.loads(config.read_text(encoding='utf8'))['version']
        archive = home / f'Decky-POE-Launcher-v{version}.zip'
    try:
        print('Installed Decky POE Launcher', install(home, archive, user.pw_uid, user.pw_gid))
    finally:
        # A power loss between the two renames leaves no plugin, only its backup.
        target = home / 'homebrew/plugins/decky-poe-launcher'
        saved = backups(home)
        if saved and not target.exists():
            print(f'The plugin is missing. Restore the previous version with: mv {saved[0]} {target}', file=sys.stderr)
