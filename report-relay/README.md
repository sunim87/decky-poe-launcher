# 디스코드 버그 제보 연결

Discord 서버에서 운영진 전용 비공개 채널을 만들고 채널 설정 → 연동 → 웹후크에서 새 웹후크 URL을 복사합니다. 채팅, 코드, 저장소에 URL을 넣지 마세요.

이 폴더에서 아래 명령을 실행합니다. Cloudflare 계정의 무료 플랜과 사용량을 확인하세요.

    npx wrangler login
    npx wrangler deploy
    npx wrangler secret put DISCORD_WEBHOOK

마지막 명령의 입력 프롬프트에만 웹후크 URL을 붙여 넣습니다. 비밀값을 설정하기 전에는 서버가 요청을 거부합니다.

PowerShell에서 YOUR-SUBDOMAIN을 실제 배포 주소에 맞게 바꾸고 런처를 빌드합니다.

    Set-Location ../launcher-source
    $env:POE_REPORT_RELAY = "https://decky-poe-reports.YOUR-SUBDOMAIN.workers.dev/report"
    npm.cmd run build:check

빌드 결과를 런처 패키지에 반영합니다. 공개 중계 주소만 포함되며 미설정 빌드에서는 보고서 복사만 가능합니다.
개인정보가 없는 테스트 문구를 입력하고 취소 시 메시지가 없는지, 동의 시 파일 1개가 도착하는지 확인하세요.

## 운영

런처는 게임·실행 스크립트·OptiScaler·런처 로그의 오류 및 주변 줄과 실행 환경을 수집하고 민감한 내용을 가립니다. 전송 전 미리보기와 입력한 증상을 확인하세요. 중계 서버는 보고서를 별도로 저장하지 않고 Discord에 전달합니다. Discord 채널에서 열람 권한과 삭제 주기를 관리하세요.
공개 주소라 외부 요청을 완전히 막을 수 없습니다. IP 기준 60초당 3건으로 제한하며 전역 한도는 아닙니다. IP를 Discord 메시지에 포함하지 않습니다. 오남용 시 웹후크를 삭제하고 중계 서버를 비활성화하세요.
