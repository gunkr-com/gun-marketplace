# Changelog · 변경 이력

This is a selected record, not a full release history. It covers recent versions of two plugins, [Codex Context Handoff](plugins/codex/codex-context-handoff) and [herdr-usage](plugins/herdr/herdr-usage), and lists only the changes a user would notice. Other plugins and earlier versions are not listed. Dates use the time zone recorded in each merge or squash commit on `main`.

전체 릴리스 기록이 아니라 선별한 기록입니다. [Codex Context Handoff](plugins/codex/codex-context-handoff)와 [herdr-usage](plugins/herdr/herdr-usage) 두 플러그인의 최근 버전에서 사용자가 체감할 변경만 적었습니다. 다른 플러그인과 이전 버전은 다루지 않습니다. 날짜는 `main`에 병합한 각 커밋에 기록된 시간대를 따릅니다.

- [Codex Context Handoff](#codex-context-handoff): 0.6.8 – 0.8.0
- [herdr-usage](#herdr-usage): 0.1.5 – 0.1.10

## Codex Context Handoff

After each update, review and trust the hooks again in `/hooks`, then start or resume the chat.

업데이트할 때마다 `/hooks`에서 훅을 다시 검토해 신뢰한 뒤 대화를 새로 시작하거나 다시 여세요.

### 0.8.0 (2026-12-28, [#31](https://github.com/gunkr-com/gun-marketplace/pull/31))

| English | 한국어 |
| :- | :- |
| **Behavior change:** a handoff now starts when a turn ends; a running turn is no longer stopped at a tool call. A long turn can go well past 40%. Set `CODEX_CONTEXT_HANDOFF_MID_TURN=1` for the earlier behavior. | **동작 변경:** 턴이 끝날 때 인계를 시작하며, 진행 중인 턴을 도구 호출에서 멈추지 않습니다. 긴 턴은 40%를 크게 넘을 수 있습니다. 이전처럼 쓰려면 `CODEX_CONTEXT_HANDOFF_MID_TURN=1`을 지정합니다. |
| A request to end the session is recognized inside a longer sentence, for example one with both `end` and `session`. No handoff starts in that turn. | 세션을 끝내 달라는 요청을 긴 문장 안에서도 알아봅니다(예: `세션`과 `종료`가 함께 든 문장). 그 턴에서는 인계하지 않습니다. |
| Every chat opened by a handoff must use at least 10 more percentage points of context before it hands off again. Before, this applied only to a chat that started past the threshold. | 인계로 열린 모든 대화는 컨텍스트를 10%포인트 이상 더 써야 다시 인계합니다. 전에는 기준을 넘은 채 시작한 대화에만 적용됐습니다. |
| You can name your own command for closing finished workers in `~/.codex/context-handoff-worker-close`. | 끝난 워커를 닫을 때 쓸 명령을 `~/.codex/context-handoff-worker-close`에 지정할 수 있습니다. |

### 0.7.2 (2026-12-24, [#28](https://github.com/gunkr-com/gun-marketplace/pull/28))

| English | 한국어 |
| :- | :- |
| In folders you list in `~/.codex/context-handoff-goal-launch`, a plain `codex` in a top-level Herdr terminal opens a chat that has Goal tools from its first turn. Codex 0.179 and 0.180 can otherwise open new chats without them. | `~/.codex/context-handoff-goal-launch`에 등록한 폴더에서는 최상위 Herdr 터미널에서 인자 없이 `codex`를 실행하면 첫 턴부터 Goal 도구가 있는 대화가 열립니다. Codex 0.179와 0.180은 새 대화를 Goal 도구 없이 열 수 있습니다. |

### 0.7.1 (2026-12-24, [#28](https://github.com/gunkr-com/gun-marketplace/pull/28))

| English | 한국어 |
| :- | :- |
| Fixed handoffs that stopped after `/clear` on Codex 0.180 because the animated stars in a new chat's empty prompt were taken for typed text. The switch waits for them to end, which adds about 10 seconds. | Codex 0.180에서 새 대화의 빈 입력창에 나오는 별 애니메이션을 입력한 글로 잘못 보고 `/clear` 뒤에 인계가 멈추던 문제를 고쳤습니다. 별이 사라질 때까지 기다리므로 약 10초가 더 걸립니다. |

### 0.7.0 (2026-12-22, [#27](https://github.com/gunkr-com/gun-marketplace/pull/27))

| English | 한국어 |
| :- | :- |
| With Goal transfer on, an active Goal that a new chat could not recreate on Codex 0.179 moves to a chat that Codex creates and opens with `/resume`, on the same model, effort and permissions. If the settings cannot be carried over exactly, the Goal stays in its chat. | Goal 이전을 켜 두면, Codex 0.179의 새 대화에서 다시 만들 수 없는 활성 Goal을 Codex가 만든 대화로 옮깁니다. 이 대화는 `/resume`으로 열리며 모델, effort, 권한이 같습니다. 설정을 똑같이 옮길 수 없으면 Goal을 원래 대화에 둡니다. |

### 0.6.8 (2026-12-22, [#27](https://github.com/gunkr-com/gun-marketplace/pull/27))

| English | 한국어 |
| :- | :- |
| An active Goal is no longer paused for a new chat that could not recreate it. It keeps running where it is, and the chat says why once. | 새 대화에서 다시 만들 수 없는 활성 Goal은 더 이상 일시 정지하지 않습니다. 원래 대화에서 계속 실행하고 이유를 한 번 알립니다. |
| A chat on `gpt-6.3-astra` in Persistent mode stays in that mode after a handoff. If Codex does not confirm the mode, the handoff stops instead of continuing on another model. | `gpt-6.3-astra`를 Persistent 모드로 쓰던 대화는 인계 뒤에도 그 모드를 유지합니다. Codex가 모드를 확인해 주지 않으면 다른 모델로 이어 가지 않고 인계를 멈춥니다. |

## herdr-usage

After updating the plugin, run its installer again (or ask your agent to update herdr-usage) so that Herdr gets the new version.

플러그인을 업데이트한 뒤 설치기를 다시 실행하거나 에이전트에게 herdr-usage 업데이트를 요청해야 Herdr에 새 버전이 적용됩니다.

### 0.1.10 (2026-12-22, [#26](https://github.com/gunkr-com/gun-marketplace/pull/26))

| English | 한국어 |
| :- | :- |
| A temporary Antigravity read failure is retried a minute later instead of after 5 minutes, for up to two runs in a row. Meanwhile the popup shows `Retrying` with the last good value and its original time. | Antigravity 조회가 일시적으로 실패하면 5분이 아니라 1분 뒤에 다시 조회하며, 연속 두 번까지 그렇게 합니다. 그동안 팝업은 마지막 정상값과 원래 시각을 유지하고 `재시도 중`으로 표시합니다. |
| When the Antigravity AI credit balance is missing, the popup says why (not reported, sign-in, rate limit or temporary failure). A missing balance is not shown as zero. | Antigravity AI 크레딧 잔액이 없으면 팝업에 이유(응답에 없음, 로그인, 요청 제한, 일시 실패)를 표시합니다. 잔액을 알 수 없을 때 0으로 표시하지 않습니다. |

### 0.1.9 (2026-12-20, [#22](https://github.com/gunkr-com/gun-marketplace/pull/22))

| English | 한국어 |
| :- | :- |
| The popup shows credits beyond the plan: whether Claude Code extra usage is on, with the amount used and the monthly limit, and the Antigravity AI credit balance. | 팝업에 플랜 외 크레딧을 표시합니다. Claude Code는 추가 사용이 켜져 있는지와 사용액, 월 한도를, Antigravity는 AI 크레딧 잔액을 보여 줍니다. |

### 0.1.8 (2026-12-09, [#18](https://github.com/gunkr-com/gun-marketplace/pull/18))

| English | 한국어 |
| :- | :- |
| Claude Code usage refreshes automatically every 15 minutes instead of every 5, after rate-limit errors (HTTP 429) were seen at the shorter interval. Other services stay at 5 minutes, and a manual refresh still works at most once a minute. | Claude Code 사용량의 자동 조회 간격을 5분에서 15분으로 늘렸습니다. 5분 간격에서 요청 제한 오류(HTTP 429)가 관찰됐기 때문입니다. 다른 서비스는 5분 그대로이고, 수동 새로고침은 전처럼 1분에 한 번까지 됩니다. |

### 0.1.7 (2026-11-25, [#17](https://github.com/gunkr-com/gun-marketplace/pull/17))

| English | 한국어 |
| :- | :- |
| Antigravity shows only the limits in the CLI's latest successful `/usage` answer. An old limit left over from a session, such as a separate Argon weekly limit, no longer appears. | Antigravity 한도는 CLI가 마지막으로 성공한 `/usage` 응답에 있는 것만 표시합니다. 예전 별도 Argon 주간 한도처럼 세션에 남은 옛 한도는 더 이상 나오지 않습니다. |

### 0.1.6 (2026-11-14, [#12](https://github.com/gunkr-com/gun-marketplace/pull/12))

| English | 한국어 |
| :- | :- |
| On macOS, Claude Code usage is read with the current user's Keychain entry, the one Claude Code itself selects. | macOS에서 Claude Code 사용량을 조회할 때 Claude Code와 같은 방식으로 고른 현재 사용자의 Keychain 항목을 씁니다. |

### 0.1.5 (2026-11-13, [#11](https://github.com/gunkr-com/gun-marketplace/pull/11))

| English | 한국어 |
| :- | :- |
| The bar and the popup are available in English and Korean. Choose with `--language en` or `--language ko` when you run the installer. New installs use English; installs made before 0.1.5 stay in Korean. | 하단 바와 팝업을 영어와 한국어로 볼 수 있습니다. 설치기를 실행할 때 `--language en`이나 `--language ko`로 정합니다. 새 설치는 영어를 쓰고, 0.1.5 이전 설치는 한국어를 유지합니다. |
