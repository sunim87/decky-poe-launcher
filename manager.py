"""User-owned launcher files. Steam library mutations use the frontend API."""
from functools import wraps
from pathlib import Path
import base64
import json
import os
import re
import shlex
import shutil
import struct
import tempfile
import zipfile

from launcher_updater import (GAMEPAD_WRAPPER, MEMORY_WRAPPER, atomic_json as replace_json, check_runtime_archive, digest,
                              ensure_no_game_data, ensure_stopped as check_processes,
                              extract_runtime, installed_build, missing_runtime_file,
                              recover_extraction, recover_runtime)

NAME = 'POE2 Launcher'
ASSETS = {'capsule': 0, 'hero': 1, 'logo': 2, 'wide': 3}
ARTWORK = (*ASSETS, 'icon')
DEPENDENCIES = [(3658110, 'Proton 10.0', 'Proton 10.0/proton'),
                (1628350, 'Steam Linux Runtime 3.0 (sniper)', 'SteamLinuxRuntime_sniper/_v2-entry-point')]

# Steam expands %command% after our native script. Never evaluate the expanded
# command as shell text or send the Bash target to Wine. Keep the selected SLR
# when Steam supplies one, otherwise use the installed sniper runtime.
STEAM_SELECTION = r'''unset POE_PROTON_PINNED
if [[ ${1-} == --steam-command ]]; then
  shift
  fail_selection() {
    echo '[Proton] Invalid Steam command or missing Proton. Disable forced compatibility or select an installed Proton version.' | tee -a "$base/launcher.log" >&2
    exit 64
  }
  [[ $# -gt 0 && ( ${!#} == /bin/bash || ${!#} == /usr/bin/bash ) ]] || fail_selection
  # Decky may insert these before %command%. The game's helper owns them.
  while [[ $# -gt 1 ]]; do
    case "$1" in
      "$HOME"/.lsfg|'~/.lsfg'|'$HOME/.lsfg'|"$HOME"/.local/bin/mako-run|"$HOME"/.local/bin/mako-launch|'~/.local/bin/mako-run'|'~/.local/bin/mako-launch'|'$HOME/.local/bin/mako-run'|'$HOME/.local/bin/mako-launch') shift ;;
      *) break ;;
    esac
  done
  args=("$@")
  # Keep Steam's ownership of the process tree so Gamescope associates
  # Electron, the game and the returning launcher with this shortcut.
  rt="$STEAM_COMPAT_CLIENT_INSTALL_PATH/steamrt64"
  # Steam may expand ~/.steam/steam rather than ~/.local/share/Steam.
  if [[ $# -ge 9 && ( $1 == "$rt/steam-launch-wrapper" || ( $1 == /* && $1 -ef "$rt/steam-launch-wrapper" ) ) &&
        $2 == --oom-score-adjust && $3 =~ ^-?[0-9]+$ && $4 == -- &&
        ( $5 == "$rt/reaper" || ( $5 == /* && $5 -ef "$rt/reaper" ) ) && $6 == SteamLaunch &&
        $7 =~ ^AppId=[0-9]+$ && $8 == -- ]]; then
    exec "${args[@]:0:8}" /bin/bash "$0" --steam-command "${args[@]:8}"
  fi
  selected=
  selected_runtime=
  for ((i=0; i<$#-1; i++)); do
    case "${args[i]}" in
      /*/SteamLinuxRuntime_*/_v2-entry-point)
        selected_runtime=${args[i]} ;;
      /*/proton)
        [[ -z $selected && $((i+3)) == $# ]] || fail_selection
        case "${args[i+1]}" in run|waitforexitandrun) ;; *) fail_selection ;; esac
        selected=${args[i]} ;;
    esac
  done
  if [[ -n $selected ]]; then
    [[ -f $selected && -x $selected && -s $selected ]] || fail_selection
    export POE_PROTON_PATH="$selected"
    if [[ -n $selected_runtime ]]; then
      [[ -f $selected_runtime && -x $selected_runtime && -s $selected_runtime ]] || fail_selection
      slr_entry=$selected_runtime
    fi
  elif [[ $# -gt 1 && ( ${args[$#-2]} == waitforexitandrun || ${args[$#-2]} == run ) ]]; then
    fail_selection
  fi
  export POE_PROTON_PINNED=1
  set --
fi'''


