**Decky 플러그인 v0.1.15 · 런처 1.4.2-sd.49 · 빌드 33**

[Decky 설치 ZIP 다운로드](https://github.com/sunim87/decky-poe-launcher/releases/download/v0.1.15/Decky-POE-Launcher-v0.1.15.zip) · [전체 사용 안내](https://github.com/sunim87/decky-poe-launcher#readme) · [검증 내역](https://github.com/sunim87/decky-poe-launcher/blob/main/VERIFICATION.md)

### 기존 사용자 업데이트 방법

**게임과 런처를 삭제할 필요가 없습니다.** Steam에서 **POE2 Launcher**를 열고 업데이트 안내에 따라 재시작하세요. **1.4.2-sd.49**가 표시되면 카카오 로그인과 지정 PC 관련 수정이 적용된 상태입니다.

런처 자동 업데이트로는 Decky 플러그인이 교체되지 않습니다. **플러그인의 설치·복구·제거 개선까지 적용**하거나 자동 업데이트를 지원하지 않는 구버전을 사용 중이라면 다음 순서로 진행하세요.

1. 게임과 Steam의 **POE2 Launcher**를 모두 종료합니다.
2. Decky Loader의 ZIP 설치 기능에서 **Decky-POE-Launcher-v0.1.15.zip**을 선택해 기존 플러그인에 덮어 설치합니다.
3. **Decky POE Launcher → 런처 설치/복구**를 누릅니다. **런처 설치**만 보이면 해당 버튼을 누르세요. 기존 게임 파일과 Proton 환경은 유지됩니다.

### 처음 설치하는 경우

위 설치 ZIP을 Decky에 설치하고 **런처 설치**를 누르세요. 필수 도구 설치와 라이브러리 등록이 끝나면 Steam의 **POE2 Launcher**에서 POE1과 POE2를 선택할 수 있습니다.

`POE-Launcher-runtime-v0.1.15.zip`과 `launcher-update.json`은 자동 업데이트 전용입니다. GitHub의 `Source code` 압축 파일도 Decky 설치용이 아닙니다.

### 카카오 보안센터와 지정 PC

- 런처 **설정 → 계정**에서 카카오 계정 확인이 끝나면 **보안센터 열기**를 눌러 현재 기기를 지정 PC로 등록할 수 있습니다.
- 지정 PC 등록이나 확인을 마치고 자동 진행이 저장되면 같은 기기의 같은 Proton 환경에서 다음부터 런처의 공식 스타터 실행 확인을 생략합니다. 런처를 다시 켜거나 로그아웃해도 유지되며 **해당 기기의 모든 카카오 계정에 적용됩니다.**
- 카카오가 추가로 요청하는 본인인증은 직접 진행해야 합니다. 공용 기기에서는 **설정 → 계정 → 지정 PC 확인 자동 진행 → 자동 진행 해제**를 누르세요. 다음 확인 때 다시 묻고, 보안센터의 지정 PC 등록은 유지됩니다.
- Proton 환경에 지정 PC 확인용 PC 식별값이 없을 때만 생성합니다. 게임 실행 시 남은 보안센터 창을 정리합니다.

### 카카오 로그인과 게임 실행

- POE1에서 로그인 후 게임이 시작되지 않고 대기 화면으로 돌아오는 문제를 수정했습니다. 작은 화면에서 게임 시작 버튼이 가려지는 경우도 개선했습니다.
- 재로그인할 때마다 공식 홈페이지에서 새로 로그인을 시작해 서버 통신 오류를 줄였습니다. 로그인 직후 계정 확인 시간이 초과되면 자동으로 한 번 더 확인합니다.

### 설치와 제거

- POE1·POE2 설치 경로 충돌을 해결한 뒤 설치 상태를 다시 확인해 중복 설치를 방지합니다.
- Decky에서 설치·복구·제거 결과와 Steam 라이브러리 등록 상태가 일치하는지 확인한 뒤 완료를 표시합니다. 다른 Steam 계정이 사용하는 공유 파일을 보호합니다.
- DeckyHub에서 플러그인의 출처를 확인할 수 있도록 GitHub 저장소 주소를 문자열로 표기했습니다.

카카오 보안센터와 지정 PC 기능에 기여해 주신 [PR #2](https://github.com/sunim87/decky-poe-launcher/pull/2) 작성자분과 POE1 실행 문제를 해결하는 데 도움을 주신 [PR #3](https://github.com/sunim87/decky-poe-launcher/pull/3) 작성자분께 감사드립니다.
