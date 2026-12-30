"""Build the runtime and Decky installer only after checking both sets of inputs."""
from pathlib import Path
import hashlib
import json
import shutil
import sys
import tempfile
import zipfile

if __package__:
    from .launcher_layout import LAUNCHER, page_aligned_launcher
else:
    from launcher_layout import LAUNCHER, page_aligned_launcher

ROOT = Path(__file__).resolve().parents[1]
FEATURES = ['Kakao Security Center and device-specific starter confirmation',
            'Fresh Kakao login flow and one-time account sync retry',
            'Kakao POE1 startup after login and game path conflict checks',
            'Separate POE1 and POE2 game removal with confirmation and recovery checks',
            'Electron exit and automatic return during gameplay',
            'Steam-selected Proton for launcher and game',
            'Use Decky frame generation profiles',
            'LSFG-VK / MAKO mutually exclusive', 'FSR 4.1.2 INT8 Lite + OptiScaler 0.9.5',
                        'FSR Lite selects DirectX 12 before game launch', 'Patch isolation and storage checks',
                        'Consent-based diagnostic reports', 'Reduced in-game CPU polling',
                        'Game-specific installer selection', 'Kakao MAKO DirectX 12 for POE1 and POE2',
                        'Reduced in-game launcher memory usage',
                        'Refresh OptiScaler defaults on FSR activation and launcher updates',
                        'Masked launch preparation errors and disconnect reasons',
                        'Expanded file cache compatibility checks for Proton 10.0-4b',
                        'Kakao popup handling and launch retry protection',
                        'Masked login handoff timings and connection diagnostics',
                        'Reduced background work during gameplay',
                        'Installation, recovery and runtime update safeguards']
PLUGIN_FILES = ('main.py', 'manager.py', 'launcher_updater.py', 'package.json', 'plugin.json', 'README.md', 'LICENSE')
BIN_FILES = ('launcher.zip', 'release.json', 'launcher-update.json')
FSR = 'resources/assets/fsr-lite/'


def sha256(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(chunk)
    return digest.hexdigest()


def check_runtime(root, payload):
    with zipfile.ZipFile(payload) as runtime:
        if runtime.testzip() is not None:
            raise ValueError('Runtime archive integrity check failed')
        for name in (LAUNCHER, 'resources/app.asar', FSR + 'hashes.json'):
            if name not in runtime.namelist() or not runtime.getinfo(name).file_size:
                raise ValueError('Missing runtime file: ' + name)
        for helper in ('gamepad_bridge.py', 'launch_memory.py', 'launcher_updater.py'):
            name = 'resources/' + helper
            if name not in runtime.namelist() or runtime.read(name).decode().replace('\r\n', '\n') != (root / helper).read_text(encoding='utf8'):
                raise ValueError('Missing or outdated runtime helper: ' + helper)
        hashes = json.loads(runtime.read(FSR + 'hashes.json'))
        for name in ('OptiScaler.dll', 'OptiScaler.ini', 'amd_fidelityfx_upscaler_dx12.dll'):
            if name not in hashes:
                raise ValueError('Missing FSR asset: ' + name)
        for name, expected in hashes.items():
            with runtime.open(FSR + name) as asset:
                if sha256(asset) != expected:
                    raise ValueError('FSR asset checksum mismatch: ' + name)


def replace_outputs(root, stage, output):
    # On Windows even the last rename can fail if the installer ZIP is open.
    # Keep the previous set outside the temporary staging area until committed.
    (root / 'bin').mkdir(exist_ok=True)
    backup = Path(tempfile.mkdtemp(prefix='.package-previous-', dir=root))
    changes = []
    try:
        for target in [*(root / 'bin' / name for name in BIN_FILES), output]:
            source = stage / target.name
            if not source.exists(): continue  # --reuse-payload
            previous = None
            if target.exists():
                if not target.is_file(): raise ValueError('Not a file: ' + str(target))
                previous = target.replace(backup / target.name)
            changes.append((target, previous))
            source.replace(target)
    except BaseException:
        for target, previous in reversed(changes):
            if previous is None: target.unlink(missing_ok=True)
            else: previous.replace(target)
        backup.rmdir()
        raise
    shutil.rmtree(backup)


def package(root, launcher, reuse):
    config = json.loads((root / 'release-config.json').read_text(encoding='utf8'))
    version = json.loads((root / 'package.json').read_text(encoding='utf8'))['version']
    output = root.parent / f'Decky-POE-Launcher-v{version}.zip'
    images = ('assets/' + name + '.png' for name in ('capsule', 'hero', 'logo', 'wide', 'icon'))
    for name in (*PLUGIN_FILES, 'dist/index.js', *images):
        if not (root / name).is_file() or not (root / name).stat().st_size:
            raise ValueError('Missing Decky file: ' + name)

    # Never truncate a working installer or runtime when packaging a failed build.
    with tempfile.TemporaryDirectory(prefix='.package-', dir=root) as temporary:
        stage = Path(temporary)
        payload = (root / 'bin' if reuse else stage) / 'launcher.zip'
        if not reuse:
            if not (launcher / LAUNCHER).is_file():
                raise ValueError('Missing launcher executable')
            with zipfile.ZipFile(payload, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
                for file in sorted(launcher.rglob('*')):
                    if not file.is_file(): continue
                    name = file.relative_to(launcher).as_posix()
                    if name == LAUNCHER:
                        archive.writestr(name, page_aligned_launcher(file.read_bytes()))
                    else:
                        archive.write(file, name)
        check_runtime(root, payload)
        with payload.open('rb') as stream:
            digest = sha256(stream)
        size = payload.stat().st_size
        metadata = {'version': config['launcherVersion'], 'build': config['build'], 'sha256': digest}
        release = {**metadata, 'features': FEATURES}
        feed = {'schema': 1, **metadata, 'size': size,
                'url': f'https://github.com/sunim87/decky-poe-launcher/releases/download/v{version}/POE-Launcher-runtime-v{version}.zip'}
        for name, data in [('release.json', release), ('launcher-update.json', feed)]:
            (stage / name).write_text(json.dumps(data, indent=2), encoding='utf8')

        candidate = stage / output.name
        with zipfile.ZipFile(candidate, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for relative in PLUGIN_FILES:
                archive.write(root / relative, 'decky-poe-launcher/' + relative)
            for directory in ('dist', 'assets', 'licenses'):
                for file in sorted((root / directory).rglob('*')):
                    if file.is_file():
                        archive.write(file, 'decky-poe-launcher/' + file.relative_to(root).as_posix())
            archive.write(payload, 'decky-poe-launcher/bin/launcher.zip', compress_type=zipfile.ZIP_STORED)
            for name in BIN_FILES[1:]:
                archive.write(stage / name, 'decky-poe-launcher/bin/' + name)
        with zipfile.ZipFile(candidate) as archive:
            if archive.testzip() is not None:
                raise ValueError('Decky archive integrity check failed')
        replace_outputs(root, stage, output)
        print(json.dumps({'file': str(output), 'bytes': output.stat().st_size, 'launcherBytes': size}))


if __name__ == '__main__':
    package(ROOT, Path(sys.argv[1]).resolve(), '--reuse-payload' in sys.argv)
