"""Launcher-only updater. Never writes compatdata, Steam shortcuts, or Decky plugins."""
from pathlib import Path
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
import re
import shlex
import shutil
import tempfile
import time
import urllib.request
import zipfile

FEED = 'https://github.com/sunim87/decky-poe-launcher/releases/latest/download/launcher-update.json'
DOWNLOAD_PREFIX = 'https://github.com/sunim87/decky-poe-launcher/releases/download/'
MAX_ARCHIVE = 1536 * 1024 * 1024
# A connection this slow would hold the update lock for more than a day.
STALL_SECONDS = 120
STALL_BYTES = 256 * 1024
GAMEPAD_WRAPPER = """if [ -f "$base/launcher/resources/gamepad_bridge.py" ] && pad_dir=$(mktemp -d "$base/.gamepad-XXXXXX"); then
  export POE_GAMEPAD_STATE="$pad_dir/state.json"
  python3 "$base/launcher/resources/gamepad_bridge.py" "$POE_GAMEPAD_STATE" &
  pad_pid=$!
  trap 'kill "$pad_pid" 2>/dev/null || true; wait "$pad_pid" 2>/dev/null || true; rm -f -- "$POE_GAMEPAD_STATE" "$POE_GAMEPAD_STATE.paused" "$pad_dir/state.tmp"; rmdir -- "$pad_dir"' EXIT
fi
"""
# This updater also runs standalone in the portable app, without manager.py.
MEMORY_WRAPPER = """  poe_run=()
  if [ -f "$base/launcher/resources/launch_memory.py" ]; then
    poe_run=(python3 -I -S "$base/launcher/resources/launch_memory.py" launcher)
  fi
"""


@contextmanager
def replacement(file):
    """Write a new private file beside the target, then swap it in only on success."""
    fd, name = tempfile.mkstemp(prefix='.' + file.name + '-', suffix='.tmp', dir=file.parent)
    os.close(fd)
    temporary = Path(name)
    try:
        yield temporary
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)


def atomic_json(file, value, **options):
    with replacement(file) as temporary:
        temporary.write_text(json.dumps(value, **options), encoding='utf8')
        # mkstemp is owner-only. Keep these files readable as before.
        temporary.chmod(0o644)


def validate_manifest(data):
    if not isinstance(data, dict) or type(data.get('schema')) is not int or data['schema'] != 1:
        raise ValueError('Unsupported launcher update manifest')
    # Electron compares JavaScript-safe build numbers and waits for a
    # non-empty version in its matching download completion record.
    if type(data.get('build')) is not int or not 1 <= data['build'] < 2**53:
        raise ValueError('Invalid launcher build')
    if not isinstance(data.get('version'), str) or not data['version'].strip() or len(data['version']) > 80:
        raise ValueError('Invalid launcher version')
    if not isinstance(data.get('sha256'), str) or not re.fullmatch(r'[a-f0-9]{64}', data['sha256']):
        raise ValueError('Invalid launcher SHA256')
    if type(data.get('size')) is not int or not 0 < data['size'] <= MAX_ARCHIVE:
        raise ValueError('Invalid launcher archive size')
    if not isinstance(data.get('url'), str) or not data['url'].startswith(DOWNLOAD_PREFIX) or \
            not re.fullmatch(r'\w[\w.+-]*/\w[\w.+-]*\.zip', data['url'][len(DOWNLOAD_PREFIX):], re.ASCII):
        raise ValueError('Update must come from the launcher repository')
    return data


def digest(file):
    # Steam Linux Runtime sniper ships Python 3.9; file_digest requires 3.11.
    value = hashlib.sha256()
    with file.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''): value.update(block)
    return value.hexdigest()


def installed_build(app):
    """Return {} for no runtime and None for an unidentifiable installation."""
    try:
        marker = json.loads((app / '.launcher-build.json').read_text(encoding='utf8'))
    except FileNotFoundError:
        return None if (app / 'resources/app.asar').is_file() else {}
    except ValueError:
        return None
    if (not isinstance(marker, dict) or type(marker.get('build')) is not int
            or not 0 <= marker['build'] < 2**53):
        return None
    if not isinstance(marker.get('version'), str) or not marker['version'].strip():
        marker['version'] = '빌드 ' + str(marker['build'])
    return marker


def required_runtime_files(app, included):
    required = ['POE2 Unofficial Launcher.exe', 'resources/app.asar']
    # Older installations predate some helpers. Do not let a partial package
    # silently disable existing controller or memory support.
    for name in ['resources/launch_memory.py', 'resources/gamepad_bridge.py', 'resources/launcher_updater.py']:
        if (app / name).is_file() or included(name):
            required.append(name)
    return required