def shortcuts(data):
    # Valve binary KeyValues. Read only: Steam remains the sole writer.
    pos = 0
    def string():
        nonlocal pos
        end = data.index(0, pos)
        value = data[pos:end].decode('utf8')
        pos = end + 1
        return value
    def obj(depth=0):
        nonlocal pos
        result = {}
        while True:
            kind = data[pos]; pos += 1
            if kind == 8: return result
            key = string()
            # Duplicate sections or indices must not overwrite an earlier
            # shortcut. Nested tag sets do not identify library entries.
            if depth <= 2 and key in result:
                raise ValueError('Steam 바로가기 형식이 잘못되었습니다. 중복 필드를 확인하세요.')
            if kind == 0: value = obj(depth + 1)
            elif kind == 1: value = string()
            elif kind in (2, 7):
                fmt, size = ('<I', 4) if kind == 2 else ('<Q', 8)
                value = struct.unpack_from(fmt, data, pos)[0]; pos += size
            else: raise ValueError('Steam 바로가기 형식을 읽지 못했습니다.')
            result[key] = value
    try:
        root = obj()
    except (IndexError, ValueError, struct.error, RecursionError):
        raise ValueError('Steam 바로가기 형식을 읽지 못했습니다. 저장이 끝난 뒤 다시 시도하세요.') from None
    # An early end marker can hide saved entries behind an empty section.
    # Only padding/end markers may follow a complete KeyValues document.
    if data[pos:].strip(b'\x00\x08'):
        raise ValueError('Steam 바로가기 형식을 읽지 못했습니다. 저장이 끝난 뒤 다시 시도하세요.')
    if not root and pos == len(data): return []
    sections = [value for name, value in root.items() if name.lower() == 'shortcuts']
    if len(sections) != 1 or not isinstance(sections[0], dict):
        raise ValueError('Steam 바로가기 형식을 읽지 못했습니다.')
    entries = list(sections[0].values())
    # Steam clients may vary the casing of KeyValues field names.
    fields = {key.lower(): key for key in ('appid', 'AppName', 'Exe', 'StartDir', 'LaunchOptions')}
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError('Steam 바로가기 형식을 읽지 못했습니다.')
        for key in list(entry):
            field = fields.get(key.lower())
            if field and field != 'appid' and not isinstance(entry[key], str):
                raise ValueError('Steam 바로가기 형식을 읽지 못했습니다.')
            if field and field != key:
                if field in entry: raise ValueError('Steam 바로가기 필드가 중복되었습니다.')
                entry[field] = entry.pop(key)
    return entries


