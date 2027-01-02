# Decky POE Launcher 소스와 빌드

[설치 및 사용 안내](README.md) · [런처 소스](launcher-source/README.md) · [배포 검증 기록](VERIFICATION.md)

## v0.1.18 구성

| 구성 | 기준 파일 | 역할 |
| --- | --- | --- |
| Decky 플러그인 0.1.18 | [package.json](package.json) · [plugin.json](plugin.json) | 런처 설치·복구·제거, Steam 바로가기와 이미지 등록 |
| POE2 시세 조회 | [price_check](price_check) · [가격 표시](src/priceQuotes.tsx) · [게임패드 입력](src/priceHotkey.ts) | 아이템 인식, 공식 거래소 검색, 매물 상세 비교 |
| 런처 1.4.2-sd.51 | [launcher-source/package.json](launcher-source/package.json) | 게임 경로, 카카오 로그인과 지정 PC, 게임별 실행·삭제, 그래픽 설정, 버그 제보 |
| 자동 업데이트 빌드 35 | [release-config.json](release-config.json) · [bin/launcher-update.json](bin/launcher-update.json) | 런처 버전과 빌드 번호, 다운로드 주소, 파일 크기와 SHA-256 |
| 실행 및 복귀 | [manager.py](manager.py) · [launch_memory.py](launch_memory.py) · [gamepad_bridge.py](gamepad_bridge.py) | Proton 선택 전달, 게임 중 Electron 종료와 자동 복귀, 게임패드 입력 |

## 로컬 빌드

Windows x64에서 Node.js 24 이상, npm, Python 3.11을 사용하는 예입니다. 저장소 루트에서 PowerShell을 열고 각 단계가 성공하면 다음으로 진행하세요. 테스트 중 일부는 Git Bash 또는 Linux 환경이 필요합니다.

### 1. 배포본에서 빌드 리소스 복원

