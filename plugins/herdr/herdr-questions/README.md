# herdr-questions

Version **0.1.2**. A badge and a dialog for the [Herdr](https://herdr.dev) app that collect the questions Codex sessions ask without stopping their work (`request_user_input_async`), and send your answer straight into the session that asked.

**[English](#english)** · **[한국어](#한국어)**

---

## English

When Codex asks an async question, it keeps working; the question sits in that session's scrollback until you answer it. With several sessions open, questions get buried. herdr-questions keeps them in one place:

- **Badge.** A small badge beside the tab bar shows `3 questions · 24m`: how many are open and how long the oldest has waited. It stays quiet at 0. A dot shows while an answer is being sent. Click it (or Tab to it and press Enter or Space) to open the dialog.
- **Dialog.** Every open question by project and session, with its options as buttons and a free-text field. The session chip says whether the session is open, not open, unclear (more than one possible target) or unknown. Answered and dismissed questions stay in a collapsible recent list for a day.
- **Connected machines.** Questions from local sessions and connected Herdr machines appear in one badge and dialog. Each remote machine runs its installed collector; answers and dismissals go back to that machine.
- **Answers go to the same session.** The answer is typed into the Codex session that asked, in Codex's own reply format, so Codex treats it exactly like an answer given in its TUI: a working session takes it without stopping, an idle one starts a turn.
- **Kept across restarts.** Questions are read from Codex's session transcripts and kept in a small store, so they survive a Herdr or Codex restart and scrolling. An answer given in the Codex TUI closes the question here too. Ordinary messages never do; dismiss a question you answered that way.
- **Delivery states.** The dialog says whether an answer was sent and is waiting to be seen in the session, delivered (seen in the session's transcript), not delivered, unconfirmed, preceded by a native answer, or went to another conversation. A send that cannot be confirmed is never repeated automatically: the dialog asks you to check the session first.
- English or Korean interface, Herdr's theme colours, keyboard and screen-reader labels.

### Safety

An answer is sent only when all of these hold, checked twice (before claiming the question and again right before typing):

- exactly one live Herdr terminal runs a Codex process that has the question's transcript open, and no other conversation in that process was written since the question;
- the terminal is not waiting for an approval or another dialog (`hc send` is never forced);
- the Codex composer is visible and appears to hold only its placeholder; existing drafts detected by the screen check block sending;
- the context use in Codex's footer matches the question's conversation, so a detected `/clear`, new chat or handoff blocks sending.

A session that ended, was cleared or cannot be confirmed still shows its questions, with the reason sending is blocked. Answers are matched to their question by the transcript only; the answer text is not stored (only a salted digest until it is confirmed). Question text is stored in `<Herdr home>/questions/state` on the machine where the question was collected. Connected machines exchange question views and explicit user replies over Herdr's existing authenticated connection.

### Requirements

- macOS, Linux or Windows. Checked on macOS with Herdr 0.1.21, herdr-core 0.1.23 and Codex CLI 0.179.
- The Herdr app, opened at least once, with `herdr-app` and `hc` (herdr-core) on `PATH` or installed in a standard application directory (or set `HERDR_APP_BIN` and `HERDR_QUESTIONS_HC`).
- Codex running its TUI inside local Herdr terminals. Sessions are found through open files (`lsof` on macOS, `/proc` on Linux, built-in Restart Manager and Windows PowerShell on Windows).
- For remote questions, install herdr-questions on each remote machine and connect it through `hc machine`. The remote host needs Node.js on its PATH. Version 0.1.0 or 0.1.1 can be used remotely when that host has no additional configured machines. Other hosts need 0.1.2 or newer.
- Windows PowerShell must be allowed to run the installed local collector script under the existing execution policy. Windows uses the ACL inherited from the Herdr home directory; keep that directory private.
- Node.js 22 or newer.
- A personal layout with a fixed-height block whose id is `tabs` inside a column, such as a copy of Herdr's main layout.

### Install

The plugin carries a skill, `herdr-questions`, for Claude Code and Codex. Installing the plugin installs nothing in Herdr; ask the agent to "install herdr-questions" and it runs the bundled installer after telling you what changes.

```bash
claude plugin marketplace add gunkr-com/gun-marketplace
claude plugin install herdr-questions@gun-marketplace
```

```bash
codex plugin marketplace add gunkr-com/gun-marketplace
codex plugin add herdr-questions@gun-marketplace
```

Or run the installer yourself from a checkout or the installed plugin folder:

```bash
node install.mjs                     # the selected layout, if it is a personal one
node install.mjs --layout my-layout  # that personal layout
node install.mjs --no-layout         # the collector and the mods only
node install.mjs --language ko       # the interface in Korean (en or ko)
node status.mjs                      # what is installed (exits 1 if not; --json for JSON)
```

### What changes

- `<Herdr home>/questions`: the collector and its store, with owner-only POSIX permissions or inherited Windows ACLs. The Herdr home is `$HERDR_APP_HOME`, or `~/.config/herdr-app`.
- `<Herdr home>/mods/herdr-questions-badge` and `herdr-questions-detail`.
- In one personal layout (the selected one, or `--layout`), the `tabs` block is wrapped in a row of the same height with a 176-pixel `questions` block on its right. A backup of the layout goes to `<Herdr home>/questions/backups/`. Herdr's own layouts are never edited, and the installer never switches layouts.

Every check runs before the first write, and a failed check changes nothing.

### Language

The badge and the dialog are in English or Korean, chosen when you run the installer. `--language en` or `--language ko` sets it and saves it. A new install uses English; an update without the option keeps the saved language. To switch later, run the installer again with the other value. `node status.mjs` shows the current language. Question text and options are shown as Codex wrote them.

### Update

Update the plugin, then run the installer again from the new plugin folder (or ask the agent to update herdr-questions). Updating the plugin alone does not change what is installed in Herdr.

```bash
claude plugin marketplace update gun-marketplace && claude plugin update herdr-questions@gun-marketplace
codex plugin marketplace upgrade gun-marketplace && codex plugin add herdr-questions@gun-marketplace
```

A re-run updates in place and keeps the question store and the saved language.

### Uninstall

Do this before removing the plugin; removing the plugin alone leaves everything in Herdr.

```bash
node uninstall.mjs               # or ask the agent to uninstall herdr-questions
node uninstall.mjs --keep-state  # the same, but keep the question store
```

It puts the tab bar back in the layouts the installer changed, then removes the mods and `<Herdr home>/questions` (the store too, unless `--keep-state`). It keeps the mods while another layout still shows the badge. Then remove the plugin itself with `claude plugin uninstall herdr-questions@gun-marketplace` or `codex plugin remove herdr-questions@gun-marketplace`.

### Limits

- Windows requires a live process tree connecting the Codex process to its Herdr terminal. Detached or orphaned daemons cannot be matched safely.
- If a Windows terminal's process tree has more than one open transcript, its questions are listed and answering is blocked until the target is unambiguous.
- A remote machine that is disconnected or has an unavailable collector cannot supply its current questions. Other connected machines are queried independently.
- Only Codex's async questions (`request_user_input_async`) are collected. Approval prompts and questions that stop the turn are left to the Codex TUI.
- Codex's composer placeholder and a draft with exactly the same words look the same on screen; such a draft would count as empty.
- A question is found once its session has it in the transcript and the session runs in a Herdr terminal. Old questions from sessions that are not running are not imported.
- It relies on Codex's transcript records, reply format and footer, and on `hc` behaviour as of the versions above. If they change, questions may stop appearing or sending may be refused; it does not send blind.
- While the answer is being sent it is briefly visible in the local process list (`ps`).
- `hc send` can only check the terminal's status, not its conversation or composer, at the moment it types. The checks above run just before it, so a draft started or a `/clear` run in that instant can still be hit. If a native answer shows up first, the dialog says so and that the answer being sent may also have been typed.
- A session that both asks and exits between two polls (5 seconds while the badge is visible) before it was ever seen is not collected.

### Tests

```bash
npm test          # or: node --test test/*.test.mjs
node test/catalog-check.mjs
```

The tests use temporary folders, synthetic transcripts and stand-ins for `hc`, `lsof` and `herdr-app`, plus the built-in Windows Restart Manager against synthetic file holders. They never touch a running Herdr or Codex. CI runs on macOS, Linux and Windows.

### License

[MIT](LICENSE). This package is not affiliated with Herdr or OpenAI.

---

## 한국어

Codex는 작업을 멈추지 않고 질문할 수 있습니다(`request_user_input_async`). 이 질문은 답할 때까지 그 세션의 스크롤 속에 남아 있어서, 세션이 여러 개면 묻히기 쉽습니다. herdr-questions는 [Herdr](https://herdr.dev) 앱에 배지와 대화 상자를 더해 이런 질문을 한곳에 모으고, 답을 질문한 세션에 바로 보냅니다.

- **배지.** 탭 바 오른쪽의 작은 배지가 `질문 3개 · 24분`처럼 열린 질문 수와 가장 오래된 질문의 대기 시간을 보여 줍니다. 0개면 조용한 색입니다. 답을 보내는 중에는 점이 표시됩니다. 클릭하거나 Tab으로 이동해 Enter·Space를 누르면 대화 상자가 열립니다.
- **대화 상자.** 열린 질문을 프로젝트와 세션별로 보여 주고, 선택지는 버튼으로, 자유 답변은 입력란으로 받습니다. 세션 표시는 열림, 열려 있지 않음, 대상 불명확, 확인 불가 중 하나입니다. 답했거나 닫은 질문은 접히는 최근 목록에 하루 동안 남습니다.
- **연결된 호스트.** 로컬과 연결된 원격 Herdr 호스트의 질문을 한 배지와 대화 상자에 표시합니다. 답변과 닫기 처리는 질문이 나온 호스트의 수집기에 전달됩니다.
- **같은 세션으로 전송.** 답은 질문한 Codex 세션에 Codex의 기본 답변 형식으로 입력됩니다. Codex는 TUI에서 직접 답한 것과 똑같이 처리합니다. 작업 중인 세션은 멈추지 않고 답을 받고, 쉬고 있는 세션은 새 턴을 시작합니다.
- **재시작 후에도 유지.** 질문은 Codex 세션 기록(transcript)에서 읽어 작은 저장소에 보관합니다. 그래서 Herdr나 Codex를 다시 시작하거나 스크롤해도 남습니다. Codex TUI에서 직접 답하면 여기서도 자동으로 닫힙니다. 일반 메시지로는 닫히지 않으니, 그렇게 답한 질문은 직접 닫으세요.
- **전송 상태.** 답을 보내고 세션 기록을 확인하는 중인지, 전달됐는지(세션 기록에서 확인), 전달되지 않았는지, 확인할 수 없는지, 네이티브 답변이 먼저 있었는지, 다른 대화로 들어갔는지 대화 상자가 알려 줍니다. 확인할 수 없는 전송은 자동으로 다시 보내지 않고, 먼저 세션을 확인하라고 안내합니다.
- 영어·한국어 화면, Herdr 테마 색, 키보드 조작과 스크린 리더 레이블을 지원합니다.

### 안전장치

다음 조건이 모두 맞을 때만 보냅니다. 질문을 잡기 전과 입력 직전에 두 번 확인합니다.

- 질문의 세션 기록 파일을 열고 있는 Codex 프로세스가 정확히 하나의 실행 중인 Herdr 터미널에 있고, 그 프로세스의 다른 대화는 질문 뒤에 쓰인 적이 없을 것
- 터미널이 승인이나 다른 대화 상자를 기다리고 있지 않을 것(`hc send`를 강제하지 않습니다)
- Codex 입력창이 보이고 안내 문구만 있을 것. 화면 검사에서 작성 중인 초안을 발견하면 전송을 차단합니다
- Codex 하단의 컨텍스트 사용률이 질문한 대화와 맞을 것. `/clear`, 새 대화, handoff를 감지하면 전송을 차단합니다

종료했거나 비웠거나 확인할 수 없는 세션의 질문도 보여 주고, 왜 보낼 수 없는지 함께 표시합니다. 답과 질문은 세션 기록으로만 짝짓습니다. 답 내용은 저장하지 않고, 확인될 때까지 salt를 넣은 digest만 둡니다. 질문 내용은 수집한 호스트의 `<Herdr home>/questions/state`에 저장합니다. 연결된 호스트는 기존 Herdr 인증 연결을 통해 질문 목록과 사용자가 입력한 답변을 교환합니다.

### 요구 사항

- macOS, Linux 또는 Windows. macOS에서 Herdr 0.1.21, herdr-core 0.1.23, Codex CLI 0.179로 확인했습니다.
- 한 번 이상 실행한 Herdr 앱. `herdr-app`과 `hc`(herdr-core)가 `PATH`나 표준 설치 디렉터리에 있어야 합니다(또는 `HERDR_APP_BIN`, `HERDR_QUESTIONS_HC` 설정).
- 로컬 Herdr 터미널 안에서 실행한 Codex TUI. 각 Codex 프로세스가 열어 둔 파일로 세션을 찾습니다(macOS는 `lsof`, Linux는 `/proc`, Windows는 기본 Restart Manager와 Windows PowerShell).
- 원격 질문을 보려면 해당 호스트에도 herdr-questions를 설치하고 `hc machine`으로 연결하세요. 원격 호스트의 PATH에 Node.js가 필요합니다. 다른 호스트가 설정되어 있지 않은 원격 호스트는 0.1.0·0.1.1 수집기를 사용할 수 있으며, 그 외에는 0.1.2 이상이 필요합니다.
- Windows에서는 기존 실행 정책에서 설치된 로컬 PowerShell 스크립트를 실행할 수 있어야 합니다. 저장소는 Herdr 홈의 Windows ACL을 상속하므로 해당 폴더는 개인용으로 유지하세요.
- Node.js 22 이상
- 열(column) 안에 높이가 고정된 id `tabs` 블록이 있는 개인 레이아웃(예: Herdr main 레이아웃의 복사본)

### 설치

플러그인에는 Claude Code와 Codex용 스킬 `herdr-questions`가 들어 있습니다. 플러그인을 설치해도 Herdr에는 아무것도 설치되지 않습니다. 에이전트에게 "herdr-questions 설치"를 요청하면 바뀌는 것을 알려 준 뒤 설치 스크립트를 실행합니다.

```bash
claude plugin marketplace add gunkr-com/gun-marketplace
claude plugin install herdr-questions@gun-marketplace
```

```bash
codex plugin marketplace add gunkr-com/gun-marketplace
codex plugin add herdr-questions@gun-marketplace
```

또는 checkout이나 설치된 플러그인 폴더에서 직접 실행합니다.

```bash
node install.mjs                     # 선택된 레이아웃이 개인 레이아웃이면 그 레이아웃
node install.mjs --layout my-layout  # 지정한 개인 레이아웃
node install.mjs --no-layout         # 수집기와 mod만
node install.mjs --language ko       # 화면을 한국어로(en 또는 ko)
node status.mjs                      # 설치 상태(설치되지 않았으면 exit 1, --json은 JSON 출력)
```

### 바뀌는 것

- `<Herdr home>/questions`: 수집기와 저장소. POSIX는 소유자 전용 권한, Windows는 상속된 ACL을 사용합니다. Herdr home은 `$HERDR_APP_HOME` 또는 `~/.config/herdr-app`입니다.
- `<Herdr home>/mods/herdr-questions-badge`, `herdr-questions-detail`
- 개인 레이아웃 하나(선택된 레이아웃 또는 `--layout`)에서 `tabs` 블록을 같은 높이의 행(row)으로 감싸고 오른쪽에 176픽셀 `questions` 블록을 둡니다. 레이아웃 백업은 `<Herdr home>/questions/backups/`에 남습니다. Herdr 기본 레이아웃은 고치지 않고, 레이아웃을 전환하지도 않습니다.

모든 확인을 첫 쓰기 전에 하고, 확인에 실패하면 아무것도 바꾸지 않습니다.

### 언어

배지와 대화 상자는 영어나 한국어로 나오며, 설치 스크립트를 실행할 때 고릅니다. `--language en`이나 `--language ko`로 정하면 저장됩니다. 새로 설치하면 영어이고, 옵션 없이 업데이트하면 저장된 언어를 유지합니다. 나중에 바꾸려면 다른 값으로 설치 스크립트를 다시 실행합니다. 현재 언어는 `node status.mjs`로 확인합니다. 질문 내용과 선택지는 Codex가 쓴 그대로 보여 줍니다.

### 업데이트

플러그인을 업데이트한 뒤 새 플러그인 폴더에서 설치 스크립트를 다시 실행하거나, 에이전트에게 herdr-questions 업데이트를 요청합니다. 플러그인만 업데이트하면 Herdr에 설치된 것은 바뀌지 않습니다.

```bash
claude plugin marketplace update gun-marketplace && claude plugin update herdr-questions@gun-marketplace
codex plugin marketplace upgrade gun-marketplace && codex plugin add herdr-questions@gun-marketplace
```

다시 실행하면 그 자리에서 업데이트하고, 질문 저장소와 저장된 언어를 유지합니다.

### 제거

플러그인을 제거하기 전에 먼저 실행합니다. 플러그인만 제거하면 Herdr에 설치된 것은 그대로 남습니다.

```bash
node uninstall.mjs               # 또는 에이전트에게 herdr-questions 제거를 요청
node uninstall.mjs --keep-state  # 같지만 질문 저장소는 남김
```

설치 스크립트가 바꾼 레이아웃의 탭 바를 되돌린 뒤 mod와 `<Herdr home>/questions`를 지웁니다(`--keep-state`가 없으면 저장소도). 다른 레이아웃이 아직 배지를 쓰면 mod를 남겨 둡니다. 그다음 `claude plugin uninstall herdr-questions@gun-marketplace` 또는 `codex plugin remove herdr-questions@gun-marketplace`로 플러그인을 제거합니다.

### 한계

- Windows의 Codex 프로세스는 Herdr 터미널과 연결된 살아 있는 프로세스 트리에 있어야 합니다. 분리되거나 부모가 종료된 데몬은 정확히 연결할 수 없습니다. 한 트리에 여러 기록이 열려 있으면 질문은 표시되지만 대상이 명확해질 때까지 답변을 차단합니다.
- 원격 연결이 끊겼거나 수집기가 응답하지 않는 호스트의 현재 질문은 조회할 수 없습니다. 다른 연결 호스트는 독립적으로 조회합니다.
- Codex의 비동기 질문(`request_user_input_async`)만 모읍니다. 승인 요청과 턴을 멈추는 질문은 Codex TUI에서 처리합니다.
- Codex 입력창의 안내 문구와 똑같은 글자의 초안은 화면에서 구분할 수 없어 빈 입력창으로 봅니다.
- 세션 기록에 질문이 남고 그 세션이 Herdr 터미널에서 실행 중일 때 질문을 찾습니다. 실행 중이 아닌 세션의 옛 질문은 가져오지 않습니다.
- 위 버전 기준의 Codex 기록 형식, 답변 형식, 하단 표시, `hc` 동작에 기댑니다. 이것들이 바뀌면 질문이 안 보이거나 전송이 거부될 수 있지만, 확인 없이 보내지는 않습니다.
- 답을 보내는 짧은 동안 로컬 프로세스 목록(`ps`)에 답 내용이 보입니다.
- `hc send`는 입력하는 순간 터미널 상태만 확인할 수 있고 대화나 입력창은 확인하지 못합니다. 위 확인을 직전에 하지만, 바로 그 순간 시작한 초안이나 `/clear`는 막지 못할 수 있습니다. 네이티브 답변이 먼저 보이면 대화 상자가 그 사실과 보내던 답도 입력됐을 수 있음을 알려 줍니다.
- 한 번도 확인되지 않은 세션이 두 번의 조회 사이(배지가 보일 때 5초)에 질문하고 종료하면 모으지 못합니다.

### 테스트

```bash
npm test          # 또는: node --test test/*.test.mjs
node test/catalog-check.mjs
```

테스트는 임시 폴더, 합성 기록, `hc`, `lsof`, `herdr-app` 대역 및 Windows Restart Manager의 합성 파일 검사를 사용합니다. 실제 Herdr나 Codex를 건드리지 않습니다. CI는 macOS, Linux, Windows에서 실행합니다.

### 라이선스

[MIT](LICENSE). 이 패키지는 Herdr나 OpenAI와 관계가 없습니다.
