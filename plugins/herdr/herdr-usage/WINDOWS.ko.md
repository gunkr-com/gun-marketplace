# Windows 지원

[English](WINDOWS.md) · **한국어**

Herdr를 한 번 연 뒤 Node.js 22 이상으로 같은 설치기를 실행합니다.

```powershell
node install.mjs --no-activate
```

설치기는 `HERDR_APP_HOME`을 지정하지 않으면 `%USERPROFILE%/.config/herdr-app`에
설치합니다. 수집기, mod 두 개, 별도의 `gun-usage` 레이아웃을 추가합니다. Herdr에
들어 있는 `main` 레이아웃은 그대로 두고, 각 CLI의 원래 statusLine 키를
`usage/state/<cli>-statusline.orig.json`에 저장합니다.

네이티브로 설치한 Codex와 표준 npm으로 설치한 Codex는 자동으로 찾습니다. 다른
위치에 있으면 설치하기 전에 `HERDR_USAGE_CODEX`를 `codex.exe`의 절대 경로로
지정하세요. `.cmd`나 `.ps1` 런처는 직접 쓸 수 없습니다. 선택한 경로는
`usage/install.json`에 기록되므로, Codex 설치 위치가 바뀌면 설치기를 다시
실행합니다. CLI가 없어도 설치는 진행됩니다.

Windows에서는 Node.js 래퍼인 `statusline-wrap.mjs`를 씁니다. 원래 명령의 입력
바이트, stdout, stderr, 종료 코드를 그대로 유지하고, 명령이 끝난 뒤 한도 값만
로컬에 수집합니다. 모델에 프롬프트를 보내지 않습니다. 기존 명령이 `bash`로
시작하는데 `PATH`에 없으면, 래퍼가 표준 Program Files 위치의 Git Bash도 찾습니다.

0.1.2부터 Antigravity는 Windows PowerShell의 `-EncodedCommand`로 Node.js 래퍼를
실행합니다. Node.js나 usage 폴더의 경로에 공백, 유니코드 문자, 작은따옴표가 있을 때
agy가 Windows 명령 인자의 따옴표를 잘못 처리하는 오류를 피하기 위해서입니다. 짧은
경로 이름(short path)이나 특정 컴퓨터에만 맞는 경로는 필요 없습니다. Claude의 실행
방식은 바뀌지 않았습니다. `node install.mjs --no-activate`로 업데이트하면 저장된 원래
statusline과 수집한 한도 값을 유지하면서 이전 agy 실행 명령을 고칩니다. 이미 실행
중인 agy 세션은 다시 시작해야 새 명령을 불러옵니다.

Herdr 사용량 표시줄이 열려 있는 동안에는 에이전트 터미널을 열거나 모델에 프롬프트를
보내지 않아도 Claude와 Antigravity의 구독 한도를 직접 조회합니다. 표시줄은 1분마다
확인하고, 네트워크 조회는 5분마다 실행합니다(Claude는 15분마다, 수동 새로고침은 최대
1분에 한 번). statusline 수집값은 예비 경로로 쓰며 터미널별 컨텍스트 사용량도 여기서
얻습니다. 조회가 실패하면 마지막 정상값과 그 값을 처음 받은 시각을 유지합니다.

Claude는 `usage/install.json`에 기록된 계정을 쓰고, 기존 OAuth 자격 증명이 만료되면
갱신합니다. Antigravity는 Windows의 로컬 로그인을 씁니다. 로그인이 취소됐다면 해당
CLI에서 다시 로그인하세요. 설정 폴더가 없는 CLI는 건너뜁니다. 별도의 Claude 계정에
래퍼를 적용하려면 설치하거나 업데이트하기 전에 `CLAUDE_CONFIG_DIR`을 그 계정의 로컬
폴더로 지정합니다. 설정 폴더를 바꿔도 자격 증명은 옮겨지지 않습니다.

수집기는 지금 쓰는 컴퓨터의 세션과 자격 증명을 사용합니다. Herdr에서 원격 Mac 터미널을
선택해도 수집 대상이 그 컴퓨터로 바뀌지 않습니다. 설치 폴더, 계정 폴더, 캐시는 Google
Drive처럼 여러 컴퓨터가 공유하는 폴더 밖에 두세요. `herdr-bg-status`는 여전히 macOS
전용이며 이 Windows 지원에 포함되지 않습니다.

## 확인과 되돌리기

```powershell
node status.mjs
herdr-app do layout.switch '{"name":"gun-usage"}'
```

사용량 영역을 클릭하면 상세 팝업이 열립니다. 원래 레이아웃으로 돌아가려면
`herdr-app do layout.switch '{"name":"main"}'`을 실행합니다. `node uninstall.mjs`를
실행하면 저장해 둔 statusLine 키를 되돌리고 패키지를 제거합니다. 따로 직접 고친
statusLine은 그대로 둡니다.

## 검증

```powershell
node --test test/parse.test.mjs test/windows.test.mjs test/claude.test.mjs test/agy.test.mjs test/account-source.test.mjs test/i18n.test.mjs test/poll-interval.test.mjs
```

CI는 Windows에서 합성 데이터로 파서, 표시 언어, 조회 간격, 네이티브 래퍼 테스트를
실행합니다.
`herdr-app`이 설치되어 있으면 격리된 환경에서 설치, 업데이트, 복원을 확인하는 통합
테스트도 실행하고, 설치할 mod 두 개를 함께 검사합니다. 경로에는 공백, 유니코드 문자,
작은따옴표가 들어갑니다. 원래 명령의 바이트, 종료 코드, 수집, 복원을 실제 자격 증명이나
네트워크 없이 확인합니다. Unix 셸을 쓰는 설치기와 래퍼 테스트는 macOS와 Linux에서
실행합니다.

agy 회귀 테스트는 일반적인 Windows 인자 이스케이프로 `cmd.exe /c`를 호출해 이전 실행
오류를 재현합니다. 이어서 큰 stdin과 공백, 유니코드 문자, 작은따옴표, 셸 특수 문자가
들어간 경로로 새 실행 명령을 확인합니다. 이전 실행 명령에서 옮겨 오는 과정과 저장된
명령의 복구도 확인합니다.