외부 Windows DLL은 Git에 중복 저장하지 않습니다. [v0.1.18 설치 ZIP](https://github.com/sunim87/decky-poe-launcher/releases/download/v0.1.18/Decky-POE-Launcher-v0.1.18.zip)을 저장소 바로 위 폴더에 두세요. 다른 버전의 소스를 사용할 때는 해당 버전의 ZIP을 준비하세요.

```powershell
python scripts/restore_assets.py ../Decky-POE-Launcher-v0.1.18.zip
```

[복원 스크립트](scripts/restore_assets.py)는 설치 ZIP 안의 `bin/launcher.zip`을 [bin/release.json](bin/release.json)의 SHA-256과 대조합니다. 그 안의 DLL도 개별 해시를 확인한 뒤 복원합니다. 저장소에서 관리하는 설정과 해시 파일은 유지됩니다.

### 2. 플러그인 빌드와 검사

```powershell
npm install
npm run typecheck
npm run build
npm test
npm run test:python
```

`npm test`는 화면, 필수 도구 설치, 단축키, 시세 조회창, 제보 중계 서버 테스트를 모두 실행합니다. 루트에는 ESLint 설정이 없으므로 플러그인은 타입 검사, 빌드, 테스트를 통과해야 합니다. `src/`의 린트는 런처에만 적용됩니다.

### 플러그인만 수정하는 경우

v0.1.18은 새 런처 빌드 35를 포함합니다. 이후 플러그인만 바꿀 때 기존 런처 ZIP을 재사용하려면 배포 ZIP에서 `decky-poe-launcher/bin/launcher.zip`을 꺼내 저장소의 `bin/launcher.zip`에 두세요. [런처 해시](bin/release.json)와 일치하는지 확인한 뒤 플러그인 빌드 및 검사 후 `python scripts/package.py --reuse-payload`를 실행합니다. `launcher_updater.py`처럼 런처 ZIP에도 들어가는 파일을 바꿨다면 검사에서 중단되므로 3~4단계로 런처를 다시 빌드하세요. 이 명령은 같은 이름의 설치 ZIP과 업데이트 정보를 교체합니다. 아래 3~4단계는 런처도 빌드할 때 사용하세요.

### 3. 런처 빌드

직접 빌드할 때 Discord 전송을 사용하려면 [제보 중계 서버 설정](report-relay/README.md)을 참고해 **빌드 전에** 같은 PowerShell 세션에서 `POE_REPORT_RELAY`를 설정하세요. 설정하지 않으면 보고서를 복사할 수 있지만 Discord 전송은 비활성화됩니다. 웹후크 비밀값은 런처에 넣지 마세요.

```powershell
Set-Location launcher-source
npm ci
npm run typecheck
npm run lint
npm test -- --run
npm run build:check
npm run package -- --win --dir --x64 --publish never --config.win.signAndEditExecutable=false --config.directories.output=../.verification/build
Set-Location ..
```

`npm run typecheck`는 소스와 Vite·Vitest 설정을 함께 검사합니다. 기본 테스트는 실제 웹사이트에 접속하지 않습니다. 공식 홈페이지 연결까지 확인하려면 `npm run test:live`를 따로 실행하세요.

출력은 `.verification/build/win-unpacked/`입니다. [Electron 패키지 설정](launcher-source/electron-builder.json5)은 런처와 함께 상위 폴더의 실행 도우미와 업데이터를 포함합니다.

### 4. 설치 파일과 업데이트 파일 만들기

**주의** [패키징 스크립트](scripts/package.py)는 같은 이름의 로컬 설치 ZIP과 `bin/`의 배포 파일을 교체합니다. 내려받은 원본을 유지하려면 1단계에서 복원한 뒤 다른 폴더에 보관하세요. 아래 명령은 GitHub에 게시하지 않습니다.

```powershell
python scripts/package.py .verification/build/win-unpacked
```

| 결과물 | 용도 |
| --- | --- |
| `../Decky-POE-Launcher-v0.1.18.zip` | Decky Loader에서 설치할 플러그인과 런처 묶음 |
| `bin/launcher.zip` | GitHub 릴리스의 `POE-Launcher-runtime-v0.1.18.zip` |
| `bin/launcher-update.json` | 자동 업데이트용 정보 |
| `bin/release.json` | 설치 ZIP 안에 포함하는 런처 버전·기능·해시 정보 |

패키징할 때 [실행 파일 검사](scripts/launcher_layout.py)를 통과한 무서명 Electron 실행 파일만 4 KiB 경계에 맞춥니다. 원본 빌드 폴더와 게임 실행 파일은 유지합니다. Electron 버전이 달라지면 실행 파일을 그대로 포함할 수 있으므로 Wine에서 메모리 공유 여부를 다시 확인하세요. `--reuse-payload`는 기존 런타임 ZIP을 사용하므로 새 런처 빌드에는 쓰지 마세요.

## 배포 전 확인

- 플러그인 버전은 루트 `package.json`, 런처 버전은 `launcher-source/package.json`과 `release-config.json`에서 확인합니다. 새 런처를 배포하려면 빌드 번호를 올려야 기존 사용자가 업데이트를 받을 수 있습니다.
- [배포 스크립트](scripts/publish.py)는 [릴리스 설명](RELEASE_NOTES.md)과 설치 ZIP, 런타임 ZIP, `launcher-update.json`을 사용합니다. 자동 업데이트에는 세 파일 중 런타임 ZIP과 업데이트 정보가 모두 필요합니다.
- 설치 ZIP의 파일 목록과 해시, 이전 버전에서의 업데이트와 사용자 데이터 보존, Steam에서 게임 실행 및 종료 후 복귀를 확인하세요. 실제 확인한 범위는 [검증 기록](VERIFICATION.md)에 남깁니다.

## 출처 및 라이선스

- [NERDHEAD-lab의 원본](https://github.com/NERDHEAD-lab/POE2-unofficial-launcher)과 [psp3322의 Steam Deck 포크](https://github.com/psp3322/POE2-unofficial-launcher-for-steamdeck) `v1.4.2-sd.19`를 기반으로 합니다.
- [런처 원 라이선스](launcher-source/LICENSE)는 AGPL-3.0, [Decky 플러그인](LICENSE)은 MIT입니다. Steam 라이브러리 등록 흐름은 [Decky Web Games](https://github.com/sunim87/decky-web-games)를 참고했습니다.
- FSR 업스케일러는 SDK 2.4 기반 FSR 4.1.2 INT8 Lite 시험 파일입니다. [포함된 라이선스 문서](launcher-source/src/main/assets/fsr-lite/Licenses)를 확인하세요.
