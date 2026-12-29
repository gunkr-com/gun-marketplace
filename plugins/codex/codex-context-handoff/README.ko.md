# Codex Context Handoff

[English](README.md) · **한국어**

Codex CLI 대화가 컨텍스트 창의 40%를 넘고 할 일이 남아 있으면, 인계 노트를 남기고 같은 Herdr 터미널에서 새 대화를 열어 이어 갑니다. 작업 폴더(worktree)와 그 터미널이 띄운 Herdr 워커는 그대로 유지됩니다. 새 대화는 노트를 읽고 워커를 검토했음을 확인합니다.

이 문서는 0.8.0 기준으로 설치, 설정, 사용법, 주요 제약을 설명합니다. 세부 동작과 버전별 배경은 [영어 README](README.md)에 있으며, 관련 절을 [자세한 참조](#자세한-참조)에 모았습니다. 최근 버전에서 바뀐 점은 [변경 이력](../../../CHANGELOG.md)을 보세요.

## 하는 일

- **턴이 끝날 때 확인합니다.** 컨텍스트 사용량이 기준(기본 40%)을 넘었고 이어 갈 일이 있으면 Codex에게 인계 노트를 요청합니다. 일이 끝났거나, 사용자의 답이나 승인을 기다리거나, 사용자가 세션을 끝내려는 경우에는 평소처럼 마칩니다.
- **같은 터미널에서 새 대화를 엽니다.** 노트를 저장하고 10초 동안 취소할 기회를 준 뒤 `/clear`를 입력하고, 새 대화에 이어서 할 일을 보냅니다. 이전 대화는 `/resume`으로 다시 열 수 있습니다.
- **복원을 확인합니다.** 새 대화는 노트 전체를 읽고 워커를 검토한 뒤 복원 완료를 기록합니다.
- **워커 메시지를 보관합니다.** 전환 중에 도착한 Herdr 워커의 메시지는 인계를 취소하지 않고 노트에 담겨 새 대화로 넘어갑니다.
- **활성 Goal을 옮길 수 있습니다.** 직접 켜야 하는 기능입니다. [Goal이 있는 대화](#goal이-있는-대화)를 보세요.

## 요구 사항

- Codex CLI, Python 3
- Herdr CLI(`hc`). Herdr 0.1.20에 있는 `hc get`의 `turn`, `status_ms` 필드를 사용합니다.
- 영어로 표시되는 Codex CLI 입력창. 터미널 자동화가 영어 화면을 기준으로 동작합니다.

macOS에서 시험했습니다. 버전별로 실제 확인한 범위는 [영어 README](README.md#install-and-enable)에 있습니다.

## 설치

```bash
codex plugin marketplace add gunkr-com/gun-marketplace
codex plugin add codex-context-handoff@gun-marketplace
```

설치한 뒤 [훅 신뢰](#훅-검토와-신뢰)와 [런처 연결](#런처-연결)까지 마쳐야 동작합니다.

### 훅 검토와 신뢰

새 Codex CLI 세션을 열고 `/hooks`에서 이 플러그인의 `Stop`, `PreToolUse`, `PostToolUse`, `UserPromptSubmit` 훅을 검토한 뒤 신뢰합니다. 훅은 내 권한으로 실행되는 코드이므로 먼저 [소스](hooks)를 읽어 보세요.

`~/.codex/plugins/cache/` 아래의 설치본은 직접 고치지 마세요. Codex가 플러그인이 바뀐 것으로 보고 다시 신뢰할 때까지 훅을 건너뛰며, 그러면 인계 노트가 아무 알림 없이 저장되지 않을 수 있습니다.

### 런처 연결

훅은 Codex가 Herdr 터미널의 포그라운드에서 `--no-daemon`과 `CODEX_CONTEXT_HANDOFF=1`로 실행될 때만 동작합니다. 함께 들어 있는 런처 `bin/codex`가 둘을 붙여 줍니다. 이 저장소를 받은 폴더에서 다음과 같이 `PATH`의 실제 `codex`보다 앞에 연결합니다.

```bash
ln -s "$PWD/plugins/codex/codex-context-handoff/bin/codex" ~/.local/bin/codex
hash -r   # zsh와 bash는 이전 codex 경로를 기억하므로 새로 찾게 합니다
```

> [!WARNING]
> 런처는 Herdr 터미널에서 여는 대화형 Codex에 **전체 권한**(`--dangerously-bypass-approvals-and-sandbox`)을 기본으로 붙입니다. 승인 확인과 샌드박스 없이 실행된다는 뜻입니다. 원하지 않으면 `-s`, `-a`, `--approve-for-me`, `-p`처럼 권한을 직접 지정하세요. 그러면 지정한 값을 따르고 이 플래그를 붙이지 않습니다.

런처는 Herdr 터미널 안의 대화형 실행(`codex`, `codex resume`, `codex fork`)에만 관여합니다. `codex exec` 같은 다른 하위 명령과 Herdr 밖의 실행은 실제 `codex`로 그대로 넘깁니다.

런처 없이 쓰려면 Herdr 터미널에서 직접 실행합니다.

```bash
CODEX_CONTEXT_HANDOFF=1 codex --no-daemon
```

### 동작 확인

Herdr 터미널에서 `codex`를 새로 열고 `handoff status`를 입력합니다. `Operational: yes`가 보이면 준비된 것입니다. `Operational: no`이면 뒤에 이유가 나옵니다. 플러그인이 보여 주는 안내는 영어입니다.

```text
Codex Context Handoff: Requested for this chat: on. Operational: yes (threshold 40%, last request used 23.4%). Goal transfer: off.
```

## 사용 예시

평소처럼 작업하면 됩니다. 기준을 넘은 턴이 끝나면 인계가 자동으로 시작됩니다. 직접 조절하려면 아래 문구만 단독으로 입력합니다. 대소문자와 여분의 공백은 상관없지만, 따옴표나 다른 말을 붙이면 일반 프롬프트로 처리됩니다.

| 입력 | 결과 |
| --- | --- |
| `핸드오프 상태` (`handoff status`) | 이 대화의 설정, 지금 동작할 수 있는지, 진행 중인 인계를 보여 줍니다. |
| `핸드오프 끄기` (`handoff off`), `핸드오프 취소` (`handoff cancel`) | 이 대화에서 인계를 끄고, 준비 중이거나 전환을 기다리는 인계를 취소합니다. |
| `핸드오프 켜기` (`handoff on`) | 끈 설정을 없앱니다. 이미 취소한 인계는 되살리지 않습니다. |
| `핸드오프 지금` (`handoff now`) | 사용량과 관계없이 이번 턴에서 인계를 준비합니다. |
| `핸드오프 목표 이전 켜기` (`handoff goal transfer on`) | 활성 Goal 이전을 플러그인 전체에서 켭니다. |
| `핸드오프 목표 이전 끄기` (`handoff goal transfer off`) | 활성 Goal 이전을 플러그인 전체에서 끕니다. |

`핸드오프 지금`만 모델에 전달되고, 나머지는 훅이 처리하므로 모델에 전달되지 않습니다. 켜기와 끄기는 대화별 설정이며 전체를 한 번에 끄는 스위치는 없습니다.

**큰 작업을 시작하기 전에 새 대화로 옮기기.** `핸드오프 지금`을 입력합니다. Codex가 노트를 쓰고 턴을 마치면 10초 뒤 새 대화로 넘어갑니다.

**전환 직전에 멈추기.** 10초 대기 중에 아무 글자나 입력하면 전환이 멈춥니다. 이 대화에서 계속 끄려면 `핸드오프 끄기`를 입력합니다.

**오늘 작업을 끝내기.** `세션 종료해 줘`처럼 `세션`과 `종료`가 함께 들어간 요청이나 `마무리`만 입력한 요청은 평소처럼 모델에 전달되고, 그 턴에서는 인계하지 않습니다. 영어로는 `end`와 `session`이 함께 들어간 요청, 또는 `wrap up`만 입력한 요청이 해당합니다.

## Goal이 있는 대화

활성 Goal은 턴이 끝나면 바로 다음 턴을 시작하므로, 별도로 허용하지 않으면 인계하지 않고 Goal을 원래 대화에 둡니다. 옮기려면 두 가지가 모두 필요합니다.

1. `핸드오프 목표 이전 켜기`를 입력합니다.
2. 플러그인이 요청할 때 모델이 Goal을 일시 정지하고 다시 만들어도 된다는 지침을 `~/.codex/AGENTS.md` 등에 적어 둡니다. 그대로 쓸 수 있는 예문이 [영어 README의 Goals 절](README.md#goals)에 있습니다.

켜 두면 모델이 Goal을 일시 정지하고, 새 대화가 같은 목표와 남은 토큰 예산으로 Goal을 다시 만듭니다. 사용량 카운터는 새 대화에서 0부터 시작합니다.

Codex 0.179부터는 `/clear`로 연 새 대화에 Goal 도구가 없을 수 있습니다. 이때는 Codex가 만든 빈 대화를 `/resume`으로 열어 같은 모델, effort, 권한으로 옮깁니다. 같은 설정으로 옮길 수 없으면(예: 읽기 전용이나 workspace-write 샌드박스를 쓰는 대화) Goal을 원래 대화에 그대로 둡니다.

활성 상태가 아닌 Goal(일시 정지, 차단, 한도 도달, 완료)은 건드리지 않고 일반 인계를 진행합니다.

### 처음부터 Goal 도구가 있는 대화 열기

Codex 0.179와 0.180은 모델 목록에 `persistent` effort를 지원하는 모델이 있으면 새 대화를 Goal 도구 없이 엽니다. 특정 프로젝트에서 처음부터 Goal 도구를 쓰려면 그 폴더를 한 번 등록합니다.

```bash
cd /path/to/project && pwd -P >> ~/.codex/context-handoff-goal-launch
```

등록한 폴더와 그 안에서는, 최상위 Herdr 터미널에서 다른 인자 없이 `codex`를 실행할 때 Goal 도구가 있는 빈 대화가 열립니다. 해제하려면 파일에서 그 줄을 지웁니다. `/clear`와 `/new`로 연 대화에는 여전히 Goal 도구가 없습니다.

## 설정

Codex를 시작하는 환경에 지정합니다. 이미 실행 중인 Codex에는 적용되지 않습니다.

| 환경 변수 | 기본값 | 역할 |
| --- | --- | --- |
| `CODEX_CONTEXT_HANDOFF` | 런처가 `1`로 지정 | `0`이면 인계만 끕니다. 런처의 전체 권한과 `--no-daemon`은 그대로입니다. |
| `CODEX_CONTEXT_HANDOFF_THRESHOLD` | `40` | 인계를 시작하는 사용량(%). 0과 100 사이의 값이며 양 끝은 제외합니다. 시험용입니다. |
| `CODEX_CONTEXT_HANDOFF_GRACE` | `10` | 전환 전에 취소를 기다리는 시간(초). 0~60 |
| `CODEX_CONTEXT_HANDOFF_MIN_PROGRESS` | `10` | 새 대화가 다시 인계하기 전에 첫 요청보다 더 써야 하는 컨텍스트(%포인트). 0~90 |
| `CODEX_CONTEXT_HANDOFF_STARTUP_WAIT` | `150` | `/clear` 뒤 MCP 서버 시작 등을 기다리는 최대 시간(초). 12~600 |
| `CODEX_CONTEXT_HANDOFF_MID_TURN` | 꺼짐 | `1`이면 턴이 끝나기를 기다리지 않고 기준을 넘은 도구 호출에서 멈춰 인계합니다. |
| `CODEX_CONTEXT_HANDOFF_CHECKPOINT_CALLS` | `3` | 멈춘 턴이 안전한 지점까지 가도록 허용하는 도구 호출 수. 0~10 |
| `CODEX_CONTEXT_HANDOFF_GOAL` | 지정 안 함 | `off`이면 저장된 설정과 관계없이 Goal 이전을 끕니다. |
| `CODEX_CONTEXT_HANDOFF_RESUME` | 켜짐 | `0`이면 Codex가 만든 대화로 Goal을 옮기는 경로와, 등록한 폴더에서 Goal 도구가 있는 대화를 여는 기능을 끕니다. |

워커를 직접 만든 도구로 종료하려면 `~/.codex/context-handoff-worker-close` 파일에 명령을 적습니다. 형식은 [영어 README](README.md#your-own-close-command-080)를 보세요.

## 업데이트

```bash
codex plugin marketplace upgrade gun-marketplace
codex plugin add codex-context-handoff@gun-marketplace
```

1. 훅이 바뀐 업데이트는 `/hooks`에서 다시 검토하고 신뢰해야 합니다. 0.8.0도 다시 신뢰해야 합니다.
2. 런처를 저장소 체크아웃에 연결했다면 그 체크아웃도 갱신합니다. 플러그인 업데이트는 체크아웃을 바꾸지 않습니다.
3. 이미 열려 있는 대화는 시작할 때 불러온 훅을 계속 씁니다. 새 동작은 설치하고 신뢰한 뒤 새로 시작하거나 다시 연 대화부터 적용됩니다.

## 주요 제약

- **긴 턴은 40%를 크게 넘을 수 있습니다.** 0.8.0부터 턴을 중간에 멈추지 않으므로, 한 턴이 오래 이어지면 Codex의 자동 압축이 상한이 됩니다. 중간에 멈추게 하려면 `CODEX_CONTEXT_HANDOFF_MID_TURN=1`을 씁니다.
- **Herdr 터미널의 대화형 최상위 대화에서만 동작합니다.** IDE, 데몬, `codex exec`, 서브에이전트에서는 동작하지 않습니다.
- **사용자의 입력이 우선합니다.** 전환 중에 입력하거나, 다른 프롬프트를 보내거나, 대화 상자가 뜨면 전환이 멈춥니다.
- **새 대화는 Codex의 기본 모델과 effort로 시작합니다.** 예외는 Persistent 모드의 `gpt-6.3-astra`와, Goal을 `/resume`으로 옮긴 대화입니다.
- **재시도 횟수가 정해져 있습니다.** 인계 하나에 노트 요청과 전환 재시도를 합쳐 3번까지입니다. 전환에 실패한 대화는 컨텍스트를 5%포인트 더 쓴 뒤에야 다시 자동 인계합니다. `핸드오프 지금`은 바로 시도합니다.
- **워커 메시지 판별은 증거이지 증명이 아닙니다.** Herdr 기록과 대조하지만, 사람이 같은 형식으로 입력한 글과 완전히 구분할 수는 없습니다.
- **노트에는 프로젝트 내용이 들어갈 수 있습니다.** 노트와 로그는 플러그인 데이터 폴더(`$PLUGIN_DATA/<이전 세션 ID>/`)에 로컬로 저장됩니다. 공유하기 전에 내용을 확인하세요.

## 문제 해결

먼저 `핸드오프 상태`를 입력해 이유를 확인합니다.

| 증상 | 확인할 것 |
| --- | --- |
| `Operational: no`이고 `CODEX_CONTEXT_HANDOFF=1`과 `--no-daemon`을 언급함 | 런처를 거치지 않고 시작한 대화입니다. Codex를 끝내고 같은 Herdr 터미널에서 `codex resume <session-id>`로 다시 엽니다. |
| 런처를 연결했는데 이전 `codex`가 실행됨 | `hash -r`을 실행하거나 새 셸을 엽니다. `command -v codex`가 연결한 경로인지 확인합니다. |
| 40%를 넘었는데 인계하지 않음 | 턴이 끝났는지, `/hooks`에서 훅을 신뢰했는지, 이 대화에서 끄지 않았는지 확인합니다. 인계로 시작한 새 대화는 첫 요청보다 10%포인트를 더 써야 다시 인계합니다. |
| 업데이트한 뒤 동작하지 않거나 이전처럼 동작함 | `/hooks`에서 다시 신뢰하고, 대화를 새로 시작하거나 다시 엽니다. |
| `Context handoff is waiting: ...` | 활성 Goal을 옮길 수 없어 원래 대화에 둔 상태입니다. 메시지에 이유가 나옵니다. |
| 전환이 실패한 뒤 Goal이 멈춰 있음 | 플러그인은 일시 정지한 Goal을 스스로 재개하지 않습니다. 원래 대화에서 `/goal resume`을 입력합니다. |
| 새 대화가 열렸는데 작업이 이어지지 않음 | 아래 순서로 직접 복구합니다. |

**직접 복구하기**

1. 이어서 할 일이 이미 시작됐는지 화면에서 확인합니다. 입력 중인 글이나 승인 창이 있으면 무턱대고 다시 시도하지 마세요.
2. 이전 대화에서(화면이 바뀌었다면 `/resume`으로 다시 연 뒤) `핸드오프 상태`를 입력하면 새 대화에 도달하지 못한 마지막 인계의 이유와 노트 경로가 나옵니다. 플러그인 데이터 폴더에서 최신 `.md` 파일을 찾아도 됩니다.
3. 같은 작업 폴더의 새 대화에 그 노트를 읽고 이어 가라고 요청합니다.

노트 옆의 파일로 어디까지 진행됐는지 알 수 있습니다.

| 파일 | 뜻 |
| --- | --- |
| `.received` | 새 대화가 이어서 할 일을 받았습니다. |
| `.restored` | 새 대화가 복원 확인을 마쳤습니다. |
| `.cancelled` | 인계를 껐거나, 이어서 할 일이 도착하기 전에 다른 프롬프트가 입력됐습니다. |
| `.closed` | 노트가 작성되지 않았거나 전환이 멈췄습니다. 이유가 파일에 있습니다. |
| `.log`, `.attempts.json` | 단계별 기록과 시도 횟수입니다. |
| `.held.jsonl` | 전환 중에 보관한 워커 메시지입니다. |

## 자세한 참조

아래는 모두 영어 README의 절입니다.

- [Start Codex through the launcher](README.md#start-codex-through-the-launcher): 런처가 붙이는 플래그와 예외
- [How it works](README.md#how-it-works): 전환 단계와 대기 조건
- [Long turns](README.md#long-turns-050-off-by-default-since-080): 턴 중간에 멈추는 방식
- [Goals](README.md#goals): Goal 이전 절차, 검증, `AGENTS.md` 예문
- [A Goal moves to a resumed chat](README.md#a-goal-moves-to-a-resumed-chat-070): `/resume`으로 Goal을 옮기는 조건과 한계
- [Goal tools from the start](README.md#goal-tools-from-the-start-072): 폴더 등록이 적용되는 실행
- [Codex 0.179: a Goal stays, Persistent mode moves](README.md#codex-0179-a-goal-stays-persistent-mode-moves-068): Goal이 남는 경우와 Persistent 모드
- [Herdr worker messages](README.md#herdr-worker-messages-060): 워커 메시지 판별과 보관
- [Recovery](README.md#recovery-060): 재시도하는 경우와 하지 않는 경우
- [Restore checklist](README.md#restore-checklist-060), [Herdr workers](README.md#herdr-workers-060): 새 대화의 복원 확인과 워커 검토 명령
- [Run the tests](README.md#run-the-tests): 테스트 실행
