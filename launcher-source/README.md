# Decky POE Launcher의 런처 소스

이 폴더는 **Decky POE Launcher v0.1.18**에 포함된 Windows용 Electron 런처 **1.4.2-sd.51**(빌드 35)의 소스입니다. SteamOS에서 Proton으로 실행되며, Decky 플러그인은 상위 폴더에 있습니다.

**[Decky 설치 ZIP](https://github.com/sunim87/decky-poe-launcher/releases/download/v0.1.18/Decky-POE-Launcher-v0.1.18.zip)** · [설치와 사용 방법](../README.md) · [소스 빌드](../SOURCE.md) · [이슈 등록](https://github.com/sunim87/decky-poe-launcher/issues)

## 설치와 실행

1. Decky Loader의 ZIP 설치 기능에서 **Decky-POE-Launcher-v0.1.18.zip**을 선택합니다.
2. **Decky POE Launcher → 런처 관리 → 런처 설치**를 누릅니다. 이미 설치한 경우 **런처 설치/복구**로 바로가기를 갱신할 수 있습니다.
3. Steam의 **POE2 Launcher**에서 POE1 또는 POE2를 선택합니다. 런처 EXE를 별도로 등록할 필요가 없습니다.

## POE2 한글 시세 조회

시세 조회는 [Decky 플러그인 v0.1.18](../README.md#poe2-한글-시세-조회)에서 작동합니다. 게임 중 Electron 런처가 종료돼도 L5로 조회할 수 있습니다. 탭이 보이지 않으면 [플러그인 업데이트 방법](../README.md#기존-사용자-업데이트)을 확인하세요.

## 주요 동작

- 카카오 계정을 확인한 뒤 **설정 → 계정 → 보안센터 열기**에서 지정 PC를 등록할 수 있습니다. 공식 스타터는 런처와 같은 Proton 환경에 설치합니다. 런처의 자동 진행 설정과 카카오의 추가 본인인증은 [지정 PC 안내](../README.md#카카오-지정-pc-등록)를 참고하세요.
- 카카오 게임의 MAKO·LSFG-VK 설정은 해당 Decky 플러그인의 **POE2 Launcher** 프로필에서 관리합니다. FSR 4.1.2 INT8 Lite는 카카오 POE2에서 선택할 수 있습니다.
- 게임 실행이 확인되면 조건에 따라 Electron을 종료하고 게임만 종료했을 때 런처를 복원합니다. **버그 제보**에서 게임별 최근 실행 기록을 확인할 수 있습니다.
- Steam 바로가기와 런처 자동 업데이트는 상위 폴더의 [설치 관리자](../manager.py)와 [업데이터](../launcher_updater.py)가 담당합니다. [검증 기록](../VERIFICATION.md)에서 버전별 테스트 범위를 확인할 수 있습니다.

## 원본과 라이선스

[NERDHEAD-lab의 원본 런처](https://github.com/NERDHEAD-lab/POE2-unofficial-launcher)와 [psp3322의 Steam Deck 포크](https://github.com/psp3322/POE2-unofficial-launcher-for-steamdeck)를 바탕으로 수정했습니다. 카카오 직접 실행 방식은 Dr.Sashimi님의 poe2-kakao-launcher와 [psp3322의 poe1-kakao-launcher](https://github.com/psp3322/poe1-kakao-launcher)를 참고했습니다.

이 런처에는 [AGPL-3.0](LICENSE), 상위 Decky 플러그인에는 [MIT](../LICENSE)가 적용됩니다. 카카오게임즈 및 Grinding Gear Games의 공식 제품이 아닙니다.