def missing_runtime_file(app, stage):
    for name in required_runtime_files(app, lambda name: (stage / name).exists()):
        if not (stage / name).is_file() or not (stage / name).stat().st_size:
            return name
    return ''


def check_runtime_archive(archive, app):
    """Check ZIP metadata without inflating it or modifying a previous download."""
    entries = {}
    size = 0
    for info in archive.infolist():
        name = info.filename.removesuffix('/')
        if ('\\' in name or ':' in name or any(part in ('', '.', '..') for part in name.split('/'))
                or (info.external_attr >> 16) & 0o170000 == 0o120000 or name in entries):
            raise ValueError('Unsafe launcher archive path')
        size += info.file_size
        if size > 3 * 1024**3:
            raise ValueError('Extracted update is too large')
        entries[name] = 0 if info.is_dir() else info.file_size
    for name in required_runtime_files(app, entries.__contains__):
        if not entries.get(name):
            raise ValueError('Incomplete launcher update: ' + name)
    return size


def check_extraction_space(directory, size):
    if shutil.disk_usage(directory).free < size:
        raise ValueError('런처 업데이트 압축을 풀 공간이 부족합니다. 저장 공간을 확보한 뒤 다시 시도해 주세요.')


def ensure_no_game_data(directory):
    """Only inspect a launcher tree about to be replaced or removed."""
    if not directory.exists(): return
    if directory.is_symlink() or directory.resolve() != directory.absolute():
        raise ValueError('런처 폴더 경로를 확인할 수 없습니다.')
    def failed(error):
        raise error
    for _, _, files in os.walk(directory, onerror=failed, followlinks=False):
        if any(name.lower() == 'content.ggpk' for name in files):
            raise ValueError(f'{directory.name} 폴더 안에 게임 데이터(Content.ggpk)가 있습니다. 게임을 런처 폴더 밖으로 옮긴 뒤 다시 시도하세요.')


def record_extraction(stage):
    journal = stage.parent / '.launcher-extraction.json'
    info = stage.stat()
    atomic_json(journal, {'stage': stage.name, 'device': info.st_dev, 'inode': info.st_ino})
    return journal


def extract_runtime(archive, stage, target):
    """Decky starts storing rollback data in its stage after extraction."""
    journal = record_extraction(stage)
    try:
        archive.extractall(target)
    finally:
        # On a normal exception the caller cleans its stage. Only a hard stop
        # leaves a journal. End tracking before staging can contain rollback data.
        journal.unlink(missing_ok=True)


def recover_extraction(base):
    journal = base / '.launcher-extraction.json'
    if not journal.is_file() or journal.is_symlink(): return
    try:
        record = json.loads(journal.read_text(encoding='utf8'))
    except ValueError:
        return
    name = record.get('stage') if isinstance(record, dict) else None
    if not isinstance(name, str) or not re.fullmatch(r'\.launcher-(?:update-)?stage-[a-z0-9_]{8}', name):
        return
    stage = base / name
    if not stage.exists():
        journal.unlink(missing_ok=True)
        return
    if stage.is_symlink() or not stage.is_dir() or stage.resolve() != stage.absolute(): return
    info = stage.stat()
    if not info.st_ino or (info.st_dev, info.st_ino) != (record.get('device'), record.get('inode')):
        return
    if name.startswith('.launcher-stage-') and any(p.name != 'launcher' for p in stage.iterdir()):
        return
    ensure_no_game_data(stage)
    shutil.rmtree(stage)
    journal.unlink(missing_ok=True)


def recover_runtime(base):
    # Both installers use two renames. If power failed between them, restore
    # before comparing build numbers so an older plugin cannot downgrade us.
    app = base / 'launcher'
    if not app.exists() and not app.is_symlink():
        candidates = []
        for name in ('.launcher-update-backup', '.launcher-previous'):
            saved = base / name
            if not saved.is_dir() or saved.is_symlink() or saved.resolve() != saved.absolute(): continue
            marker = installed_build(saved)
            complete = bool(marker) and not missing_runtime_file(saved, saved)
            if name == '.launcher-previous' and not complete: continue
            # A damaged update backup is only better than having no launcher at all.
            candidates.append((complete, (marker or {}).get('build', 0), saved))
        if candidates:
            latest = max(candidates, key=lambda item: item[:2])[2]
            latest.replace(app)
    recover_extraction(base)