def atomic_json(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    replace_json(file, value, ensure_ascii=False, indent=2)


def with_update_lock(method):
    """Serialize each plugin mutation with the standalone launcher updater."""
    @wraps(method)
    def guarded(self, user, *args, **kwargs):
        self.account(user)
        try:
            import fcntl
        except ImportError:
            if os.name != 'nt': raise
            # The Windows packaging tests have no separate Linux updater.
            return method(self, user, *args, **kwargs)
        self.base.mkdir(parents=True, exist_ok=True)
        # Keep the inode even on uninstall so waiting updaters use the same lock.
        with (self.base / '.launcher-update.lock').open('a') as lock:
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError('런처 업데이트 또는 설치 작업이 끝난 뒤 다시 시도하세요.') from None
            return method(self, user, *args, **kwargs)
    return guarded


def nonempty_file(path):
    try:
        return path.is_file() and path.stat().st_size > 0
    except FileNotFoundError:
        # Steam may rename files during a download or library move.
        return False


def has_runtime(app):
    return all(nonempty_file(path) for path in
               (app / 'POE2 Unofficial Launcher.exe', app / 'resources/app.asar'))


def valid_shortcut_id(appid):
    return type(appid) is int and 0x80000000 <= appid < 0xffffffff


class Manager:
    def __init__(self, root, home):
        self.root = Path(root).resolve()
        self.home = Path(home).resolve()
        self.base = self.home / 'Applications/POE2-Launcher'
        self.app = self.base / 'launcher'
        self.wrapper = self.base / 'launch-poe2.sh'
        self.state = self.home / '.local/share/decky-poe-launcher'
        self.steam = self.home / '.local/share/Steam'
        if not self.steam.is_dir() and (self.home / '.steam/steam').is_dir():
            self.steam = (self.home / '.steam/steam').resolve()

    def account(self, user):
        if not isinstance(user, str) or not re.fullmatch(r'[1-9][0-9]{0,9}', user) or int(user) > 0xffffffff:
            raise ValueError('Steam 사용자 정보를 확인하지 못했습니다.')
        result = self.steam / 'userdata' / user / 'config'
        if not result.is_dir(): raise ValueError('Steam 사용자 폴더가 없습니다.')
        return result

    def manifest(self, user):
        self.account(user)
        return self.state / (user + '.json')

    def record(self, user):
        file = self.manifest(user)
        # Never infer ownership from a damaged record. Repair can still
        # identify our launcher from Steam's saved target and arguments.
        try:
            record = json.loads(file.read_text(encoding='utf8'))
        except (FileNotFoundError, UnicodeDecodeError, json.JSONDecodeError):
            return {}
        if not isinstance(record, dict): return {}
        appid = record.get('appid')
        if appid is None and record.get('phase') == 'registering': return record
        return record if valid_shortcut_id(appid) else {}

    def entries(self, user):
        file = self.account(user) / 'shortcuts.vdf'
        return shortcuts(file.read_bytes()) if file.exists() else []

    def matches(self, entry):
        exe = entry.get('Exe', '').strip('"')
        try: args = shlex.split(entry.get('LaunchOptions', ''))
        except ValueError: return False
        return exe == str(self.wrapper) or (exe in ['/bin/bash', '/usr/bin/bash'] and
            self._repair_args(args) is not None)

    def _repair_args(self, args):
        # Pre-v0.1.12 used the script as Bash's only argument. Decky layers
        # could prepend e.g. "~/.lsfg %command%" to those launch options.
        # Preserve the existing AppID (and profiles), validating every prefix
        # just as we do for new shortcuts. Only the new form can finish a repair.
        expected = self._steam_args()
        if args == [str(self.wrapper)]: return expected
        if args[-2:] == ['%command%', str(self.wrapper)]:
            args = [*expected[:-1], *args[:-2], '%command%']
        return args if self._steam_args_match(args) else None

    def _steam_args_match(self, args):
        expected = self._steam_args()
        if args[:3] != expected[:3] or args[-1:] != expected[-1:]:
            return False
        names = ('.lsfg', '.local/bin/mako-run', '.local/bin/mako-launch')
        allowed = {str(self.home / name) for name in names}
        allowed.update(root + '/' + name for root in ('~', '$HOME') for name in names)
        return all(token in allowed for token in args[3:-1])

    def _steam_args(self):
        return ['/bin/bash', str(self.wrapper), '--steam-command', '%command%']

    def ensure_stopped(self):
        try:
            check_processes()
        except RuntimeError:
            raise ValueError('게임과 POE 런처를 모두 종료한 뒤 다시 시도하세요.') from None

    @staticmethod
    def _unique_id(entries, entry):
        appid = entry.get('appid')
        if not valid_shortcut_id(appid) or sum(e.get('appid') == appid for e in entries) != 1:
            raise ValueError('Steam 바로가기 ID를 확인할 수 없습니다.')
        return appid

    def current_shortcut(self, entries, recorded_id=None):
        # The ID can change after re-registration, or be reused by an unrelated shortcut.
        found = [entry for entry in entries if self.matches(entry)]
        if len(found) > 1:
            raise ValueError('같은 런처 바로가기가 여러 개 있습니다. 중복을 먼저 정리하세요.')
        if found: return self._unique_id(entries, found[0])
        if recorded_id and any(e.get('appid') == recorded_id for e in entries):
            raise ValueError('바로가기가 변경되어 작업을 중단했습니다. Steam에서 실행 대상을 확인하세요.')
        return None

    @staticmethod
    def _bare_bash(entry):
        return (entry.get('Exe', '').strip('"') in ('/bin/bash', '/usr/bin/bash')
                and entry.get('AppName', '') in ('', 'bash', NAME)
                and not entry.get('LaunchOptions', '').strip())

    def _unfinished_shortcut(self, entries, record):
        # Only recognize an unfinished registration with our exact start directory.
        # A name or a bare /bin/bash alone cannot establish ownership for repair or removal.
        if record.get('phase') != 'registering' or record.get('appid'): return None
        partial = [e for e in entries if self._bare_bash(e) and e.get('StartDir', '').strip('"') == str(self.base)]
        if len(partial) > 1:
            raise ValueError('등록이 중단된 바로가기가 여러 개 있습니다. Steam에서 확인하세요.')
        return self._unique_id(entries, partial[0]) if partial else None

    def _check_registration_finished(self, entries, record):
        # Deleting the record now would orphan a shortcut that nothing could remove later.
        if self._unfinished_shortcut(entries, record) is not None:
            raise ValueError('등록이 끝나지 않은 바로가기가 있습니다. 설치/복구를 먼저 완료한 뒤 제거하세요.')

    def _created_shortcut(self, entries, created):
        # The frontend names the ID that Steam returned to it for this account. Steam can save
        # the entry before it gets our start directory. Anything else in it belongs to the user.
        found = [e for e in entries if e.get('appid') == created]
        if (valid_shortcut_id(created) and len(found) == 1 and self._bare_bash(found[0])
                and found[0].get('StartDir', '').strip('"').rstrip('/') in ('', '/bin', '/usr/bin', str(self.base))):
            return created
        return None

    def _install_target(self, entries, record, created=None):
        existing = self.current_shortcut(entries, record.get('appid'))
        if existing is None: existing = self._unfinished_shortcut(entries, record)
        if existing is None: existing = self._created_shortcut(entries, created)
        if any(e.get('AppName') == NAME and (existing is None or e.get('appid') != existing) for e in entries):
            raise ValueError('같은 이름의 다른 바로가기가 있습니다. 이름을 변경하세요.')
        return existing

    def _installed(self):
        return (nonempty_file(self.wrapper) and nonempty_file(self.base / 'launcher_updater.py')
                and not missing_runtime_file(self.app, self.app))

    def status(self, user):
        record = self.record(user)
        found = self.current_shortcut(self.entries(user))
        current = installed_build(self.app)
        version = current.get('version', record.get('version')) if current is not None else '버전 확인 필요'
        return {'ok': True, 'installed': self._installed(),
                'registered': bool(found), 'appid': found or record.get('appid'),
                'managed': bool(record), 'version': version}

    def _wrapper(self, proton, runtime):
        q = shlex.quote
        return '\n'.join([
            '#!/bin/bash', 'set -e', 'base=' + q(str(self.base)),
            'export STEAM_COMPAT_CLIENT_INSTALL_PATH=' + q(str(self.steam)),
            'export STEAM_COMPAT_DATA_PATH="$base/compatdata"',
            'export POE_PROTON_PATH=' + q(str(proton)),
            'export POE_LAUNCHER_BASE="$base"',
            'slr_entry=' + q(str(runtime)),
            STEAM_SELECTION,
            'mkdir -p -- "$STEAM_COMPAT_DATA_PATH"',
            'export ENABLE_GAMESCOPE_WSI=0', 'export DISABLE_LSFGVK=1',
            'export DISABLE_LSFGVK_EXPERIMENTAL=1', 'export DISABLE_MAKO=1',
            'unset ENABLE_MAKO LSFGVK_PROFILE MAKO_PROFILE',
            'python3 "$base/launcher_updater.py" --base "$base" --apply-only >> "$base/launcher-update.log" 2>&1 || true',
            GAMEPAD_WRAPPER.rstrip(),
            # The launcher keeps offsets into this log for its reports, so only
            # start a new one before the launcher runs, never between restarts.
            'for log in "$base/launcher.log" "$base/launcher-update.log"; do',
            '  if [ ! -L "$log" ] && [ -f "$log" ] && [ "$(stat -c %s -- "$log")" -gt 33554432 ]; then mv -fT -- "$log" "$log.old" || true; fi',
            'done',
            'while true; do',
            '  launcher_status=0',
            # An update or rollback can replace the resources between iterations.
            MEMORY_WRAPPER.rstrip(),
            '  "$slr_entry" --verb=run -- "${poe_run[@]}" "$POE_PROTON_PATH" run ' +
            q(str(self.app / 'POE2 Unofficial Launcher.exe')) + ' "$@" >> "$base/launcher.log" 2>&1 || launcher_status=$?',
            '  if [ ! -f "$base/launcher-update-restart.flag" ]; then exit "$launcher_status"; fi',
            '  rm -- "$base/launcher-update-restart.flag"',
            '  python3 "$base/launcher_updater.py" --base "$base" --apply-only >> "$base/launcher-update.log" 2>&1 || true',
            'done', '',
        ])

    def dependency_paths(self):
        libraries = [self.steam]
        folders = self.steam / 'steamapps/libraryfolders.vdf'
        if folders.is_file():
            for value in re.findall(r'"path"\s*"((?:\\.|[^"\\])*)"', folders.read_text(encoding='utf8')):
                library = Path(value.replace('\\\\', '\\').replace('\\"', '"'))
                if library.is_absolute() and library not in libraries: libraries.append(library)
        result = {}
        for appid, name, relative in DEPENDENCIES:
            blocked = False
            for library in libraries:
                executable = library / 'steamapps/common' / relative
                manifest = library / 'steamapps' / f'appmanifest_{appid}.acf'
                if not nonempty_file(executable): continue
                # Files may appear before Steam finishes extracting the tool.
                if manifest.is_file():
                    try:
                        flags = re.search(r'"StateFlags"\s*"(\d+)"', manifest.read_text(encoding='utf8'))
                    except (FileNotFoundError, UnicodeDecodeError):
                        continue
                    # 6 is fully installed with an update that has not started.
                    if not flags or int(flags[1]) not in (4, 6): continue
                if not os.access(executable, os.X_OK):
                    blocked = True
                    continue
                result[appid] = executable
                break
            if blocked and appid not in result:
                raise ValueError(f'{name} 실행 권한이 없습니다. Steam에서 도구 파일을 확인하거나 실행 가능한 라이브러리로 이동하세요.')
        return result

    def installation_dependencies(self, user):
        self.account(user)
        self.ensure_stopped()
        paths = self.dependency_paths()
        return {'ok': True, 'library': str(self.steam), 'dependencies': [
            {'appid': appid, 'name': name, 'installed': appid in paths} for appid, name, _ in DEPENDENCIES]}

    def _required_tools(self):
        paths = self.dependency_paths()
        if any(appid not in paths for appid, _, _ in DEPENDENCIES):
            raise ValueError('필수 Steam 도구 설치가 아직 끝나지 않았습니다. Steam 다운로드 상태를 확인하고 설치를 다시 눌러주세요.')
        return paths[3658110], paths[1628350]

    @with_update_lock
    def prepare_install(self, user, created=None):
        self.ensure_stopped()
        record = self.record(user)
        existing = self._install_target(self.entries(user), record, created)
        self._required_tools()
        release = json.loads((self.root / 'bin/release.json').read_text())
        recover_runtime(self.base)
        current = installed_build(self.app)
        newer = current is not None and current.get('build', 0) > release.get('build', 0)
        if newer:
            if missing_runtime_file(self.app, self.app):
                raise ValueError('최신 런처 파일이 손상됐습니다. 최신 Decky ZIP 설치 후 복구를 다시 눌러 주세요.')
        else:
            archive = self.root / 'bin/launcher.zip'
            if digest(archive) != release['sha256']:
                raise ValueError('런처 설치 파일 무결성 확인에 실패했습니다.')
        self.base.mkdir(parents=True, exist_ok=True)
        # Proton creates pfx.lock before creating its Windows prefix.
        (self.base / 'compatdata').mkdir(exist_ok=True)
        self.state.mkdir(parents=True, exist_ok=True)
        if not record:
            backup = self.state / ('before-' + user)
            backup.mkdir(exist_ok=True)
            if self.wrapper.exists() and not (backup / 'launch-poe2.sh').exists():
                shutil.copy2(self.wrapper, backup / 'launch-poe2.sh')
            legacy = self.base / 'compatdata/pfx/drive_c/users/steamuser/AppData/Local/Programs/poe2-unofficial-launcher'
            record = {'legacy': legacy.is_dir()}
        staging = Path(tempfile.mkdtemp(prefix='.launcher-stage-', dir=self.base))
        previous = self.base / '.launcher-previous'
        changes = []
        cleanup = True
        def move(source, target):
            source.replace(target)
            changes.append((source, target))
        try:
            app = staging / 'launcher'
            if not newer:
                app.mkdir()
                with zipfile.ZipFile(archive) as z:
                    try:
                        size = check_runtime_archive(z, self.app)
                    except ValueError as error:
                        raise ValueError(f'런처 설치 압축 파일을 확인하세요. {error}') from error
                    for info in z.infolist():
                        dest = (app / info.filename).resolve()
                        if not dest.is_relative_to(app.resolve()):
                            raise ValueError('잘못된 설치 압축 경로입니다.')
                    if shutil.disk_usage(staging).free < size:
                        raise ValueError('런처 압축을 풀 공간이 부족합니다. ' + str(self.base))
                    extract_runtime(z, staging, app)
                missing = missing_runtime_file(self.app, app)
                if missing:
                    raise ValueError(f'런처 설치 파일이 없거나 비어 있습니다. {missing}')
                # A malformed marker must not let an older plugin overwrite a newer runtime.
                installed = self.app / 'resources/app.asar'
                if current is None and installed.is_file() and digest(installed) != digest(app / 'resources/app.asar'):
                    raise ValueError('설치된 런처의 버전을 확인할 수 없습니다. 최신 Decky ZIP 설치 후 복구를 다시 눌러 주세요.')
                atomic_json(app / '.launcher-build.json', {'version':release['version'], 'build':release.get('build', 0)})

            # Extraction has its own journal. Mark only stages that we created after it.
            (staging / f'.decky-stage-{staging.stat().st_ino}').touch(exist_ok=False)
            # Keep the newer runtime but always repair the wrapper and dependency paths.
            helper = self.app / 'resources/launcher_updater.py' if newer else self.root / 'launcher_updater.py'
            if newer and not helper.is_file():
                helper = self.base / 'launcher_updater.py'
            if not nonempty_file(helper):
                raise ValueError('업데이트 도우미가 없거나 비어 있습니다. 최신 Decky ZIP 설치 후 복구를 다시 눌러 주세요.')
            shutil.copy2(helper, staging / 'launcher_updater.py')
            script = staging / self.wrapper.name
            artwork = self.base / 'artwork'
            if artwork.is_symlink(): raise ValueError('이미지 경로를 확인할 수 없습니다.')
            artwork.mkdir(exist_ok=True)
            files = [self.wrapper, self.base / 'launcher_updater.py']
            for name in ARTWORK:
                png = name + '.png'
                shutil.copy2(self.root / 'assets' / png, staging / png)
                files.append(artwork / png)

            if not newer:
                ensure_no_game_data(self.app)
                ensure_no_game_data(previous)
            self.ensure_stopped()
            # Extraction may span a Steam library move or an SD card removal.
            # Resolve both tools again before the first destructive rename.
            script.write_text(self._wrapper(*self._required_tools()), encoding='utf8')
            script.chmod(0o755)
            if any(dest.is_symlink() or (dest.exists() and not dest.is_file()) for dest in files):
                raise ValueError('런처 설치 경로를 확인할 수 없습니다.')
            if not newer:
                if self.app.exists():
                    if previous.exists(): move(previous, staging / 'stale-previous')
                    move(self.app, previous)
                move(app, self.app)
            for dest in files:
                if dest.exists(): move(dest, staging / ('old-' + dest.name))
                move(staging / dest.name, dest)
            # Extraction can take long enough for a shortcut to be replaced.
            entries = self.entries(user)
            if self._install_target(entries, record, created) != existing:
                raise ValueError('설치 중 바로가기가 변경됐습니다. 설치/복구를 다시 눌러 주세요.')
            record.update(appid=self.current_shortcut(entries), version=(current if newer else release)['version'], phase='registering')
            atomic_json(self.manifest(user), record)
        except Exception:
            # Reverse every successful rename, retaining staged originals if rollback itself fails.
            cleanup = False
            for source, target in reversed(changes): target.replace(source)
            cleanup = True
            raise
        finally:
            if cleanup and staging.exists(): self._remove_directory(staging)
        reply = self.install_reply({'appid': existing})
        if existing is not None:
            # Rebuild only recognized Decky prefixes, never copy shell text.
            entry = next((e for e in entries if e.get('appid') == existing), {})
            try:
                args = shlex.split(entry.get('LaunchOptions', ''))
            except ValueError:
                args = []
            repaired = self._repair_args(args)
            if repaired is not None:
                reply['options'] = shlex.join(repaired)
        if existing is None:
            reply['occupiedIds'] = [e['appid'] for e in entries if type(e.get('appid')) is int]
        return reply

    def install_reply(self, record):
        return {'ok': True, 'name': NAME, 'existing': record.get('appid'),
                'exe': '/bin/bash', 'options': shlex.join(self._steam_args()),
                'home': '"' + str(self.base) + '"', 'icon': str(self.base / 'artwork/icon.png')}

    @with_update_lock
    def finish_install(self, user, appid):
        if not valid_shortcut_id(appid): raise ValueError('잘못된 바로가기 ID입니다.')
        record = self.record(user)
        if not record: raise ValueError('설치 준비 기록이 없습니다.')
        entries = self.entries(user)
        current = self.current_shortcut(entries)
        targets = [e for e in entries if e.get('appid') == appid]
        if (current not in (None, appid) or record.get('appid') not in (None, appid)
                or len(targets) > 1 or (targets and current is None and not self._bare_bash(targets[0]))):
            raise ValueError('등록 중 바로가기가 변경됐습니다. 설치/복구를 다시 눌러 주세요.')
        # The live library can update ahead of shortcuts.vdf. Never confirm an
        # absent or half-written shortcut, or discard the previous runtime yet.
        if (current is None or targets[0].get('AppName') != NAME
                or targets[0].get('Exe', '').strip('"') not in ('/bin/bash', '/usr/bin/bash')
                or not self._steam_args_match(shlex.split(targets[0].get('LaunchOptions', '')))
                or targets[0].get('StartDir', '').strip('"') != str(self.base)):
            return {'ok': False, 'pending': True, 'error': 'Steam 바로가기 저장을 확인하지 못했습니다. Steam을 다시 시작하고 런처 설치/복구를 눌러 주세요.'}
        if not self._installed():
            raise ValueError('런처 설치 파일이 변경됐습니다. 설치/복구를 다시 눌러 주세요.')
        previous = self.base / '.launcher-previous'
        ensure_no_game_data(previous)
        record.update(appid=appid, phase='installed')
        atomic_json(self.manifest(user), record)
        if previous.exists(): self._remove_directory(previous)
        self._remove_stale_stages()
        return {'ok': True}

    def _removal_targets(self, user, record):
        manifest = self.manifest(user)
        files = []
        appid = record.get('appid')
        if appid:
            grid = self.account(user) / 'grid'
            suffixes = ('.png', '.jpg', 'p.png', 'p.jpg', '_hero.png', '_hero.jpg',
                        '_logo.png', '_logo.jpg', '_icon.png', '_icon.jpg', '.json', '_logo.json')
            files = [grid / (str(appid) + suffix) for suffix in suffixes]
            if grid.is_symlink() or (grid.exists() and not grid.is_dir()) or any(p.is_dir() for p in files):
                raise ValueError('Steam 라이브러리 이미지 경로를 확인할 수 없습니다.')
        # Remove shared files only for the last Steam account. Never scan the prefix.
        if any(p != manifest for p in self.state.glob('*.json')): return [], files
        files.append(self.wrapper)
        files.extend(self.base / name for name in (
            'launcher_updater.py', 'launcher-update-restart.flag', 'launcher-update-pending.json',
            'launcher-update-status.json', '.launcher-update-next.json', '.launcher-update-pending.invalid.json', '.launcher-update.zip',
            '.launcher-update.download'))
        if any(p.is_dir() for p in files):
            raise ValueError('런처 제거 파일 경로를 확인할 수 없습니다.')
        artwork = self.base / 'artwork'
        if (artwork.is_symlink() or (artwork.exists() and not artwork.is_dir())
                or artwork.resolve() != artwork.absolute()
                or any((artwork / (name + '.png')).is_dir() for name in ARTWORK)):
            raise ValueError('이미지 경로를 확인할 수 없습니다.')
        targets = [self.app, self.base / '.launcher-update-backup']
        previous = self.base / '.launcher-previous'
        if has_runtime(previous): targets.append(previous)
        if record.get('legacy'):
            targets.append(self.base / 'compatdata/pfx/drive_c/users/steamuser/AppData/Local/Programs/poe2-unofficial-launcher')
        for directory in targets:
            ensure_no_game_data(directory)
        return targets, files

    @with_update_lock
    def prepare_remove(self, user):
        self.ensure_stopped()
        record = self.record(user)
        if not record: raise ValueError('관리 기록이 없습니다. 설치/복구로 등록한 뒤 제거하세요.')
        entries = self.entries(user)
        registered = self.current_shortcut(entries, record.get('appid'))
        if registered is None: self._check_registration_finished(entries, record)
        self._removal_targets(user, {**record, 'appid': registered or record.get('appid')})
        if registered and registered != record.get('appid'):
            record['appid'] = registered
            atomic_json(self.manifest(user), record)
        return {'ok': True, 'appid': record.get('appid'), 'registered': bool(registered)}

    @with_update_lock
    def finish_remove(self, user, appid):
        self.ensure_stopped()
        record = self.record(user)
        if not record or (record.get('appid') or 0) != appid: raise ValueError('설치 기록과 제거 대상이 다릅니다.')
        entries = self.entries(user)
        current = self.current_shortcut(entries, appid)
        if current is not None and current != appid:
            raise ValueError('Steam 바로가기 상태가 변경됐습니다. 제거를 다시 눌러 주세요.')
        if current is not None:
            raise ValueError('Steam 라이브러리 저장을 기다린 후 제거를 다시 눌러 주세요.')
        self._check_registration_finished(entries, record)
        # Shared game/prefix and backups deliberately stay outside deletion targets.
        targets, files = self._removal_targets(user, record)
        if targets:
            recover_extraction(self.base)
            self._remove_stale_stages()
            for directory in targets:
                if directory.exists(): self._remove_directory(directory)
            artwork = self.base / 'artwork'
            if artwork.exists():
                if artwork.resolve() != artwork.absolute(): raise ValueError('이미지 경로를 확인할 수 없습니다.')
                for name in ARTWORK: (artwork / (name + '.png')).unlink(missing_ok=True)
                if not any(artwork.iterdir()): artwork.rmdir()
        for file in files:
            file.unlink(missing_ok=True)
        self.manifest(user).unlink()
        return {'ok': True}

    def _remove_stale_stages(self):
        # A power loss after extraction leaves up to a whole runtime behind.
        # Call only under the update lock, once nothing needs the staged files.
        for stage in self.base.glob('.launcher-stage-????????'):
            try:
                if not re.fullmatch(r'\.launcher-stage-[a-z0-9_]{8}', stage.name) or stage.is_symlink() or not stage.is_dir():
                    continue
                marker = stage / f'.decky-stage-{stage.stat().st_ino}'
                if marker.is_symlink() or not marker.is_file() or marker.stat().st_size:
                    continue
                files = {self.wrapper.name, 'launcher_updater.py', *(name + '.png' for name in ARTWORK)}
                allowed = files | {'old-' + name for name in files} | {marker.name, 'launcher', 'stale-previous'}
                if any(p.name not in allowed or p.is_symlink() for p in stage.iterdir()):
                    continue
                ensure_no_game_data(stage)
                self._remove_directory(stage)
            except (OSError, ValueError):
                continue  # Leftover space must not fail a finished operation.

    def _remove_directory(self, directory):
        # Never accept a frontend-supplied deletion path or the shared prefix root.
        allowed = [self.app, self.base / '.launcher-previous', self.base / '.launcher-update-backup',
                   self.base / 'compatdata/pfx/drive_c/users/steamuser/AppData/Local/Programs/poe2-unofficial-launcher']
        resolved = directory.resolve()
        safe = any(resolved == p.absolute() for p in allowed) or (directory.name.startswith('.launcher-stage-') and directory.parent == self.base)
        if not safe or directory.is_symlink(): raise ValueError('제거 경로 확인에 실패했습니다.')
        shutil.rmtree(directory)

    def artwork(self, name):
        if name not in ASSETS: raise ValueError('알 수 없는 이미지입니다.')
        return {'ok': True, 'type': ASSETS[name], 'data': base64.b64encode((self.root / 'assets' / (name + '.png')).read_bytes()).decode()}
