# Discord 버그 제보 중계 서버

**v0.1.18 정식판을 설치한 사용자는 별도 서버를 설정할 필요가 없습니다.** [런처의 버그 제보 안내](../README.md#버그-제보)를 참고하세요. 아래 과정은 직접 빌드한 런처에서 본인의 Discord 채널로 제보를 받으려는 운영자용입니다.

## 중계 서버 배포

1. Discord에 운영진만 열람할 수 있는 비공개 채널을 만듭니다. 채널 설정의 연동 메뉴에서 웹후크를 만들고 URL을 복사합니다.
2. Cloudflare 계정과 사용량을 확인하고, 이 폴더에서 다음 명령을 실행합니다. [배포 설정](wrangler.toml)의 Worker 이름과 요청 한도를 먼저 확인하세요.

```sh
npx wrangler login
npx wrangler deploy
npx wrangler secret put DISCORD_WEBHOOK
```

웹후크 URL은 마지막 명령의 비밀값 입력란에만 붙여 넣습니다. 채팅, 소스 코드, 런처 환경 변수나 저장소에 올리지 마세요. 비밀값이 없으면 서버가 전송 요청을 거부합니다.

## 런처에 연결

[런처 빌드](../SOURCE.md) 전에 같은 PowerShell에서 다음 예시의 주소를 실제 **공개 중계 주소**로 교체하세요. 런처는 소문자 영문·숫자·하이픈으로 구성된 두 이름과 `.workers.dev/report`를 사용하는 HTTPS 주소만 허용합니다.

```powershell
$env:POE_REPORT_RELAY = "https://decky-poe-reports.example.workers.dev/report"
```

`launcher-source`에서 `npm run build:check`를 실행하기 전에 설정해야 합니다. 주소가 빠졌거나 형식이 맞지 않으면 런처에서 보고서 복사만 가능합니다. 빌드 결과를 런처 패키지에 반영하세요.

## 전송 확인과 운영

- [중계 서버 모의 테스트](worker.test.mjs)는 이 폴더에서 `node --test worker.test.mjs`로 실행합니다. 실제 전송을 확인하려면 본인의 테스트 채널에서 개인정보가 없는 문구로 확인하세요.
- 사용자는 런처에서 미리보기를 확인하고 **디스코드 전송 확인 → 동의하고 전송**을 눌러야 합니다. 취소 시 메시지가 없어야 하고 동의 시 `poe-report.txt` 파일 하나가 도착해야 합니다.
- [중계 서버](worker.mjs)는 보고서를 따로 저장하지 않고 Discord로 전달합니다. 전송된 보고서는 Discord 채널에 남으므로 채널 접근 권한과 삭제 주기를 관리하세요.
- 요청 한도는 60초 기준으로 IP별 3건(`REPORT_LIMIT`), 전체 20건(`TOTAL_LIMIT`)입니다. Cloudflare가 접속 지역별로 집계하므로 전 세계 합계를 정확히 보장하지는 않습니다. 한도에 걸리면 `429`와 `Retry-After`로 응답하고 Discord로 전달하지 않습니다. 두 설정 중 하나라도 없으면 `503`으로 응답하므로 기존 서버에는 [배포 설정](wrangler.toml)과 [중계 서버](worker.mjs)를 함께 배포하세요. Discord 메시지에는 IP를 포함하지 않습니다. 오남용 시 웹후크를 삭제하고 중계 서버를 비활성화하세요.