def poe_process(cmdline):
    # Wine may leave the Windows executable as argv[1]. Steam and other
    # wrappers can mention the same path without actually running the game.
    args = cmdline.split(b'\0', 2)
    def name(arg):
        return arg.strip(b'"').replace(b'\\', b'/').rsplit(b'/', 1)[-1].lower()
    exe = name(args[0])
    if exe in (b'wine', b'wine64', b'wine-preloader', b'wine64-preloader') and len(args) > 1:
        exe = name(args[1])
    return exe in (b'poe2 unofficial launcher.exe', b'poe_launcher.exe', b'poe2_launcher.exe',
                   b'pathofexile_kg.exe', b'pathofexile_x64_kg.exe', b'pathofexile.exe',
                   b'pathofexile_x64.exe', b'pathofexile_setup.exe', b'pathofexile2_setup.exe')


def ensure_stopped():
    for p in Path('/proc').iterdir():
        if not p.name.isdigit(): continue
        try: running = poe_process((p / 'cmdline').read_bytes())
        except OSError: continue
        if running:
            raise RuntimeError('Close the launcher and game before applying an update')


class LauncherUpdater:
    def __init__(self, base, request_id='', opener=urllib.request.urlopen):
        self.base = Path(base).absolute()
        if self.base.is_symlink() or self.base.resolve() != self.base:
            raise ValueError('Launcher directory must not be a symlink')
        self.base.mkdir(parents=True, exist_ok=True)
        self.app = self.base / 'launcher'
        self.pending = self.base / 'launcher-update-pending.json'
        self.invalid = self.base / '.launcher-update-pending.invalid.json'
        self.candidate = self.base / '.launcher-update-next.json'
        self.archive = self.base / '.launcher-update.zip'
        self.partial = self.base / '.launcher-update.download'
        self.backup = self.base / '.launcher-update-backup'
        self.request_id = request_id
        self.opener = opener

    def status(self, state, **extra):
        atomic_json(self.base / 'launcher-update-status.json', {'state':state, 'requestId':self.request_id, **extra})

    def current(self):
        marker = installed_build(self.app)
        if marker is None:
            raise ValueError('설치된 런처 버전을 확인할 수 없습니다. 최신 Decky ZIP으로 런처를 복구해 주세요.')
        return marker.get('build', 0)

    def migrate_wrapper(self):
        wrapper = self.base / 'launch-poe2.sh'
        if wrapper.is_symlink() or not wrapper.is_file() or not (self.app / 'resources/gamepad_bridge.py').is_file():
            return
        script = wrapper.read_text(encoding='utf8')
        marker = 'while true; do\n'
        if (script.count(marker) != 1 or not script.startswith('#!/bin/bash\n')
                or 'export POE_LAUNCHER_BASE="$base"\n' not in script):
            return
        old_command = '"$base/launcher_updater.py" --base "$base" --check-and-apply'
        new_command = '"$base/launcher_updater.py" --base "$base" --apply-only'
        if old_command not in script and new_command not in script:
            return
        updated = script.replace(old_command, new_command, 1)
        if 'POE_GAMEPAD_STATE' not in script:
            updated = updated.replace(marker, GAMEPAD_WRAPPER + marker)
        else:
            # Upgrade only the exact generated controller block, preserving custom traps.
            previous = GAMEPAD_WRAPPER.replace(' "$POE_GAMEPAD_STATE.paused"', '')
            updated = updated.replace(previous, GAMEPAD_WRAPPER, 1)
        # Only rewrite the generated launcher line, never another use of Proton.
        start = marker + '  launcher_status=0\n'
        launch = ' --verb=run -- "$POE_PROTON_PATH" run '
        tail = (launch + shlex.quote(str(self.app / 'POE2 Unofficial Launcher.exe')) +
                ' "$@" >> "$base/launcher.log" 2>&1 || launcher_status=$?')
        if ((self.app / 'resources/launch_memory.py').is_file() and
                'poe_run' not in updated and updated.count(launch) == 1 and start in updated):
            line = updated.split(start, 1)[1].partition('\n')[0]
            if line.startswith('  ') and line.endswith(tail):
                updated = updated.replace(start, start + MEMORY_WRAPPER, 1)
                updated = updated.replace(launch, ' --verb=run -- "${poe_run[@]}" "$POE_PROTON_PATH" run ', 1)
        if updated == script:
            return
        fd, name = tempfile.mkstemp(prefix='.launcher-wrapper-', dir=self.base)
        temporary = Path(name)
        try:
            with os.fdopen(fd, 'w', encoding='utf8', newline='\n') as output:
                output.write(updated)
            temporary.chmod(wrapper.stat().st_mode & 0o777)
            temporary.replace(wrapper)
        finally:
            temporary.unlink(missing_ok=True)

    def recover(self):
        recover_runtime(self.base)
        # An interrupted two-file commit may leave either ZIP on disk.
        # Only promote the new manifest if its archive is already in place.
        if self.candidate.is_file() and not self.candidate.is_symlink():
            try:
                manifest = validate_manifest(json.loads(self.candidate.read_text(encoding='utf8')))
            except ValueError:
                self.candidate.unlink()
                return
            if (self.archive.is_file() and self.archive.stat().st_size == manifest['size']
                    and digest(self.archive) == manifest['sha256']):
                self.candidate.replace(self.pending)
            else:
                self.candidate.unlink()

    def fetch_manifest(self):
        request = urllib.request.Request(FEED, headers={'User-Agent':'POE-Launcher-Updater'})
        with self.opener(request, timeout=12) as response:
            raw = response.read(65537)
            if len(raw) > 65536: raise ValueError('Update manifest too large')
            return validate_manifest(json.loads(raw))

    def download(self, manifest):
        manifest = validate_manifest(manifest)
        # Under the updater lock a .download left after interruption is
        # never resumable. Reclaim its space before checking free capacity.
        temporary = self.partial
        temporary.unlink(missing_ok=True)
        if manifest['build'] <= self.current():
            self.status('idle'); return False
        self.status('downloading', version=manifest['version'], progress=0)
        if self.archive.exists() and self.archive.stat().st_size == manifest['size'] and digest(self.archive) == manifest['sha256']:
            return self.stage_download(self.archive, manifest)
        if shutil.disk_usage(self.base).free < manifest['size']:
            raise ValueError('런처 업데이트 다운로드 공간이 부족합니다. ' + str(self.base))
        request = urllib.request.Request(manifest['url'], headers={'User-Agent':'POE-Launcher-Updater'})
        received = 0; last = -1
        checkpoint, due = 0, time.monotonic() + STALL_SECONDS
        try:
            with self.opener(request, timeout=45) as response, temporary.open('xb') as stream:
                while True:
                    # read() would wait for the whole block, however slowly it arrives.
                    block = response.read1(1024 * 1024)
                    if not block: break
                    received += len(block)
                    if time.monotonic() >= due:
                        if received - checkpoint < STALL_BYTES:
                            raise ValueError('런처 업데이트 다운로드가 너무 느려 중단했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.')
                        checkpoint, due = received, time.monotonic() + STALL_SECONDS
                    if received > manifest['size']: raise ValueError('Launcher download exceeds declared size')
                    stream.write(block)
                    percent = received * 100 // manifest['size']
                    if percent // 5 != last:
                        last = percent // 5
                        self.status('downloading', version=manifest['version'], progress=percent)
            if received != manifest['size'] or digest(temporary) != manifest['sha256']:
                raise ValueError('Launcher update checksum mismatch')
            return self.stage_download(temporary, manifest)
        finally: temporary.unlink(missing_ok=True)

    def stage_download(self, source, manifest):
        with zipfile.ZipFile(source) as archive:
            size = check_runtime_archive(archive, self.app)
        # Reserve the metadata first. A full disk must not invalidate a
        # previous verified download while replacing it with a new build.
        if source != self.archive:
            atomic_json(self.candidate, manifest)
            source.replace(self.archive)
            self.candidate.replace(self.pending)
        else:
            atomic_json(self.pending, manifest)
        # Preserve a valid download for offline retries, but only prompt for
        # restart if it can be installed. Recheck at apply time after exit.
        check_extraction_space(self.base, size)
        ensure_no_game_data(self.app)
        ensure_no_game_data(self.backup)
        self.status('downloaded', version=manifest['version'])
        return True

    def remove_owned_directory(self, directory):
        if directory.parent != self.base or directory.is_symlink() or directory.resolve().parent != self.base:
            raise ValueError('Unsafe update cleanup path')
        if directory.name not in ['launcher', '.launcher-update-backup'] and not directory.name.startswith('.launcher-update-stage-'):
            raise ValueError('Not an updater-owned directory')
        shutil.rmtree(directory)

    def install_helper(self):
        helper = self.app / 'resources/launcher_updater.py'
        if helper.is_file():
            if not helper.stat().st_size:
                raise ValueError('Incomplete launcher update: resources/launcher_updater.py')
            installed = self.base / 'launcher_updater.py'
            if installed.is_file() and installed.read_bytes() == helper.read_bytes():
                return
            with replacement(installed) as temporary:
                shutil.copy2(helper, temporary)

    def complete_install(self, manifest):
        self.install_helper()
        self.status('installed', version=manifest['version'])
        self.clear_download()

    def clear_download(self):
        self.archive.unlink(missing_ok=True)
        self.pending.unlink(missing_ok=True)

    def apply(self):
        self.recover()
        if not self.pending.exists(): return False
        try:
            manifest = validate_manifest(json.loads(self.pending.read_text(encoding='utf8')))
        except ValueError as error:
            # Nothing can apply this record, now or later. Set one copy aside and
            # keep the archive, which the next check verifies before reusing it.
            self.pending.replace(self.invalid)
            print('Launcher updater: ignored a damaged pending update:', type(error).__name__)
            return False
        current = self.current()
        if manifest['build'] == current and not missing_runtime_file(self.app, self.app):
            # A previous run may have swapped the launcher directory before
            # it could finish installing the updater helper. An incomplete
            # swap must still pass normal ZIP validation and extraction below.
            self.complete_install(manifest)
            return True
        if manifest['build'] < current:
            # A newer runtime was installed by Decky while this update waited.
            self.clear_download()
            return False
        ensure_stopped()
        if not self.archive.exists() or self.archive.stat().st_size != manifest['size'] or digest(self.archive) != manifest['sha256']:
            raise ValueError('Staged launcher update checksum mismatch')
        if self.app.is_symlink() or self.backup.is_symlink(): raise ValueError('Unsafe launcher update path')
        stage = Path(tempfile.mkdtemp(prefix='.launcher-update-stage-', dir=self.base))
        journal = None
        try:
            with zipfile.ZipFile(self.archive) as z:
                size = check_runtime_archive(z, self.app)
                for info in z.infolist():
                    target = (stage / info.filename).resolve()
                    if not target.is_relative_to(stage):
                        raise ValueError('Unsafe launcher archive path')
                check_extraction_space(stage, size)
                # The updater keeps its backup outside staging. Track the new
                # files through validation and both renames in case of power loss.
                journal = record_extraction(stage)
                z.extractall(stage)
            missing = missing_runtime_file(self.app, stage)
            if missing:
                raise ValueError('Incomplete launcher update: ' + missing)
            atomic_json(stage / '.launcher-build.json', {'build':manifest['build'], 'version':manifest['version']})
            # A game or setup process could have started during extraction.
            ensure_no_game_data(self.app)
            ensure_no_game_data(self.backup)
            ensure_stopped()
            if self.backup.exists(): self.remove_owned_directory(self.backup)
            if self.app.exists(): self.app.replace(self.backup)
            try: stage.replace(self.app)
            except Exception:
                self.recover(); raise
            self.complete_install(manifest)
            return True
        finally:
            if stage.exists(): self.remove_owned_directory(stage)
            if journal and not stage.exists(): journal.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--base', required=True)
    parser.add_argument('--request-id', default='')
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument('--check-and-apply', action='store_true')
    modes.add_argument('--download-only', action='store_true')
    modes.add_argument('--apply-only', action='store_true')
    modes.add_argument('--migrate-wrapper', action='store_true')
    args = parser.parse_args()
    updater = LauncherUpdater(args.base, args.request_id)
    import fcntl
    with (updater.base / '.launcher-update.lock').open('a') as lock:
        # A wrapper migration can briefly overlap the launcher's first check.
        # Only the lock holder may replace the shared progress file.
        for attempt in range(7):
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if attempt == 6:
                    print("Launcher updater busy. Retry after the current update finishes.")
                    return 75  # EX_TEMPFAIL
                time.sleep(0.25)
        try:
            # Reclaim interrupted, non-resumable downloads under the lock,
            # even if the next startup applies a verified archive offline.
            if not args.migrate_wrapper:
                updater.partial.unlink(missing_ok=True)
            updater.recover()
            if args.migrate_wrapper:
                # Recover self-update for older helpers which already discarded
                # the pending manifest after installing the new application.
                if Path(__file__).resolve() == updater.app / 'resources/launcher_updater.py':
                    updater.install_helper()
                updater.migrate_wrapper()
            elif args.download_only:
                updater.status('starting')
                updater.download(updater.fetch_manifest())
            elif args.apply_only:
                updater.apply()
            else:
                # Apply already verified pending downloads even if the network is offline.
                try: updater.download(updater.fetch_manifest())
                except Exception as error: print('Launcher update check:', type(error).__name__)
                updater.apply()
            if not args.download_only and not args.migrate_wrapper:
                updater.migrate_wrapper()
        except Exception as error:
            updater.status('error', message=str(error)[:300]); print('Launcher updater:', str(error)[:300])
            return 1
    return 0


if __name__ == '__main__': raise SystemExit(main())
