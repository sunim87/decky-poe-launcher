"""Build the runtime and Decky installer only after checking both sets of inputs."""
from pathlib import Path
import hashlib
import json
import re
import shutil
import struct
import sys
import tempfile
import zipfile

if __package__:
    from .launcher_layout import LAUNCHER, page_aligned_launcher
else:
    from launcher_layout import LAUNCHER, page_aligned_launcher

ROOT = Path(__file__).resolve().parents[1]
FEATURES = ['Game storage requirements and setup result checks',
            'Kakao Security Center and device-specific starter confirmation',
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
PRICE_CHECK_FILES = (
    'launch_memory.py', 'price_check/__init__.py', 'price_check/buttons.py', 'price_check/capture.py',
    'price_check/economy.py', 'price_check/items.py', 'price_check/trade.py', 'price_check/limits.py', 'price_check/ko.json',
    'price_check/listing_stats.json', 'price_check/stat_variants.json', 'price_check/stat_flags.json', 'price_check/trade_materials.json', 'price_check/unique_bases.json',
    'licenses/PoE2-Price-Checker-LICENSE', 'licenses/Exiled-Exchange-2-LICENSE',
)
BIN_FILES = ('launcher.zip', 'release.json', 'launcher-update.json')
FSR = 'resources/assets/fsr-lite/'
# What electron-builder produces for this project. A new Electron version or dependency
# can add files. Review them and extend this list, so that nothing else is published.
RUNTIME_FILES = re.compile('|'.join((
    re.escape(LAUNCHER), r'LICENSE\.electron\.txt', r'LICENSES\.chromium\.html',
    r'(?:chrome_[12]00_percent|resources|locales/[A-Za-z0-9_-]+)\.pak', r'icudtl\.dat',
    r'(?:snapshot_blob|v8_context_snapshot)\.bin', r'vk_swiftshader_icd\.json',
    r'(?:d3dcompiler_47|dxcompiler|dxil|ffmpeg|libEGL|libGLESv2|vk_swiftshader|vulkan-1)\.dll',
    r'resources/app\.asar', r'resources/(?:gamepad_bridge|launch_memory|launcher_updater)\.py',
    r'resources/app\.asar\.unpacked/dist-electron/workers/\w+\.js',
    r'resources/app\.asar\.unpacked/node_modules/jszip/(?:[\w.-]+/)*'
    r'(?:[\w.-]+\.(?:js|json|md|markdown|svg|yml)|\.editorconfig|\.jekyll-metadata)',
    r'resources/assets/fsr-lite/(?:[\w.-]+/)*[\w.! -]+\.(?:dll|ini|json|txt|md|sh|bat)',
)))


def sha256(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(chunk)
    return digest.hexdigest()


def check_names(names):
    for name in names:
        if not RUNTIME_FILES.fullmatch(name) or '..' in name.split('/'):
            raise ValueError('Unexpected runtime file: ' + name)


def built_version(asar):
    """Read the version that electron-builder put in the archive's own package.json."""
    try:
        _, header, _, length = struct.unpack_from('<4I', asar)
        entry = json.loads(asar[16:16 + length])['files']['package.json']
        start = 8 + header + int(entry['offset'])
        return json.loads(asar[start:start + entry['size']])['version']
    except (struct.error, ValueError, KeyError, TypeError):
        raise ValueError('Cannot read the launcher version in resources/app.asar') from None


def check_runtime(root, payload, version):
    with zipfile.ZipFile(payload) as runtime:
        if runtime.testzip() is not None:
            raise ValueError('Runtime archive integrity check failed')
        check_names(info.filename for info in runtime.infolist() if not info.is_dir())
        for name in (LAUNCHER, 'resources/app.asar', FSR + 'hashes.json'):
            if name not in runtime.namelist() or not runtime.getinfo(name).file_size:
                raise ValueError('Missing runtime file: ' + name)
        with runtime.open(LAUNCHER) as executable:
            if executable.read(2) != b'MZ':
                raise ValueError('Not a Windows executable: ' + LAUNCHER)
        built = built_version(runtime.read('resources/app.asar'))
        if version is not None and built != version:
            raise ValueError(f'Launcher build {built} does not match release-config.json {version}. Build it again.')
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
    beta = '-beta.' in version
    if beta and not reuse:
        raise ValueError('Price check beta requires --reuse-payload with the official v0.1.15 runtime')
    source = root / 'launcher-source/package.json'
    if not reuse and source.is_file():
        written = json.loads(source.read_text(encoding='utf8')).get('version')
        if written != config['launcherVersion']:
            raise ValueError(f'launcher-source {written} does not match release-config.json {config["launcherVersion"]}')
    output = root.parent / f'Decky-POE-Launcher-v{version}.zip'
    images = ('assets/' + name + '.png' for name in ('capsule', 'hero', 'logo', 'wide', 'icon'))
    required = (*PLUGIN_FILES, 'dist/index.js', *images, *PRICE_CHECK_FILES)
    for name in required:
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
                    name = file.relative_to(launcher).as_posix()
                    if file.is_symlink(): raise ValueError('Unexpected link in the runtime: ' + name)
                    if not file.is_file(): continue
                    check_names([name])
                    if name == LAUNCHER:
                        archive.writestr(name, page_aligned_launcher(file.read_bytes()))
                    else:
                        archive.write(file, name)
        # For a reused runtime, the recorded version, build and hash are compared below.
        check_runtime(root, payload, None if reuse else config['launcherVersion'])
        with payload.open('rb') as stream:
            digest = sha256(stream)
        size = payload.stat().st_size
        metadata = {'version': config['launcherVersion'], 'build': config['build'], 'sha256': digest}
        tag = 'v0.1.15' if beta else 'v' + version
        feed = {'schema': 1, **metadata, 'size': size,
                'url': f'https://github.com/sunim87/decky-poe-launcher/releases/download/{tag}/POE-Launcher-runtime-{tag}.zip'}
        metadata_dir = stage
        if beta:
            # A plugin-only beta must never regenerate or publish its own runtime feed.
            # Keep the verified snapshots outside replace_outputs' set of bin files.
            metadata_dir = stage / 'official'
            metadata_dir.mkdir()
            for name in BIN_FILES[1:]:
                shutil.copyfile(root / 'bin' / name, metadata_dir / name)
            release = json.loads((metadata_dir / 'release.json').read_bytes())
            if (json.loads((metadata_dir / 'launcher-update.json').read_bytes()) != feed or not isinstance(release, dict)
                    or any(release.get(key) != value for key, value in metadata.items())):
                raise ValueError('Beta runtime does not match the official v0.1.15 metadata')
        else:
            if reuse:
                # A new build number on an old runtime would hide the real update later.
                # The feed can still move to this plugin's tag.
                file = root / 'bin/release.json'
                release = json.loads(file.read_bytes()) if file.is_file() else None
                if not isinstance(release, dict) or any(release.get(key) != value for key, value in metadata.items()):
                    raise ValueError('Reused runtime does not match release-config.json and bin/release.json')
            release = {**metadata, 'features': FEATURES}
            for name, data in [('release.json', release), ('launcher-update.json', feed)]:
                (stage / name).write_text(json.dumps(data, indent=2), encoding='utf8')

        # Ship the same plugin files in stable and beta builds, excluding local caches.
        files = [*required, *(name for name in ('licenses/LICENSE', 'assets/compression.json')
                              if (root / name).is_file())]
        candidate = stage / output.name
        with zipfile.ZipFile(candidate, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for relative in files:
                archive.write(root / relative, 'decky-poe-launcher/' + relative)
            archive.write(payload, 'decky-poe-launcher/bin/launcher.zip', compress_type=zipfile.ZIP_STORED)
            for name in BIN_FILES[1:]:
                archive.write(metadata_dir / name, 'decky-poe-launcher/bin/' + name)
        with zipfile.ZipFile(candidate) as archive:
            if archive.testzip() is not None:
                raise ValueError('Decky archive integrity check failed')
            with archive.open('decky-poe-launcher/bin/launcher.zip') as bundled:
                if sha256(bundled) != digest:
                    raise ValueError('Launcher runtime changed during packaging')
        replace_outputs(root, stage, output)
        print(json.dumps({'file': str(output), 'bytes': output.stat().st_size, 'launcherBytes': size}))


if __name__ == '__main__':
    if len(sys.argv) < 2:
        raise SystemExit('Usage: python scripts/package.py --reuse-payload | <launcher directory>')
    package(ROOT, Path(sys.argv[1]).resolve(), '--reuse-payload' in sys.argv)
