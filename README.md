# Decky POE Launcher v0.1.7

[설치 ZIP 다운로드](https://github.com/sunim87/decky-poe-launcher/releases/download/v0.1.7/Decky-POE-Launcher-v0.1.7.zip) · [v0.1.7 변경 내역](https://github.com/sunim87/decky-poe-launcher/releases/tag/v0.1.7) · [버그 제보](https://github.com/sunim87/decky-poe-launcher/issues)

스팀덱에서 POE1·POE2를 실행할 수 있도록 비공식 런처를 설치하고 Steam 게이밍 모드의 비 Steam 라이브러리에 등록합니다.

**v0.1.7에는 런처 1.4.2-sd.39(빌드 23)가 포함됩니다.** POE1·POE2의 버그 제보에서 게임 시작이 멈춘 단계와 접속 해제 사유를 확인할 수 있습니다. Proton 10.0-4b에서 그래픽 캐시 접근이 거부될 때 파일 캐시로 전환하는 조건을 개선했습니다.

기존 사용자는 Steam에서 **POE2 Launcher**를 실행하면 런처 업데이트를 받을 수 있습니다. 신규 설치나 Decky 플러그인 업데이트에는 **Decky-POE-Launcher-v0.1.7.zip**을 사용하세요.

## 사용법

1. 릴리스에서 **`Decky-POE-Launcher-*.zip`**을 받아 Decky 개발자 설정의 ZIP 설치를 선택합니다. `POE-Launcher-runtime-*.zip`과 `launcher-update.json`은 런처 자동 업데이트용이므로 Decky에 설치하지 마세요.
2. 플러그인의 **런처 설치**를 누릅니다. **Proton 10.0**, **Steam Linux Runtime 3.0 (sniper)**이 없으면 Steam으로 함께 설치하고, 완료 후 런처 설치와 라이브러리 등록을 이어갑니다.
3. 라이브러리의 **POE2 Launcher**에서 실행합니다.
4. 제거할 때 게임과 런처를 모두 종료하고 **런처 및 라이브러리 제거**를 누릅니다.

설치 후 Steam 라이브러리에 `bash`만 표시되면 게임과 런처를 종료한 뒤 **POE Launcher → 런처 설치/복구**를 누르세요. 설치가 중단된 기록과 런처 전용 시작 위치가 일치하면 해당 바로가기를 복구합니다. 출처를 확인할 수 없는 다른 `bash` 항목은 그대로 두세요.

설치에는 현재 수정본 런처와 런처 전용 자동 업데이트 지원이 포함됩니다. 업데이트 대상은 이 저장소의 런처 파일이며, Decky 플러그인 자체를 자동 교체하지 않습니다.

이미 설치된 필수 도구는 재설치하지 않으며, 다른 Steam 라이브러리에 설치된 도구도 인식합니다. 설치 중에는 Steam을 온라인 상태로 두고 다운로드를 재개해 주세요. Steam이 이용약관을 표시하면 해당 창에서 확인하면 됩니다. 런처 제거 시 공유 도구인 Proton과 Steam Linux Runtime은 유지합니다.

리전고2의 Bazzite 45에서도 새 Proton 환경 생성과 Steam 라이브러리 바로가기를 통한 런처 실행을 확인했습니다. 신규 설치에서 `compatdata/pfx.lock` 오류로 종료되던 문제를 수정했으며, 이전 설치분은 이 ZIP을 덮어 설치한 뒤 **런처 설치/복구**를 누르면 적용됩니다. 2026-11-08에는 FSR OFF·MAKO ON으로 게임 실행·지역 진입·플레이와 사용자 체감 개선도 확인했습니다. 게임 전체 신규 다운로드 과정은 별도 검증 대상입니다.

## 포함 내용

- 게임 실행이 확인되면 런처 화면을 메모리에서 해제하고 게임 종료 후 복원
- Proton 10.0-4b에서 특정 LMDB 초기화 문제가 감지되면 기존 그래픽 캐시를 보존하고 파일 캐시 방식(`--no-lmdb`) 사용
- 런처 자체 자동 업데이트: 새 버전 확인·다운로드·안전한 적용
- 홈페이지 변경 및 설치 감지 수정, 카카오 직접 실행
- 홈페이지/거래소 모양의 LSFG-VK·MAKO 상호 배타 토글
- OptiScaler 0.9.5 + FSR 4.1.2 INT8 Lite 설치/해제
- FSR 파일 변경 중 게임 시작 잠금, 완료 후 자동 활성화 및 백엔드 동시 실행 차단
- 카카오 실행 토큰 수신 후 로컬 파일 준비 단계의 잘못된 자동화 지연 경고 방지
- 게임만 종료한 후 같은 런처에서 다시 시작하는 문제 수정
- Steam 바로가기, 세로/가로 표지·배경·로고·아이콘 자동 등록과 제거

LSFG-VK·MAKO는 해당 Vulkan 레이어와 원래 설정이 설치되어 있어야 합니다. 이 플러그인은 두 레이어 자체를 설치하지 않습니다. FSR Lite는 실기기에서 검증했던 시험 DLL을 포함합니다.

### LSFG-VK·MAKO 버전과 적용 설정

2026-11-07 스팀덱에서 확인한 구성입니다. 아래 Decky 플러그인은 별도 설치 항목이며, 런처 설치 ZIP에 포함된 버전을 뜻하지 않습니다.

| 항목 | LSFG-VK | MAKO |
|---|---|---|
| 검증한 Decky 플러그인 버전 | Decky LSFG-VK **0.14.4** | MAKO **4.6.0** |
| 런타임/설정 형식 | LSFG-VK 레이어 **2.0.0**, TOML `version = 2` | MAKO Renderer, TOML `version = 2` |
| 프레임 생성 배율 | 기본 **2배**, 런처 설정에서 2/3/4배 선택 | 같은 배율 설정 사용 |
| 성능 모드 | `performance_mode = true` | `performance_mode = true` |
| 흐름 해상도 비율 | `flow_scale = 0.65` | `flow_scale = 0.65` |
| FP16 | 기존 전역 설정 유지, 검증 기기는 `allow_fp16 = true` | 기존 전역 설정 유지, 검증 기기는 `allow_fp16 = true` |
| 추가 설정 | `preserve_swapchain_image_count = true` | `scaling_enabled = false`, `adaptive = false`, `pacing = "none"` |

- 두 버튼은 상호 배타적으로 동작합니다. 하나를 ON으로 선택하면 다른 엔진은 OFF가 되며, 둘 다 OFF도 가능합니다. 변경 사항은 다음 게임 실행에 적용됩니다.
- 게임 실행 때 기존 `~/.config/lsfg-vk/conf.toml` 또는 `~/.config/mako-render/conf.toml`을 복사해 **POE Launcher Frame Generation** 전용 프로필을 추가합니다. 기존 전역 설정 파일은 덮어쓰지 않습니다.
- FP16은 복사한 전역 설정을 따릅니다. 다른 기기에서 자동으로 FP16을 켜는 설정은 아닙니다.
- MAKO 선택 시 `frame_generation_provisioned = true`, `frame_generation_enabled = true`를 적용하고 공간 업스케일링은 끕니다. 실행 환경의 HDR 노출 보정과 Steam Vulkan 오버레이도 비활성화합니다.
- 카카오 POE1·POE2에서 MAKO를 켜면 선택한 게임의 렌더러를 **DirectX 12**로 변경합니다. MAKO가 켜져 있으면 게임을 시작할 때도 다시 확인합니다. POE1은 MAKO 프로필에 스왑체인 이미지 수 호환 옵션을 추가하지 않습니다. POE2는 FSR Lite를 꺼도 MAKO를 사용하는 동안 DirectX 12를 유지합니다. MAKO를 끄면 이전 렌더러로 자동 복원되지 않으며 게임에서 변경할 수 있습니다.
- MAKO Renderer 5.5용 프로필은 내장 MAKO FG를 Performance 모드로 실행합니다. 실험 기능인 Anti-Lag는 Proton에서 DXVK와 VKD3D-Proton의 프레임 대기열을 줄이는 설정을 적용하며, 이미 지정한 DXVK·VKD3D 옵션을 우선합니다. [MAKO 5.5 설정 문서](https://github.com/eugeniosegala/MAKO/blob/render-v5.5.0/engine/docs/CONFIGURATION-REFERENCE.md#anti-lag)
- Lossless Scaling DLL 경로는 LSFG-VK와 구형 MAKO가 참조합니다. MAKO 5.5의 내장 모델은 Renderer 설치에 포함됩니다.

MAKO 전용 프로필에는 스팀덱(Valve Jupiter/Galileo)의 `target_fps = 90`, 그 외 기기의 `target_fps = 144`를 기록합니다. 고정 배율 모드에서는 목표 FPS만으로 원본 프레임이 제한되지 않으므로, 스팀덱 이외 기기는 `base_fps_cap`도 144 ÷ 배율로 설정합니다: 2배 72FPS, 3배 48FPS, 4배 36FPS. 스팀덱에는 이 원본 제한을 추가하지 않습니다. 기기 정보를 읽지 못하면 스팀덱 이외 기기로 처리합니다.

스팀덱 이외 기기에서 FSR Lite OFF·MAKO ON으로 실행하면 `swapchain_image_count_compatibility = true`를 적용합니다. 리전고2에서 이 조합의 초기 종료를 피하고 정상 플레이한 설정입니다. 실기기 체감 검증은 2배 설정으로 진행했으며, 3/4배 설정은 프로필 생성 테스트로 확인했습니다. 모니터 주사율이나 다른 기기의 성능을 자동으로 측정해 맞추는 기능은 아닙니다.

## FSR 4.1.2 설정

카카오 POE2에서 **FSR을 켤 때마다** 현재 런처의 OptiScaler 기본값을 적용합니다. FSR을 켠 채로 런처를 업데이트하면 다음 POE2 실행 전에 새 설정을 한 번 적용합니다. 이때 OptiScaler에서 직접 변경한 설정은 초기화됩니다. 같은 버전에서 FSR을 계속 켜 두고 게임만 다시 실행하면 변경한 설정을 유지합니다.

FSR을 끄면 설치 전의 `dxgi.dll`과 `OptiScaler.ini`를 복원합니다. 원래 없던 파일은 제거합니다. MAKO가 켜져 있으면 DirectX 12를 유지합니다.

## 패치와 버그 제보

같은 런처에서 두 게임을 번갈아 실행해도 POE1·POE2와 서비스 채널별로 최근 실행 1회를 구분합니다. 게임을 종료한 뒤 런처를 닫기 전에 해당 게임과 서비스 채널을 선택하고 **버그 제보**를 여세요. 게임 시작 시각과 MAKO 초기화 기록, 런처 오류, 실행 도우미 종료 코드를 확인할 수 있습니다.

**접속 진단**에 이번 실행의 비정상 접속 해제 시각과 게임 로그에서 확인한 사유를 최근 순으로 최대 3줄까지 표시합니다. 같은 사유가 연속으로 발생하면 횟수를 합칩니다. 인식한 한글·영문 오류 문구만 남기고 나머지는 `[…]`로 가립니다. 로그에 구체적인 사유가 없으면 원인을 추정하지 않습니다.

POE1·POE2는 실행 전에 기본 그래픽 캐시의 상태를 확인합니다. 한쪽에 알려진 LMDB 초기화 문제가 있고 다른 쪽은 비어 있거나 열 수 없는 경우에도 파일 캐시를 사용합니다. 판정이 불확실하면 해당 게임과 서비스의 최근 로그 끝부분(최대 256 KiB)에서 두 캐시의 접근 거부 또는 파일 캐시 사용 기록을 확인합니다. 정상적으로 커진 데이터베이스는 그대로 둡니다. `POE_LMDB_MODE=native`로 자동 전환을 해제할 수 있습니다.

카카오 POE2에서 패치가 필요한 경우 OptiScaler를 일시적으로 제외하고 패치 완료 후 다음 정상 실행에서 다시 적용합니다. 게임이나 임시 폴더에 쓰지 못하면 저장 공간과 권한을 확인해 주세요.

런처의 **버그 제보**에서 실행 환경, 설치·패치 실패 단계, 게임 종료 기록, 오류와 주변 로그를 확인할 수 있습니다. 그래픽 캐시 접근 거부와 패치 파일 권한 문제를 구분합니다. OptiScaler의 상세 로그가 필요하면 다음 POE2 실행 1회에 **상세 로그(Debug)**를 선택하고 문제를 재현한 뒤 제보 화면을 다시 열어 주세요.

게임 시작 전에 문제가 생기면 같은 런처에서 해당 게임을 선택하고 **버그 제보**를 열어 주세요. **실행 준비**에 마지막으로 확인한 두 단계와 시각이 표시됩니다. 카카오 로그인 대기, 시작 버튼 시간 초과, 설치 경로 조회, 저장소 검사, 그래픽 설정, 프로세스 시작 등을 구분합니다. 실제 오류에서 확인한 코드와 문구를 먼저 표시하고, 백그라운드 버전 조회 경고는 별도로 표시합니다. 런처 오류에 포함된 URL, 계정 정보, 실행 인자와 경로는 제외하고 인식한 진단 문구와 파일명만 남깁니다. 같은 게임과 서비스로 다시 실행하면 새 기록으로 바뀝니다.

개인정보 마스킹 후에도 남은 정보가 없는지 미리보기와 증상 입력란을 확인해 주세요. **동의하고 전송**을 선택하면 중계 서버를 거쳐 개발자 Discord 채널에 저장됩니다. 직접 빌드할 때는 [중계 서버 설정](report-relay/README.md)을 참고하세요.

## 런처 자동 업데이트

런처 시작 시 이 저장소의 최신 릴리스에서 런처 전용 정보를 확인합니다. 새 버전이면 자동 다운로드하고 SHA-256을 검증한 뒤 런처 프로그램 폴더만 교체합니다. 실행 중 새 버전을 발견하면 다운로드를 준비하고, 업데이트 후 재시작 또는 다음 런처 실행 때 적용합니다. 게임이 켜져 있을 때는 적용을 차단합니다.

네트워크/검증 실패 시 기존 런처를 실행하며, 교체 중단 시 이전 런처를 복구합니다. 게임 파일·설정·라이브러리·이미지와 Decky 플러그인은 업데이트 대상으로 삼지 않습니다. 구버전 플러그인의 설치/복구로 최신 런처를 덮어쓰지 않도록 보호합니다.

처음 자동 업데이트 지원을 설치할 때는 이번 ZIP으로 한 번 설치/복구해야 합니다. 이후에는 매번 Decky 플러그인을 재설치할 필요가 없습니다.

실제 스팀덱에서 GitHub 다운로드와 ‘재시작하여 설치’로 `1.4.2-sd.21` 적용을 확인했습니다. 최신 버전의 중복 다운로드 방지와 기존 게임 데이터 보존도 확인했습니다. 통합 이전 설치 파일로 복구하면 자동 업데이트 지원이 사라질 수 있으므로, 복구할 때는 현재 릴리스의 설치 ZIP을 사용하세요.

배포자는 빌드 번호를 올리고 `scripts/package.py`와 `scripts/publish.py release`로 릴리스를 만들면 런처 ZIP과 `launcher-update.json`이 함께 올라갑니다. 플러그인 ZIP만 수동 업로드하면 런처 업데이트 정보가 생성되지 않습니다.

## 파일과 제거 범위

런처: `~/Applications/POE2-Launcher/launcher/`.

공유 Proton 환경: `~/Applications/POE2-Launcher/compatdata/`.

제거는 관리한 런처, 실행 스크립트, 라이브러리 바로가기와 이미지에 한정합니다. **POE1/POE2 게임, 계정 설정, 저장 데이터와 Proton 환경은 보존합니다.** 기존 런처 등록을 설치/복구로 가져온 경우 이전 Windows 런처 프로그램 폴더도 제거하며 게임 폴더는 건드리지 않습니다. 플러그인 ZIP만 Decky에서 지우는 동작은 런처 제거 버튼과 다릅니다.

설치/이미지 등록이 중간에 실패하면 설치/복구로 다시 시도할 수 있습니다. Steam 라이브러리 저장을 기다리라는 메시지는 잠시 후 제거를 재시도하면 됩니다.

이미지는 기존 런처의 POE2 이미지에서 구성하고 PNG 색상 압축을 적용했습니다. 이미지 권리는 원 권리자에게 있습니다. Steam API 등록 방식은 기존 Decky Web Games 작업을 참고했습니다.

## 개발

`npm install`, `npm run typecheck`, `npm run build`.

`python -m unittest discover -s tests`.

`launcher-source/`는 수정 런처의 소스입니다. 런처의 원 라이선스는 해당 폴더의 `LICENSE`에 있습니다. 플러그인 자체는 MIT 라이선스입니다.

런처 빌드용 외부 DLL을 복구하려면 릴리스 설치 ZIP을 받은 뒤 `python scripts/restore_assets.py Decky-POE-Launcher-v0.1.0.zip`을 실행합니다. 이어 `launcher-source/`에서 `npm ci`, `npm run build:check` 후 electron-builder로 Windows 폴더 패키지를 만듭니다. 배포 폴더를 `python scripts/package.py <win-unpacked 경로>`로 전달합니다.

패키징 과정에서 검증한 무서명 Electron 실행 파일만 4KiB 경계에 맞춰 Wine에서 코드 페이지를 공유할 수 있게 합니다. 원본 빌드 폴더와 게임 실행 파일은 그대로 유지됩니다. Electron 빌드가 달라지면 기본 파일이 그대로 들어가므로 `scripts/launcher_layout.py`의 대상과 실제 메모리 공유 여부를 다시 확인하세요. `--reuse-payload`는 기존 ZIP을 재사용하므로 새 배치를 적용하지 않습니다.

버그 제보: https://github.com/sunim87/decky-poe-launcher/issues
