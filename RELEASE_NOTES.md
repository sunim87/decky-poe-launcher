**Decky POE Launcher v0.1.17 · 시세 조회 옵션 누락과 단축키 연결 수정**

[Decky 설치 ZIP 다운로드](https://github.com/sunim87/decky-poe-launcher/releases/download/v0.1.17/Decky-POE-Launcher-v0.1.17.zip) · [사용 안내](https://github.com/sunim87/decky-poe-launcher/tree/v0.1.17#poe2-한글-시세-조회) · [검증 기록](https://github.com/sunim87/decky-poe-launcher/blob/v0.1.17/VERIFICATION.md)

### 기존 사용자 업데이트 방법

**이번 수정은 Decky 플러그인을 업데이트해야 적용됩니다.** 게임과 런처를 삭제할 필요는 없습니다.

1. 게임과 Steam의 **POE2 Launcher**를 모두 종료합니다.
2. 위의 **Decky-POE-Launcher-v0.1.17.zip**을 압축을 풀지 않고 Decky Loader의 ZIP 설치 기능으로 덮어 설치합니다.

런처는 **1.4.2-sd.49 · 빌드 33**을 그대로 사용합니다. `POE-Launcher-runtime-v0.1.17.zip`과 `launcher-update.json`은 자동 업데이트용입니다.

### 달라진 점

- 공격 속도, 정확도, 치명타 확률, 정신력, 방어도·회피·에너지 보호막, 모든 능력치 옵션이 시세 검색 조건에서 빠지던 문제를 수정했습니다. 방어 관련 옵션은 목록에 표시하되 처음에는 선택하지 않습니다.
- 수치가 있는데 읽지 못한 장비·주얼 옵션을 조회창에 표시합니다.
- 컨트롤러 연결이 끊겼다 돌아오면 시세 조회 단축키를 자동으로 다시 연결합니다. 그동안은 Steam 입력을 사용합니다.

### 제한 사항

시세 조회는 한글 POE2용입니다. 일부 아이템과 옵션은 인식되지 않을 수 있습니다. 표시 가격은 검색 결과 중 낮은 호가 최대 10건을 기준으로 하며 실제 거래가와 다를 수 있습니다.
