# ExileDeck 베타 작업 지침

- `beta/exiledeck`에서 작업합니다. 정식판 `main`은 별도로 관리합니다.
- 수정과 테스트 결과는 현재 작업 공간에 보관합니다. 사용자가 해당 변경을 GitHub에 올려 달라고 명시한 경우에만 요청한 범위로 반영합니다. 이전 업로드 요청은 이후 변경에 적용하지 않습니다. 푸시, PR 생성, 병합, 태그 및 릴리스 배포를 자동화하지 않습니다.
- 게임 중 기존 CPU·메모리 최적화, Electron 완전 종료, 게임 종료 후 런처 복귀와 버그 제보를 유지합니다. 상시 폴링과 무제한 캐시를 추가하지 않습니다.
- 시세 조회 변경 후 저장소 루트에서 `python3 -B -m unittest discover -s tests -p 'test_exile*.py'`를 실행합니다. 화면이나 단축키를 변경하면 `npm run typecheck`, `npm run build`, `node --test tests/exileHotkey.cjs tests/exileOverlay.cjs`도 실행합니다. 모의 테스트와 실기기 측정을 구분해 보고합니다.
