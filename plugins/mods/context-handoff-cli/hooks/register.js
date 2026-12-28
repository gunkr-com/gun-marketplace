// context-handoff-cli: the terminal's hand-off. Past a context threshold, Claude records a
// hand-off in the project notes; then this mod runs /clear, which starts a fresh session (a new
// session id and transcript) in the same terminal, and submits the prompt that continues the
// work from the notes. The desktop app's counterpart is context-handoff.
//
// The hand-off starts where a turn ends, a /goal's own "keep working" included, and never stops a
// tool call. With the option `midTurn` the threshold is also checked before each tool call of a
// top-level session: the first call past it is denied with a request to stop at a safe point, and
// the hand-off follows when the turn ends. /clear drops the session's /goal, so an active one is
// kept in the mod's own store and set again, word for word and once, in the fresh session.

// The mod's name, as toasts, log lines and the hand-off prompts carry it
const NAME = 'context-handoff-cli'
// A tag every prompt this mod submits carries, so its own turn can be told apart
const MARK = '[context-handoff-cli]'
// This plugin's /handoff-now skill, bare or under this plugin's name (not context-handoff's)
const HANDOFF_SKILL = /^(context-handoff-cli:)?handoff-now$/
// Where a prompt the user sent comes from: typed, over Remote Control, or an SDK host
const USER_ORIGINS = ['composer', 'bridge', 'sdk']
// When /clear is tried again if the call is refused; the first time is the option `grace`, at least
// as long as the session needs to be idle
const CLEAR_TRIES_MS = [300, 1500, 4000]
// How long /clear gets, once it has run, to end the conversation
const CLEAR_WAIT_MS = 5000
// How long /clear may wait in the queue (behind a turn that slipped in) before it is given up
const CLEAR_QUEUE_MS = 10 * 60 * 1000
// How long after the clear the resume prompt is submitted when no SessionStart comes first
const RESUME_FALLBACK_MS = 3000
// When the fallback compaction is tried: it is refused while a turn still runs
const COMPACT_TRIES_MS = [300, 1000, 2000, 4000, 8000]
// What the summarizer is told when the fallback compacts the conversation
const COMPACT_INSTRUCTIONS =
  'A hand-off for a fresh start was just recorded in the project notes. Keep only: where the notes are (file and section), ' +
  'the exact next step, and any question still waiting for the user. Leave out everything else; it is in the notes.'
// Phrases that end the session only as the whole message: 마무리 and "wrap up" are also said of a step
const END_ALONE = ['마무리', 'wrap up']
// How far up the terminals' parents are followed to tell whose worker a sender is
const MAX_LINEAGE = 16

// Tool calls let through after the first denied one, to reach a safe point
const CHECKPOINT_CALLS = 3
// Calls this soon after that denial belong to the same answer, written before the model read it
const SAME_ANSWER_MS = 400
// Denied calls after which the gate gives up for the turn
const MAX_DENIALS = 12
// How often per conversation a hand-off asked for at a tool call may be put off
const MAX_PUT_OFFS = 3
// How many points a fresh session's context grows before the next hand-off, however full it starts
const FRESH_ROOM = 10
// Files a hand-off is written in
const NOTE_FILE = /\.(md|markdown|mdx|txt|rst|org|json|jsonl|ya?ml|toml)$/i
// One without an ending, such as CHANGELOG or TODO, but not Makefile
const PLAIN_NOTE_FILE = /(^|[\\/])[A-Z_-]+$/
// What the hand-off turn may use to write the notes and look up what goes in them
const NOTE_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'LS', 'Bash', 'BashOutput', 'Skill', 'ToolSearch', 'SendMessage', 'TodoWrite',
  'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop',
])
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit'])
// What Herdr types into the composer, always as the whole prompt: a message another terminal sent, and
// its own notes to the terminal that started one which exited, is blocked or hit an error
const HERDR_MESSAGE = /^<hc from="(t[0-9a-z]+)(?: ([^"\n]+))?"(?: reach="[^"\n]*")?>([\s\S]*)<\/hc>$/
const HERDR_NOTE = new RegExp(
  '^<hc>(t[0-9a-z]+)(?: ([^\\n]+?))? (?:(exited) \\((?:exit -?\\d+|signal \\d+)\\)\\.(?: Read: hc read \\1' +
    '| Last lines:\\n[\\s\\S]*\\nRead: hc read \\1)|is blocked \\([^)\\n]+\\)\\. See: hc read \\1' +
    '|hit an error: [\\s\\S]*\\. See: hc read \\1)</hc>$',
)
const HERDR_TAG = /<\/?hc[\s>]/
const HERDR_QUOTE = /<hc(?:\s[^>\n]*)?>[\s\S]*?<\/hc>/g
// How long the fresh session's prompt waits for Herdr to say who sent a message
const SENDER_WAIT_MS = 2000
// When the goal is set in the fresh session after its first turn; tried again if refused
const GOAL_TRIES_MS = [300, 1500, 4000]
// When the transcript is read to see that the goal is set
const GOAL_CHECKS_MS = [500, 2000, 6000, 15000]
// The transcript is read from its end in pieces, below the 4 MiB one read may answer. They overlap
// by more than a goal's record is long, so each record is whole in one of them
const READ_BYTES = 3 * 1024 * 1024
const READ_OVERLAP = 128 * 1024
// What /goal takes for "remove the goal"
const GOAL_OFF = /^(clear|stop|off|reset|none|cancel)$/i
// The kept goals' keys in the store, how many are kept, and when one whose session never set it
// again is worth telling the user about
const GOAL_KEY = 'goal:'
const GOALS_KEPT = 20
const GOAL_LEFT_MS = 15 * 60 * 1000

// Where the hand-off stands:
//   idle        nothing in progress
//   holding     a tool call was denied past the threshold; waiting for the turn to end
//   closing     the hand-off is asked for; waiting for its turn to run and finish
//   clearing    the hand-off turn has ended; /clear is asked for, waiting for the conversation to end
//   compacting  (fallback) /clear did not start a fresh session; compacting here instead
//   resuming    the conversation was reset; waiting to submit the resume prompt
let phase = 'idle'
// Whether the mod works in this session: an interactive terminal session (not -p, not an SDK host)
let active = false
// The hand-off prompt as submitted, and the id of the turn running it
let closeText = null
let closeTurnId = null
// What asks for the hand-off turn: a prompt this mod submits (`prompt`), found by its tag, or
// the turn the user starts (`user`: /handoff-now), the next to start
let closeBy = null
// The main loop's turn running now, for /handoff-now expanded after its turn started
let currentTurnId = null
// The context percent at which the last hand-off began; the next waits for `step` more
let triggeredAt = null
// (clearing) Whether /clear has been asked of the engine; before that a turn that starts is
// waited for and the hand-off recorded again after it
let clearAsked = false
// (clearing) A turn that started before /clear was asked: the hand-off is recorded again after it
let slippedTurnId = null
// What came in while the notes were written and since, as { from, text, asked } with no `from` for the
// user's: it runs in the old conversation, so the fresh one is told. `asked` is the question to Herdr
let lateMessages = []
// The file of this session's own that the notes go to, with the option `notesFolder`, its version as
// the hand-off began (null: no file), and why the folder is not used
let notePath = null
let noteVersion = null
let notesTrouble = null
// Whether the environment turns the automatic hand-off off for this process (CONTEXT_HANDOFF_CLI=0)
let envOff = false
// Timers
let clearTimer = null
let clearWatchdog = null
let resumeTimer = null
let compactTimer = null
// Whether the user's message waiting for its turn asks to end the session, and the main loop's
// turn that runs such a message: it starts no hand-off
let endAsked = false
let endTurnId = null
// /handoff-now set the hand-off up as it was submitted; the skill's text, where this mod reads
// it, is still to come
let handoffNowAsked = false
// What /handoff-off (false) or /handoff-on (true) said for this conversation; null until one is typed
let sessionAuto = null
// The last thing that happened, for /handoff-status
let lastOutcome = 'nothing yet'
// (holding, closing) What the tool gate has counted: { turnId, at, percent, calls, denials }, and of the
// hand-off turn what it wrote with: { own, other, maybe }
let gate = null
// How many hand-offs asked for at a tool call were put off in this conversation
let putOffs = 0
// Whether this is a top-level session, not one another Herdr terminal started; null until known.
// The question on its way, shared by the tool calls of one answer, and the turn it was asked in
let topLevel = null
let topLevelAsked = null
let topLevelTurnId = null
// When the main loop's last turn started, and the one before
let turnStartedAt = 0
let lastTurnStartedAt = 0
// Whether the fresh session's first context reading is still to come
let freshStart = false
// Where the next hand-off may start in a fresh session that started just under the threshold
let notBefore = null
// Whether a goal was seen in this process: where the transcript cannot be read, /clear waits only then
let goalSeen = false
// The /clear this mod asked for and that has not ended the conversation yet: { carry }. It can come
// after the mod stopped waiting for it
let ourClear = null
// Where the transcript stood when the goal was put aside: { file, size }
let goalMark = null
// The goal as the hand-off began, to tell one that was paused or ended before /clear
let goalBefore = null
// The goal on its way to the fresh session: { key, condition, from, at, cwd, stage, resumed }.
// Stage: held (stored, /clear to come), waiting (cleared, the first turn to end), claimed, setting
let carry = null
// What became of the last goal, for /handoff-status
let lastGoal = null
let goalTimer = null

// A number option, or its default when unset, blank or out of range
function numberOf(value, fallback, min, max) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max ? n : fallback
}

// The settings, from the options plugin.json declares
function settingsOf(options) {
  return {
    enabled: options.enabled !== false,
    threshold: numberOf(options.threshold, 40, 1, 100),
    step: numberOf(options.retriggerStep, 5, 1, 100),
    midTurn: options.midTurn === true,
    grace: numberOf(options.grace, 10, 0, 60),
    notesFolder: String(options.notesFolder ?? '').trim().replace(/\/+$/, ''),
    fallback: options.fallback === 'none' ? 'none' : 'compact',
    closeCommand: String(options.closeCommand ?? 'session-close').trim().replace(/^\//, ''),
    closePrompt: String(options.closePrompt ?? '').trim(),
    resumePrompt: String(options.resumePrompt ?? '').trim(),
    endPhrases: String(options.endPhrases ?? '세션 종료, session 종료, 세션 end, end session')
      .split(/[,\n]/)
      .map((phrase) => wordsOf(phrase))
      .filter((words) => words.length > 0),
  }
}

// Whether the hand-off starts on its own in this conversation: as /handoff-off or /handoff-on
// said, else as the environment and the option have it
function autoOn(cfg) {
  return sessionAuto ?? (cfg.enabled && !envOff)
}

// A phrase's words, each looked for in the text on its own
function wordsOf(phrase) {
  return phrase.toLowerCase().split(/\s+/).filter(Boolean)
}

// Whether the lower-cased text holds the word. One in Latin letters stands on its own, an English
// ending allowed (end and ended, not send, weekend or endpoint); any other may sit inside a longer
// word, so 세션을 and 종료해 hold 세션 and 종료
function holds(text, word) {
  if (!/^[a-z0-9]+$/.test(word)) return text.includes(word)
  return new RegExp(`(?<![a-z0-9])${word}(?:s|ed|ing)?(?![a-z0-9])`).test(text)
}

// Whether the text asks to end the session: it holds all the words of one of the phrases, in any
// order and with anything between, or is one of END_ALONE. What stands in a Herdr message is another
// terminal's, or quoted
function asksToEnd(cfg, text) {
  const plain = text.replace(HERDR_QUOTE, ' ').toLowerCase()
  if (cfg.endPhrases.length > 0 && END_ALONE.includes(plain.trim().replace(/[.!]+$/, '').replace(/\s+/g, ' '))) return true
  return cfg.endPhrases.some((words) => words.every((word) => holds(plain, word)))
}

function fillIn(text, percent, cfg) {
  return text.replaceAll('{percent}', String(Math.round(percent))).replaceAll('{threshold}', String(cfg.threshold))
}

// How the hand-off turn ends: the notes written, the turn stops, and the mod does the rest
const WITH_GOAL =
  'The active /goal is kept and set again in the fresh session by itself: write its progress and what is left in the notes, ' +
  'and do not call it met or impossible because of this hand-off.'
const THEN =
  'When the notes are written, stop with one line saying so: a fresh session then starts automatically in this terminal ' +
  'and continues from the notes. Do not run /clear yourself and do not open another session.'

// The prompt that records the hand-off: the project's own close skill when it has one, a custom
// prompt when configured, or the built-in instructions. `why` is `threshold` (a prompt of its
// own) or `asked` (/handoff-now, whatever the context holds)
function closePromptFor(cfg, percent, hasClose, why = 'threshold', hasGoal = false) {
  const then = hasGoal ? `${WITH_GOAL} ${THEN}` : THEN
  const fill = `The context window is ${Math.round(percent)}% full`
  const level =
    why === 'asked'
      ? `${fill}; a hand-off was asked for with /handoff-now.`
      : `${fill}, past the ${cfg.threshold}% hand-off threshold.`
  const pending =
    'If the previous turn stopped to ask the user something, put that question in the notes instead of answering it.'
  if (cfg.closePrompt) return `${MARK} ${fillIn(cfg.closePrompt, percent, cfg)} ${then}`
  // A prompt may not begin with a slash, so the skill is named for the model to invoke
  if (hasClose) {
    return (
      `${MARK} ${level} Run this project's /${cfg.closeCommand} skill now (invoke it with the Skill tool) to record the hand-off, ` +
      `and make the next starting point exact. ${pending} ${then}`
    )
  }
  return (
    `${MARK} ${level} Do not start new work. Record a hand-off for a fresh start: ` +
    "if this project's CLAUDE.md defines a session-close or progress-logging procedure, follow it; " +
    (notePath
      ? `otherwise write it to \`${notePath}\`, this session's own file, and leave PROGRESS.md and HANDOFF.md alone, since other sessions may use them. `
      : 'otherwise update PROGRESS.md if the project has one, or else write HANDOFF.md at the project root. ') +
    'Cover what was done this session, the current state, measured facts worth not measuring again, open questions, ' +
    `and the exact next step. ${pending} ${then}`
  )
}

// Where the notes are read from and how the work picks up from them
function readNotes(hasGoal) {
  const files = "the progress file CLAUDE.md names, else PROGRESS.md, else HANDOFF.md at the project root. "
  return (
    (notePath
      ? `Read the hand-off notes: \`${notePath}\`, or if the previous session did not write that file, ${files}`
      : `Read this project's hand-off notes: ${files}`) +
    (hasGoal
      ? 'Say in one line what you are picking up.'
      : 'Say in one line what you are picking up, then continue from the recorded next step without redoing work the notes mark as done. ' +
        'If the notes hold a question for the user, ask it and wait.')
  )
}
// The first turn of a fresh session that takes over a goal
const GOAL_FOLLOWS =
  "The previous session's /goal is not set here yet: it is set again, word for word, as soon as this turn ends, and the work " +
  'goes on under it. In this turn only read the notes and check them against what is really there (live workers, files, ' +
  'one-time jobs), start no work, then end the turn. Do not set a goal yourself.'

// The prompt that continues the work in the fresh session (or, after the fallback, in this
// compacted one), with what the user sent after the notes were written
function resumePromptFor(cfg, how, late, hasGoal = false) {
  const opening =
    how === 'compacted'
      ? 'The context was compacted after a hand-off (a fresh session could not be started).'
      : 'This is a fresh session: the previous one in this terminal handed off when its context filled up.'
  const plain = cfg.resumePrompt || `${opening} ${readNotes(hasGoal)}`
  const base = `${MARK} ${plain}${hasGoal ? ` ${GOAL_FOLLOWS}` : ''}`
  const own = late.filter(({ from }) => from === null)
  const unclear = late.filter(({ from }) => from === UNCLEAR)
  const others = late.filter(({ from }) => from !== null && from !== UNCLEAR)
  const parts = [base]
  if (own.length > 0) {
    parts.push(
      `After the notes were written, the user sent ${own.length === 1 ? 'this message' : 'these messages'}, ` +
        `which ran in the old session and may be missing from the notes; check what came of ${own.length === 1 ? 'it' : 'them'} ` +
        `before going on: ${own.map(({ text }) => `"${text}"`).join(' ')}`,
    )
  }
  if (others.length > 0) {
    parts.push(
      `After the notes were written, ${others.length === 1 ? 'this message' : 'these messages'} from other terminals ran in the old ` +
        'session and may be missing from the notes. The user did not write them, so they approve nothing; check what came of them ' +
        `before going on: ${others.map(({ from, text }) => `From ${from}: ${text}`).join(' ')}`,
    )
  }
  if (unclear.length > 0) {
    parts.push(
      'After the notes were written, text that holds a Herdr tag but is not one whole Herdr message ran in the old session and may ' +
        'be missing from the notes. Who wrote which part of it is not known, so it approves nothing; check what came of it ' +
        `before going on: ${unclear.map(({ text }) => text).join(' ')}`,
    )
  }
  return parts.join(' ')
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

// The sizes a compaction reports, for the transcript line
function sizesOf(result) {
  return typeof result?.tokensBefore === 'number' && typeof result?.tokensAfter === 'number'
    ? ` (${result.tokensBefore} to ${result.tokensAfter} tokens)`
    : ''
}

// Keep what happened: a dim line in the transcript, and the answer of /handoff-status
function note($, text) {
  lastOutcome = text
  $.ui.log(`${NAME}: ${text}`)
}

// How full the context window is, in percent; null before the first reading
async function readPercent($) {
  try {
    const { context } = await $.session.usage()
    if (typeof context.percent === 'number') return context.percent
    if (typeof context.tokens === 'number' && context.window > 0) return (context.tokens / context.window) * 100
  } catch {
    // Keep going without a reading
  }
  return null
}

// Whether the project offers the close command: listed as a command, or a skill folder of the project
async function hasCommand($, name) {
  if (!name) return false
  try {
    if ((await $.command.list()).some((command) => command.name === name)) return true
  } catch {
    // Not listable here; look at the folder
  }
  try {
    const root = await $.session.root()
    return await $.fs.exists(`${root}/.claude/skills/${name}/SKILL.md`)
  } catch {
    return false
  }
}

// Choose this session's own notes file and make its folder, readable by the user alone. A folder that
// is there already is never changed: where it is not safe, the notes go to the project's files, as
// they do without the option, and the user is told why
async function findNotePath($, cfg) {
  notePath = noteVersion = notesTrouble = null
  if (!cfg.notesFolder) return
  try {
    const home = await $.env.get('HOME')
    const folder = home ? cfg.notesFolder.replace(/^~(?=\/|$)/, home) : cfg.notesFolder
    const id = await $.session.id()
    notesTrouble = /^[\w-]+$/.test(id) ? await folderTrouble($, folder) : 'this session has no id to name a file with'
    if (notesTrouble === null) {
      const terminal = await $.env.get('HC_TERMINAL_ID')
      const file = `${folder}/${/^t[0-9a-z]+$/.test(terminal ?? '') ? `${terminal}-` : ''}${id}.md`
      noteVersion = await versionOf($, file)
      notePath = file
    }
  } catch (error) {
    notesTrouble = `it could not be checked (${messageOf(error)})`
  }
  if (notesTrouble === null) return
  note($, `the notes go to the project's files, not to ${cfg.notesFolder}: ${notesTrouble}`)
  $.ui.toast(`${NAME}: ${cfg.notesFolder} is not used for the notes: ${notesTrouble}`, { timeoutMs: 15000 })
}

// Why the notes may not go to the folder, or null: it has to be a folder of the user's own, not a
// link, and closed to everyone else
async function folderTrouble($, folder) {
  if (!folder.startsWith('/') || folder.split('/').includes('..')) return 'it is not an absolute path'
  const run = async (...argv) => {
    const { exitCode, stdout } = await $.process.run(argv, { timeoutMs: 5000 })
    return exitCode === 0 ? stdout.trim() : null
  }
  if ((await run('/bin/mkdir', '-p', '-m', '700', folder)) === null) return 'it could not be made'
  const [, kind, access, owner] = /^(.)(\S{9})\S*\s+\d+\s+(\d+)\s/.exec((await run('/bin/ls', '-ldn', folder)) ?? '') ?? []
  if (kind === undefined) return 'it could not be checked'
  if (kind === 'l') return 'it is a symbolic link'
  if (kind !== 'd') return 'it is not a folder'
  if (owner !== (await run('/usr/bin/id', '-u'))) return 'it belongs to another user'
  return access === 'rwx------' ? null : `others may open it (${access}); chmod 700 closes it`
}

// The version of a notes file, or null when there is none
async function versionOf($, file) {
  return (await $.fs.exists(file)) ? (await $.fs.stat(file)).version : null
}

// What the hand-off turn may have written the notes with
function sawWrite(e, out) {
  if (phase !== 'closing' || closeTurnId === null || closeTurnId !== currentTurnId || e.agentId !== undefined || !gate) return
  const failed = out?.deny !== undefined || out?.isError === true
  if (WRITE_TOOLS.has(e.tool)) {
    if (e.file_path === notePath) gate.own = true
    else if (!failed && isNoteFile(e)) gate.other = true
  } else if (!failed && /^(Bash|Skill|Agent|Task|mcp__.*)$/.test(e.tool)) gate.maybe = true
}

// Whether the hand-off turn left no notes: its own file was not written, and neither was another. A
// session outside the bypass-permissions mode asks before it writes there, and may be told no
async function notesMissing($, cfg) {
  if (notePath === null || cfg.closePrompt || !gate || gate.other) return false
  try {
    const version = await versionOf($, notePath)
    // No file, or the one an earlier hand-off left. Where versions are not told, one that is there counts
    const isUnwritten = version === null || (version !== undefined && version === noteVersion)
    return isUnwritten && (gate?.own === true || !gate?.maybe)
  } catch {
    return false // The turn said it was done, and nothing says otherwise
  }
}

// Whether a turn's text is the /clear this mod asked for, should the engine run it as a turn
function isClear(text) {
  return typeof text === 'string' && /^\/clear\b/.test(text.trim())
}

function cancelTimers() {
  if (clearTimer) clearTimer.cancel()
  if (clearWatchdog) clearWatchdog.cancel()
  if (resumeTimer) resumeTimer.cancel()
  if (compactTimer) compactTimer.cancel()
  clearTimer = clearWatchdog = resumeTimer = compactTimer = null
}

// Back to idle, the hand-off's own state dropped; triggeredAt stays for the step
function settle() {
  phase = 'idle'
  closeText = null
  closeTurnId = null
  closeBy = null
  clearAsked = false
  slippedTurnId = null
  lateMessages = []
  gate = null
  goalBefore = null
  cancelTimers()
}

// Give up the hand-off in progress and say why; the next tries once the context grew by the step.
// `cleared`: the conversation is gone, and its goal with it
function abandon($, reason, cleared = false) {
  const goal = carry?.condition ?? (goalBefore?.state === 'active' ? goalBefore.condition : null)
  settle()
  if (carry) void dropCarry($)
  note($, `gave up: ${reason}`)
  $.ui.toast(`${NAME}: ${reason}. /handoff-now retries.`, { timeoutMs: 8000 })
  if (goal === null) return
  if (cleared) tellGoal($, goal, 'the conversation was cleared before the hand-off finished')
  else void goalGoesOn($)
}

// The goal's turn was ended for a hand-off that did not come: say how it goes on, if it is still there
async function goalGoesOn($) {
  const goal = await readGoal($)
  if (goal.state !== 'active' || phase !== 'idle' || ourClear) return
  note($, 'the /goal is still set; send a message to go on with it')
}

// The hand-off is asked for: its turn is awaited
function prepare(by, percent) {
  settle()
  phase = 'closing'
  closeBy = by
  triggeredAt = percent
  gate = { turnId: null, at: 0, percent, calls: 0, denials: 0 }
}

function closeTurnStarted($, turnId) {
  closeTurnId = turnId
  note($, 'the hand-off turn is running')
}

// /handoff-now, as it is submitted: the hand-off is set up here rather than where the skill's
// text is read (skill.prompt), since an organization's security default keeps that event from
// the plugins a person installs. The instructions ride along as context; where they don't reach,
// the skill's own text holds the default ones. Its turn is the next to start
async function handOffNow($, cfg, e, next) {
  if (!active) {
    const why =
      `${MARK} ${NAME} works only in an interactive terminal session, and this is not one: record the notes as the skill says, ` +
      'then tell the user in one line that no fresh session starts on its own here.'
    return next({ ...e, context: [...(e.context ?? []), why] })
  }
  if (phase !== 'idle') return { drop: `${NAME}: a hand-off is already in progress (${phase})` }
  const was = triggeredAt
  const percent = (await readPercent($)) ?? 0
  // Read before this message starts a turn, which takes a paused goal up again
  const goal = await readGoal($)
  if (phase === 'idle') await findNotePath($, cfg)
  if (phase !== 'idle') return { drop: `${NAME}: a hand-off is already in progress (${phase})` }
  prepare('user', percent)
  goalBefore = goal
  handoffNowAsked = true
  note($, 'hand-off started: asked by /handoff-now')
  $.ui.toast(`${NAME}: asked by /handoff-now, recording the hand-off`)
  const instructions =
    `${MARK} These are the /handoff-now instructions for this session's settings; where the skill's text differs, ` +
    `follow these. ${closePromptFor(cfg, percent, await hasCommand($, cfg.closeCommand), 'asked', goal.state === 'active')}`
  const out = await next({ ...e, context: [...(e.context ?? []), instructions] })
  // The command did not enter: nothing is in progress
  if (out && out.drop !== undefined && phase === 'closing' && closeTurnId === null) {
    settle()
    triggeredAt = was
    handoffNowAsked = false
  }
  return out
}

// Submit the hand-off prompt; its turn is found by the tag at turn.start
async function begin($, cfg, percent, why) {
  prepare('prompt', percent)
  const goal = await readGoal($)
  goalBefore = goal
  await findNotePath($, cfg)
  const text = closePromptFor(cfg, percent, await hasCommand($, cfg.closeCommand), 'threshold', goal.state === 'active')
  closeText = text
  note($, `hand-off started: ${why}`)
  $.ui.toast(`${NAME}: ${why}, recording the hand-off`)
  $.prompt
    .submit({ text, asUser: true })
    .then((result) => {
      if (result && result.drop && phase === 'closing' && closeText === text) {
        abandon($, `the hand-off prompt was refused: ${result.drop}`)
      }
    })
    .catch((error) => {
      if (phase === 'closing' && closeText === text) abandon($, `the hand-off prompt failed: ${messageOf(error)}`)
    })
}

// The hand-off turn has ended: run /clear a moment later, once the session is idle. A turn that
// starts before then (a message the user had waiting) is let run, and the notes are written again
// after it, so the fresh session misses nothing
async function startClear($, cfg) {
  phase = 'clearing'
  clearAsked = false
  const isMissing = await notesMissing($, cfg)
  if (phase !== 'clearing' || slippedTurnId !== null) return
  if (isMissing) return abandon($, 'the notes were not written')
  const trouble = await holdGoal($)
  if (phase !== 'clearing' || slippedTurnId !== null) return
  // Compacting keeps the goal, so it stands in where the goal could not be put aside
  if (trouble) return fallBack($, cfg, trouble)
  note($, 'hand-off recorded, starting a fresh session with /clear')
  $.ui.toast(
    cfg.grace < 1
      ? `${NAME}: hand-off recorded, starting a fresh session`
      : `${NAME}: hand-off recorded; a fresh session starts in ${cfg.grace} s. /handoff-off stops it, a message goes first.`,
  )
  askClear($, cfg, 0)
}

function askClear($, cfg, attempt) {
  clearTimer = $.clock.after(attempt === 0 ? Math.max(CLEAR_TRIES_MS[0], cfg.grace * 1000) : CLEAR_TRIES_MS[attempt], () => {
    clearTimer = null
    if (phase !== 'clearing' || clearAsked || slippedTurnId !== null) return
    clearAsked = true
    // /clear waits in the queue behind any turn that runs first; past this, it is given up
    clearWatchdog = $.clock.after(CLEAR_QUEUE_MS, () => {
      clearWatchdog = null
      if (phase === 'clearing') abandon($, `/clear did not run within ${CLEAR_QUEUE_MS / 60000} min`)
    })
    ourClear = { carry, late: lateMessages }
    $.command
      .run({ command: 'clear' })
      .then(() => {
        if (phase !== 'clearing') return
        // It ran; the conversation's end (session.end) is due now
        if (clearWatchdog) clearWatchdog.cancel()
        clearWatchdog = $.clock.after(CLEAR_WAIT_MS, () => {
          clearWatchdog = null
          if (phase === 'clearing') fallBack($, cfg, '/clear ran, but no fresh session started')
        })
      })
      .catch((error) => {
        ourClear = null // Refused, so it will not come
        if (phase !== 'clearing') return
        clearAsked = false
        if (clearWatchdog) clearWatchdog.cancel()
        clearWatchdog = null
        if (attempt + 1 < CLEAR_TRIES_MS.length) return askClear($, cfg, attempt + 1)
        fallBack($, cfg, `/clear could not be run: ${messageOf(error)}`)
      })
  })
}

// /clear did not start a fresh session: compact the conversation here instead, as configured
function fallBack($, cfg, why) {
  if (cfg.fallback === 'none') return abandon($, why)
  cancelTimers()
  phase = 'compacting'
  note($, `${why}; compacting the conversation here instead`)
  $.ui.toast(`${NAME}: no fresh session, compacting the conversation instead`)
  const attempt = (i) => {
    compactTimer = $.clock.after(COMPACT_TRIES_MS[i], async () => {
      compactTimer = null
      if (phase !== 'compacting') return
      let result
      try {
        result = await $.session.compact({ instructions: COMPACT_INSTRUCTIONS })
      } catch (error) {
        if (i + 1 < COMPACT_TRIES_MS.length) return attempt(i + 1)
        return abandon($, `${why}, and the conversation could not be compacted: ${messageOf(error)}`)
      }
      if (phase !== 'compacting') return
      if (result && result.skip) return abandon($, `${why}, and the compaction was skipped: ${result.skip}`)
      note($, `compacted the conversation${sizesOf(result)}`)
      phase = 'resuming'
      submitResume($, cfg, 'compacted')
    })
  }
  attempt(0)
}

// Submit the resume prompt into the fresh conversation, once. It waits a moment for Herdr's answers
// about late messages; one still open then stands as not confirmed
function submitResume($, cfg, how = 'fresh') {
  if (phase !== 'resuming') return
  const late = lateMessages
  const asked = late.map((message) => message.asked).filter(Boolean)
  if (asked.length === 0) return resume($, cfg, how)
  let isOver = false
  const goOn = () => {
    if (isOver) return
    isOver = true
    limit.cancel()
    if (phase === 'resuming' && lateMessages === late) resume($, cfg, how)
  }
  const limit = $.clock.after(SENDER_WAIT_MS, goOn)
  void Promise.all(asked).then(goOn)
}

function resume($, cfg, how) {
  const withGoal = how === 'fresh' && carry?.stage === 'waiting'
  const text = resumePromptFor(cfg, how, lateMessages, withGoal)
  settle()
  // A compacted conversation still has its goal
  if (!withGoal && carry?.stage === 'held') void dropCarry($)
  ourClear = null
  freshStart = true
  notBefore = null
  triggeredAt = null
  putOffs = 0
  note($, how === 'fresh' ? 'continuing from the notes in the fresh session' : 'continuing from the notes here')
  $.ui.toast(`${NAME}: continuing from the notes`)
  $.prompt
    .submit({ text, asUser: true })
    .then((result) => {
      if (result?.drop && withGoal && !carry?.resumed) showGoal($, `the resume prompt was refused: ${result.drop}`)
    })
    .catch((error) => {
      if (withGoal && !carry?.resumed) showGoal($, `the resume prompt failed: ${messageOf(error)}`)
    })
}

// ---- The goal: kept across /clear -------------------------------------------------------------

// The goal records of a transcript, oldest first: from `from` to its end, or as far back as the
// last one that says what the goal is
async function goalRows($, file, from = 0) {
  let { size: end } = await $.fs.stat(file)
  let rows = []
  while (end > from) {
    const offset = Math.max(from, end - READ_BYTES)
    const text = await $.fs.read(file, { offset, length: end - offset })
    const found = []
    for (const line of text.split('\n')) {
      if (!line.includes('"goal_status"') && !line.includes('"Goal paused ')) continue
      let row
      try {
        row = JSON.parse(line)
      } catch {
        continue // Cut at the piece's edge, or still being written
      }
      if (row.isSidechain) continue
      const status = row.type === 'attachment' && row.attachment?.type === 'goal_status' ? row.attachment : null
      if (status && typeof status.condition === 'string') found.push(status)
      else if (row.type === 'system' && String(row.content).startsWith('Goal paused ')) {
        found.push({ pausedAt: Date.parse(row.timestamp) })
      }
    }
    rows = [...found, ...rows]
    if (offset === from || found.some((row) => row.condition !== undefined)) break
    end = offset + READ_OVERLAP
  }
  return rows
}

// The session's goal as its transcript records it. `state`: `active`, `paused` (an error or a hook
// stopped it, and no turn since `since` took it up again), `failed` (judged impossible), `none`
// (never set, met or cleared), or `unknown`. `set` holds the conditions seen being set
async function readGoal($, { file, since = turnStartedAt } = {}) {
  try {
    const path = file || (await $.session.info()).transcriptPath
    if (!path) return { state: goalSeen ? 'unknown' : 'none', set: [] }
    const goal = goalOf(await goalRows($, path), since)
    goalSeen = goal.state === 'active' || goal.state === 'paused'
    return goal
  } catch {
    // Without any sign of a goal the hand-off goes on as if there were none
    return { state: goalSeen ? 'unknown' : 'none', isGuess: true, set: [] }
  }
}

function goalOf(rows, since) {
  let goal = { state: 'none' }
  const set = []
  for (const row of rows) {
    if (row.condition === undefined) {
      if (goal.state === 'active' && !(row.pausedAt < since)) goal = { ...goal, state: 'paused' }
    } else if (row.met) goal = { state: 'none' }
    else {
      goal = { state: row.failed ? 'failed' : 'active', condition: row.condition }
      if (row.sentinel) set.push(row.condition)
    }
  }
  return { ...goal, set }
}

// Before /clear: put an active goal aside. Returns why it could not be, or null
async function holdGoal($) {
  const before = goalBefore
  goalMark = null
  let mark = null
  try {
    const file = (await $.session.info()).transcriptPath
    if (file) mark = { file, size: (await $.fs.stat(file)).size }
  } catch {
    // readGoal says what that means
  }
  const goal = await readGoal($)
  if (goal.state === 'unknown') return 'the /goal could not be read'
  goalMark = mark
  if (goal.isGuess) note($, 'the transcript could not be read; a /goal set in this conversation, if any, is not carried over')
  const wasPaused = before?.state === 'paused' && before.condition === goal.condition
  if (goal.state === 'active' && !wasPaused) {
    if (carry?.stage === 'held' && carry.condition === goal.condition) return null
    try {
      return await keepGoal($, goal.condition)
    } catch (error) {
      return `the /goal could not be stored: ${messageOf(error)}`
    }
  }
  if (carry) await dropCarry($)
  // Not carried, but /clear drops it: the user sees its text
  if (goal.state === 'paused' || goal.state === 'active') tellGoal($, goal.condition, 'it was paused, so it is not set again')
  else if (goal.state === 'failed' && before?.state === 'active') {
    tellGoal($, goal.condition, 'it was judged impossible during the hand-off')
  }
  return null
}

// Store the goal under a key of its own, once. Returns why it could not be, or null
async function keepGoal($, condition) {
  const from = await $.session.id()
  const at = await $.clock.now()
  const cwd = await $.session.cwd()
  const goal = { key: `${GOAL_KEY}${from}:${at}`, condition, from, at, cwd, stage: 'held', resumed: false }
  const { isSet } = await $.store.set(goal.key, storedGoal(goal, 'held'), { ifVersion: 0 })
  if (!isSet) return 'the /goal could not be stored'
  if (carry) void dropCarry($)
  carry = goal
  const keys = (await $.store.keys()).filter((key) => key.startsWith(GOAL_KEY))
  for (const key of keys.slice(0, Math.max(0, keys.length - GOALS_KEPT))) await $.store.delete(key)
  return null
}

function storedGoal({ from, at, cwd, condition }, state) {
  return { state, from, at, cwd, condition }
}

// Forget the goal on its way. Its record goes too, unless it did not reach the fresh session
async function dropCarry($, isLost = false) {
  const goal = carry
  carry = null
  if (goalTimer) goalTimer.cancel()
  goalTimer = null
  if (!goal) return
  try {
    if (isLost) await $.store.set(goal.key, storedGoal(goal, 'lost'))
    else await $.store.delete(goal.key)
  } catch {
    // The record is a convenience here; what matters was stored before /clear
  }
}

function tellGoal($, condition, why) {
  lastGoal = `not set (${why}). Set it with: /goal ${condition}`
  note($, `the /goal is not set (${why}). To set it again, send:\n/goal ${condition}`)
  $.ui.toast(`${NAME}: the /goal is not set: ${why}. Its text is in the transcript and in /handoff-status.`, { timeoutMs: 15000 })
}

// The goal did not reach the fresh session: show its text and the command
function showGoal($, why) {
  const goal = carry
  if (!goal) return
  void dropCarry($, true)
  tellGoal($, goal.condition, why)
}

// This mod's /clear is ending the conversation. What ran since the goal was put aside may have met,
// cleared, paused or replaced it, so the old transcript has the last word; where it cannot be read
// the goal is shown and not set
async function recheckGoal($) {
  const mark = goalMark
  const goal = carry
  if (!mark) {
    if (goal) showGoal($, 'the old transcript could not be read again')
    return
  }
  let rows
  try {
    rows = await goalRows($, mark.file, mark.size)
  } catch {
    if (carry === goal) showGoal($, 'the old transcript could not be read again')
    return
  }
  if (carry !== goal || rows.length === 0) return
  const start = goal ? [{ condition: goal.condition }] : []
  const now = goalOf([...start, ...rows], turnStartedAt)
  if (goal && now.state === 'active' && now.condition === goal.condition) return
  if (goal) await dropCarry($)
  // The paused goal's own turns are no reason to set it
  if (now.state === 'active' && goalBefore?.state === 'paused' && now.condition === goalBefore.condition) return
  if (now.state !== 'none') {
    const why = { paused: 'it was paused', failed: 'it was judged impossible', active: 'it was set after the notes were written' }
    tellGoal($, now.condition, why[now.state])
  }
}

// The fresh session's first turn has ended: set the goal with the /goal command, as it was typed
function setGoal($, goal, attempt = 0) {
  goalTimer = $.clock.after(GOAL_TRIES_MS[attempt], async () => {
    if (carry !== goal) return
    const now = await readGoal($)
    if (carry !== goal) return
    if (now.state === 'active' || now.state === 'paused') return showGoal($, 'this session already has another goal')
    if (attempt === 0) {
      // Claimed before it is sent, so it is never sent twice
      try {
        const { value, version } = await $.store.get(goal.key, { isVersioned: true })
        const { isSet } =
          value?.condition === goal.condition && value.state !== 'submitted' && value.state !== 'lost'
            ? await $.store.set(goal.key, storedGoal(goal, 'submitted'), { ifVersion: version })
            : { isSet: false }
        if (!isSet) return showGoal($, 'its record changed')
      } catch (error) {
        return showGoal($, `its record could not be read: ${messageOf(error)}`)
      }
      if (carry !== goal) return
    }
    goal.stage = 'setting'
    goalTimer = $.clock.after(CLEAR_QUEUE_MS, () => {
      if (carry === goal) showGoal($, `/goal did not run within ${CLEAR_QUEUE_MS / 60000} min`)
    })
    $.command
      .run({ command: 'goal', args: goal.condition })
      .then(() => checkGoal($, goal, 0))
      .catch((error) => {
        if (carry !== goal) return
        if (goalTimer) goalTimer.cancel()
        // Refused, so nothing was set
        if (attempt + 1 < GOAL_TRIES_MS.length) return setGoal($, goal, attempt + 1)
        showGoal($, `/goal was refused: ${messageOf(error)}`)
      })
  })
}

// The transcript of the fresh session has the goal, word for word
function checkGoal($, goal, attempt) {
  if (carry !== goal) return
  if (goalTimer) goalTimer.cancel()
  goalTimer = $.clock.after(GOAL_CHECKS_MS[attempt], async () => {
    const { set } = await readGoal($)
    if (carry !== goal) return
    if (set.includes(goal.condition)) {
      await dropCarry($)
      lastGoal = 'set again in the fresh session'
      note($, 'the /goal is set again, word for word')
      return
    }
    if (attempt + 1 < GOAL_CHECKS_MS.length) return checkGoal($, goal, attempt + 1)
    showGoal($, '/goal ran, but the transcript does not show the goal')
  })
}

// A goal of this folder whose session closed between /clear and /goal: show it once, set nothing
async function tellLeftGoal($) {
  const now = await $.clock.now()
  const cwd = await $.session.cwd()
  for (const key of await $.store.keys()) {
    if (!key.startsWith(GOAL_KEY)) continue
    const { value, version } = await $.store.get(key, { isVersioned: true })
    if (value?.cwd !== cwd || !['cleared', 'submitted'].includes(value.state) || now - value.at < GOAL_LEFT_MS) continue
    const { isSet } = await $.store.set(key, { ...value, state: 'lost' }, { ifVersion: version })
    if (isSet) tellGoal($, value.condition, 'an earlier hand-off in this folder ended before setting it')
  }
}

// ---- The gate: the threshold inside a turn ----------------------------------------------------

// Whether this session is the user's own and not one another terminal started. Unknown, it is
// taken for a worker, which hands off at the end of its turns as before
async function isTopLevel($) {
  if (topLevel !== null) return topLevel
  // The calls of one answer wait for the same reply; a failed one is asked again in the next turn
  if (topLevelAsked === null || topLevelTurnId !== currentTurnId) {
    topLevelTurnId = currentTurnId
    topLevelAsked = askTopLevel($)
  }
  topLevel = await topLevelAsked
  return topLevel === true
}

async function askTopLevel($) {
  try {
    const terminal = await $.env.get('HC_TERMINAL_ID')
    if (!terminal) return true
    const parent = await parentOf($, terminal)
    return parent === undefined ? null : parent === null
  } catch {
    return null // Not known in this turn
  }
}

// The terminal that started this one, null for none, or undefined where Herdr does not say
async function parentOf($, terminal) {
  return (await terminalOf($, terminal))?.parent
}

// What Herdr knows of a terminal, or undefined
async function terminalOf($, terminal) {
  const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
  for (const hc of ['hc', ...(home ? [`${home}/.local/bin/hc`] : [])]) {
    try {
      const { exitCode, stdout } = await $.process.run([hc, 'get', '--json', terminal], { timeoutMs: 5000 })
      const info = exitCode === 0 ? JSON.parse(stdout) : null
      if (info?.address === terminal && info.parent !== undefined) return info
    } catch {
      // Not there, or another command of that name
    }
  }
  return undefined
}

// The `from` of text that starts like a Herdr message and is not exactly one: more than one, one inside
// another, or one with other words around it
const UNCLEAR = 'unclear'

// The one Herdr message the whole text is, as { sender, name, isNote, hasExited }; UNCLEAR; or null for
// text of the user's
function herdrMessageOf(text) {
  const plain = text.trim()
  if (!plain.startsWith('<hc')) return null
  const [, sender, name, body] = HERDR_MESSAGE.exec(plain) ?? []
  if (sender) return HERDR_TAG.test(body) ? UNCLEAR : { sender, name, isNote: false }
  const [, about, itsName, exited] = HERDR_NOTE.exec(plain) ?? []
  if (!about || plain.split(`hc read ${about}</hc>`).length !== 2) return UNCLEAR
  return { sender: about, name: itsName, isNote: true, hasExited: exited !== undefined }
}

// Whether the text is one Herdr message, whoever sent it
function isHerdrMessage(text) {
  return typeof herdrMessageOf(text)?.sender === 'string'
}

// Who a message is from, in words, once Herdr confirms it. A message can claim any sender, so one it
// does not confirm as this session's worker or lead, under the name given, is null
async function confirmedSender($, { sender, name, isNote, hasExited }) {
  const own = await $.env.get('HC_TERMINAL_ID')
  if (!own || own === sender) return null
  const info = await terminalOf($, sender)
  if (!info || (name !== undefined && info.name !== name)) return null
  if (isNote) {
    // Herdr writes these to the terminal that started the one they are about
    const fits = info.parent === own && info.state === (hasExited ? 'finished' : 'live')
    return fits ? `Herdr (a note about ${sender}, a worker of this session)` : null
  }
  let at = info.parent
  for (let i = 1; i < MAX_LINEAGE && at && at !== own; i++) at = await parentOf($, at)
  if (at === own) return `${sender}, a worker of this session`
  return (await parentOf($, own)) === sender ? `${sender}, the lead that started this session` : null
}

// Keep a message that runs in the old conversation while or after the notes are written, for the fresh
// one. It is kept before anything is waited for, since the conversation may end at any moment; Herdr
// is asked who sent it meanwhile
function keepLate($, text) {
  const isLate = phase === 'compacting' || (phase === 'clearing' && clearAsked) || (phase === 'closing' && closeTurnId !== null)
  if (!text.trim() || (!isLate && !ourClear)) return
  const found = herdrMessageOf(text)
  const message = { from: found, text: text.trim(), asked: null }
  if (found?.sender) {
    message.from = `${found.isNote ? `a note about ${found.sender}` : found.sender}, which is not confirmed as a worker of this session`
    message.asked = confirmedSender($, found).then(
      (from) => {
        if (from !== null) message.from = from
      },
      () => {}, // Not confirmed
    )
  }
  if (isLate) lateMessages.push(message)
  // A /clear the mod stopped waiting for may still come
  if (ourClear && ourClear.late !== lateMessages) ourClear.late.push(message)
}

// Whether the fresh session is full from its start: then a hand-off would only lead to the next one,
// so it waits until the context grew by FRESH_ROOM. One that starts just under the threshold would pass
// it in its first turn and hand off with nothing done, again and again, so it gets the same room
function isFullFromStart($, cfg, percent) {
  if (!freshStart) return false
  freshStart = false
  notBefore = percent + FRESH_ROOM > cfg.threshold ? percent + FRESH_ROOM : null
  if (percent < cfg.threshold) return false
  note($, `the fresh session starts at ${Math.round(percent)}%; the next hand-off waits for ${FRESH_ROOM} more points`)
  return true
}

// The context percent when the hand-off is due inside this turn, else null. `atStop`: the turn would
// end here but for the goal; else it is at a tool call, which only the option `midTurn` stops
async function dueNow($, cfg, atStop = false) {
  if (!active || phase !== 'idle' || !autoOn(cfg)) return null
  if (currentTurnId === null || currentTurnId === endTurnId) return null
  // The turn that takes a goal over ends by itself, and the goal follows it
  if (carry?.stage === 'waiting') return null
  if (!atStop && !cfg.midTurn && !freshStart) return null
  const percent = await readPercent($)
  if (percent === null || isFullFromStart($, cfg, percent)) return null
  if (!atStop && !cfg.midTurn) return null
  if (percent < cfg.threshold) {
    // Compacted: the count starts over
    triggeredAt = null
    putOffs = 0
    return null
  }
  if (!atStop && putOffs >= MAX_PUT_OFFS) return null
  if (notBefore !== null && percent < notBefore) return null
  if (triggeredAt !== null && percent < triggeredAt + cfg.step) return null
  if (!atStop && !(await isTopLevel($))) return null
  return phase === 'idle' ? percent : null
}

function startHolding($, cfg, percent) {
  phase = 'holding'
  triggeredAt = percent
  goalBefore = null
  gate = { turnId: currentTurnId, at: 0, percent, calls: 0, denials: 0 }
  note($, `context at ${Math.round(percent)}%, past ${cfg.threshold}%: the turn ends here for the hand-off`)
  $.ui.toast(`${NAME}: past ${cfg.threshold}%, stopping for the hand-off`)
}

// Let the turn go on; the hand-off waits until the context grew by the step
function putOff($, why) {
  settle()
  putOffs += 1
  note($, `hand-off put off: ${why}`)
}

function holdText(cfg) {
  return (
    `${MARK} The context window is ${Math.round(gate.percent)}% full, past the ${cfg.threshold}% hand-off threshold, so this tool ` +
    `call did not run. Bring the work to a safe point: at most ${CHECKPOINT_CALLS} more tool calls, only to finish or undo a ` +
    'half-done step (reading and writing notes files does not count). Start nothing new. Leave running agents and commands ' +
    'alone. Then end your turn with one line saying where you stopped. You are then asked for the hand-off notes, and the ' +
    'work, an active /goal included, continues in a fresh session. Do not call a goal met or impossible because of this.'
  )
}

function isNoteFile(e) {
  return typeof e.file_path === 'string' && (NOTE_FILE.test(e.file_path) || PLAIN_NOTE_FILE.test(e.file_path))
}

// Why a tool call of the main loop may not run now, or null
async function denialOf($, cfg, e) {
  if (!active || e.agentId !== undefined) return null
  if (phase === 'idle') {
    const percent = await dueNow($, cfg)
    if (percent !== null) {
      if (phase === 'idle') startHolding($, cfg, percent)
    }
    // Several calls of one answer get here together; the first starts the hold
    if (phase !== 'holding') return null
  }
  if (phase === 'holding') {
    if (gate.turnId !== currentTurnId) return null
    const percent = await readPercent($)
    if (phase !== 'holding') return null
    if (percent !== null && percent < cfg.threshold) {
      settle()
      triggeredAt = null
      putOffs = 0
      note($, 'the context was compacted below the threshold; no hand-off')
      return null
    }
    if (isNoteFile(e) && (e.tool === 'Read' || WRITE_TOOLS.has(e.tool))) return null
    const now = await $.clock.now()
    if (phase !== 'holding') return null
    // Counted from the first denial, not from the hold: a notes file may have been let through before
    if (gate.denials === 0) gate.at = now
    const sameAnswer = now - gate.at < SAME_ANSWER_MS
    if (!sameAnswer && gate.calls < CHECKPOINT_CALLS) {
      gate.calls += 1
      return null
    }
    return deny($, holdText(cfg))
  }
  if (cfg.midTurn && phase === 'closing' && closeBy === 'prompt' && closeTurnId !== null && closeTurnId === currentTurnId) {
    if (NOTE_TOOLS.has(e.tool) || (WRITE_TOOLS.has(e.tool) && isNoteFile(e)) || !(await isTopLevel($)) || gate === null) return null
    return deny(
      $,
      `${MARK} This turn only records the hand-off, so ${e.tool} did not run. Write the notes (a document file, or the project's ` +
        'close skill), put this step in them as the next one, and end the turn.',
    )
  }
  return null
}

function deny($, reason) {
  gate.denials += 1
  if (gate.denials <= MAX_DENIALS) return reason
  if (phase === 'holding') putOff($, `the turn went on after ${MAX_DENIALS} denied calls`)
  return null
}

// A Stop result without the goal's own "keep working": that one alone keeps the turn from ending.
// Null when there is no such thing in it
function withoutGoalBlock(out, goal) {
  if (typeof out?.block !== 'string' || goal.state !== 'active') return null
  if (!out.block.startsWith(`[${goal.condition}]: `)) return null
  const { block, stopReason, ...rest } = out
  return rest
}

/** @type {import('claude-code').Register} */
export function register(on, options) {
  const cfg = settingsOf(options)

  // Runs before the first prompt, and again after a reload (never after /clear)
  on('session.start', async ($, e, next) => {
    active = e.isInteractive === true && e.surface === 'terminal'
    try {
      envOff = (await $.env.get('CONTEXT_HANDOFF_CLI')) === '0'
    } catch {
      envOff = false
    }
    await $.command.register({
      name: 'handoff-status',
      immediate: true,
      description: 'Show where the automatic hand-off stands and what it did last',
    })
    await $.command.register({
      name: 'handoff-off',
      immediate: true,
      description: 'Turn the automatic hand-off off for this conversation; /handoff-now still hands off',
    })
    await $.command.register({
      name: 'handoff-on',
      immediate: true,
      description: 'Turn the automatic hand-off on again for this conversation',
    })
    if (active) void tellLeftGoal($).catch(() => {})
    return next(e)
  })

  // /handoff-now sets the hand-off up as it is submitted. A message of the user's that asks to
  // end the session is noted, so its turn starts no hand-off
  on('prompt.submit', async ($, e, next) => {
    const text = typeof e.text === 'string' ? e.text : ''
    const fromUser = USER_ORIGINS.includes(e.origin?.kind)
    // The user steps in: the turn is theirs again. A worker's report is not that
    if (fromUser && phase === 'holding' && e.command === undefined && !isHerdrMessage(text)) {
      putOff($, 'the user sent a message')
    }
    if (fromUser && e.command !== undefined && HANDOFF_SKILL.test(e.command.name)) return handOffNow($, cfg, e, next)
    if (fromUser && e.turnId === undefined && !text.trimStart().startsWith('/')) {
      endAsked = asksToEnd(cfg, text)
    }
    // It joins the turn that runs, so no turn.start tells of it
    if (fromUser && e.turnId !== undefined && e.command === undefined) keepLate($, text)
    return next(e)
  }).catch(($, e, next) => next(e)) // A failure here never holds up the user's message

  // /handoff-now: the skill's own text stands in when this mod is not loaded, or where an
  // organization's security default keeps the prompt.submit hook from it
  on('skill.prompt', async ($, e, next) => {
    const out = await next(e)
    if (!HANDOFF_SKILL.test(e.skill) || !active) return out
    if (handoffNowAsked) {
      // Already set up as it was submitted
      handoffNowAsked = false
      return { text: closePromptFor(cfg, triggeredAt ?? 0, await hasCommand($, cfg.closeCommand), 'asked', goalBefore?.state === 'active') }
    }
    if (phase !== 'idle') {
      return { text: `${MARK} A hand-off is already in progress (${phase}). Say so in one line and stop.` }
    }
    const percent = (await readPercent($)) ?? 0
    prepare('user', percent)
    note($, 'hand-off started: asked by /handoff-now')
    $.ui.toast(`${NAME}: asked by /handoff-now, recording the hand-off`)
    if (currentTurnId !== null) closeTurnStarted($, currentTurnId)
    // This turn is the hand-off's own, so it did not take a paused goal up again
    const goal = await readGoal($, { since: lastTurnStartedAt })
    goalBefore = goal
    await findNotePath($, cfg)
    return { text: closePromptFor(cfg, percent, await hasCommand($, cfg.closeCommand), 'asked', goal.state === 'active') }
  })

  // The turn that runs the hand-off: for a prompt of this mod's, the one whose text carries the
  // tag; for /handoff-now, the next to start. While /clear is pending, a turn that starts is
  // either waited for (not yet asked) or told to the fresh session (already queued)
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      currentTurnId = e.turnId
      endTurnId = endAsked ? e.turnId : null
      endAsked = false
      // The held turn is over, however it ended
      if (phase === 'holding' && gate.turnId !== e.turnId) putOff($, 'the turn ended without a result')
      if (carry?.stage === 'waiting' && typeof e.text === 'string' && e.text.includes(MARK)) carry.resumed = true
      const text = typeof e.text === 'string' ? e.text : ''
      if (phase === 'closing' && closeTurnId === null && (closeBy === 'user' || text.includes(MARK))) closeTurnStarted($, e.turnId)
      else if (!isClear(text)) {
        if (phase === 'clearing' && !clearAsked) {
          if (clearTimer) clearTimer.cancel()
          clearTimer = null
          slippedTurnId = e.turnId
          note($, 'a turn started before /clear; the hand-off is recorded again after it')
        }
        if (!text.startsWith(MARK)) keepLate($, text)
      }
      // Last, since the conversation may end while this is waited for
      lastTurnStartedAt = turnStartedAt
      turnStartedAt = await $.clock.now()
    }
    return next(e)
  })

  // Past the threshold a turn is stopped at its next tool call. The call itself runs outside the
  // `try`, so a failure of the gate lets it run and never runs it twice
  on('tool.call', async ($, e, next) => {
    let reason = null
    try {
      reason = await denialOf($, cfg, e)
    } catch {
      // Let it run
    }
    if (reason !== null) return { deny: reason }
    let out = { isError: true }
    try {
      out = await next(e)
      return out
    } finally {
      sawWrite(e, out)
    }
  })

  // An unmet goal blocks every Stop, and the turn goes on. While a hand-off is under way that one
  // block is taken out, so the turn ends, /clear comes after it, and the goal itself stays set
  on('classic.Stop', async ($, e, next) => {
    const out = await next(e)
    try {
      if (!active || typeof out?.block !== 'string') return out
      // Only a prompt hook, as the goal is one, blocks like this
      if (typeof out.stopReason !== 'string' || !out.block.endsWith(`]: ${out.stopReason}`)) return out
      goalSeen = true
      const percent = await dueNow($, cfg, true)
      if (percent === null && !['holding', 'closing', 'clearing'].includes(phase)) return out
      const rest = withoutGoalBlock(out, await readGoal($, { file: e.transcript_path }))
      if (rest === null) return out
      if (phase === 'idle') startHolding($, cfg, percent)
      return rest
    } catch {
      return out
    }
  })

  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    // A subagent's turn is not the conversation's
    if (e.agentId !== undefined) return out
    if (e.turnId === currentTurnId) currentTurnId = null
    if (!active) return out
    const ended = e.reason ?? (e.isAborted ? 'aborted' : 'answer')

    if (carry?.stage === 'waiting' && carry.resumed) {
      // The goal's own work has not begun: a hand-off now would only lead here again
      freshStart = true
      const percent = await readPercent($)
      if (percent !== null) isFullFromStart($, cfg, percent)
      if (carry?.stage !== 'waiting') return out
      // After an error the next turn that ends well sets the goal; an interrupted one is the user's
      if (ended === 'answer') {
        carry.stage = 'claimed'
        setGoal($, carry)
      } else if (ended === 'aborted') showGoal($, 'the first turn of the fresh session was interrupted')
      return out
    }
    if (phase === 'holding') {
      if (e.turnId !== gate.turnId) return out
      if (ended !== 'answer') {
        putOff($, ended === 'aborted' ? 'the turn was interrupted' : `the turn ended with ${ended}`)
        return out
      }
      const percent = (await readPercent($)) ?? gate?.percent ?? cfg.threshold
      if (phase !== 'holding') return out
      if (percent < cfg.threshold) {
        settle()
        triggeredAt = null
        return out
      }
      await begin($, cfg, percent, `context at ${Math.round(percent)}%, past ${cfg.threshold}%`)
      return out
    }
    if (phase === 'closing') {
      // The hand-off prompt is still queued, behind the turn that just ran
      if (e.turnId !== closeTurnId) return out
      if (ended === 'answer') await startClear($, cfg)
      else abandon($, ended === 'aborted' ? 'the hand-off turn was interrupted' : `the hand-off turn ended with ${ended}`)
      return out
    }
    if (phase === 'clearing') {
      if (e.turnId !== slippedTurnId) return out
      slippedTurnId = null
      if (ended !== 'answer') {
        abandon($, 'a turn ran before /clear and did not finish')
        return out
      }
      const percent = (await readPercent($)) ?? triggeredAt ?? cfg.threshold
      const kept = lateMessages
      const begun = begin($, cfg, percent, 'a turn ran before /clear')
      lateMessages.unshift(...kept) // What joined the first notes' turn may be missing from the new ones too
      await begun
      return out
    }
    if (phase !== 'idle') return out
    if (!autoOn(cfg) || ended !== 'answer') return out

    const percent = await readPercent($)
    if (percent === null || isFullFromStart($, cfg, percent)) return out
    if (percent < cfg.threshold) {
      // Compacted since the last hand-off: the count starts over
      triggeredAt = null
      putOffs = 0
      return out
    }
    if (notBefore !== null && percent < notBefore) return out
    if (triggeredAt !== null && percent < triggeredAt + cfg.step) return out
    // The session is ending: nothing is left to carry on
    if (e.turnId === endTurnId) {
      note($, `context at ${Math.round(percent)}%, but this turn ends the session, so no hand-off starts`)
      return out
    }
    await begin($, cfg, percent, `context at ${Math.round(percent)}%, past ${cfg.threshold}%`)
    return out
  })

  // A /clear ends the conversation and the process goes on with a fresh one: the mod's own clear
  // leads to the resume; anyone else's resets the per-conversation switches
  on('session.end', async ($, e, next) => {
    // It may come late, when the mod has already turned to compacting or given up
    if (e.reason === 'clear' && (phase === 'clearing' || ourClear)) {
      cancelTimers()
      if (ourClear && !carry) carry = ourClear.carry
      if (ourClear) lateMessages = [...new Set([...ourClear.late, ...lateMessages])]
      ourClear = null
      phase = 'resuming'
      if (carry) carry.stage = 'waiting'
      note($, 'the conversation was cleared; a fresh session starts')
      resumeTimer = $.clock.after(RESUME_FALLBACK_MS, () => submitResume($, cfg))
      await recheckGoal($)
      if (carry) void $.store.set(carry.key, storedGoal(carry, 'cleared')).catch(() => {})
    } else {
      sessionAuto = null
      // The user cleared, or left, before the goal was set again
      if (carry && carry.stage !== 'held') showGoal($, 'the session ended first')
      if (e.reason === 'clear') {
        notBefore = null
        triggeredAt = null
        putOffs = 0
        if (phase !== 'idle') abandon($, 'the conversation was cleared before the hand-off finished', true)
      } else {
        settle()
      }
    }
    return next(e)
  })

  // The fresh conversation's SessionStart is the moment to continue
  on('classic.SessionStart', async ($, e, next) => {
    const out = await next(e)
    if (e.source === 'clear' && phase === 'resuming') submitResume($, cfg)
    return out
  }).catch(($, e, next) => next(e)) // A failure here never holds up the session

  // The user's own /goal, set or cleared, takes the place of the one on its way
  on('command.run', { command: 'goal' }, async ($, e, next) => {
    const args = e.args.trim()
    if (args) goalSeen = !GOAL_OFF.test(args)
    if (args && USER_ORIGINS.includes(e.origin?.kind)) {
      if (ourClear) ourClear.carry = null
      if (GOAL_OFF.test(args)) {
        if (carry) lastGoal = 'cleared by the user, not set again'
        void dropCarry($)
      } else if (carry && carry.stage !== 'held') showGoal($, 'the user set another goal')
      else void dropCarry($)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // The user's own /clear is not the one this mod asked for
  on('command.run', { command: 'clear' }, async ($, e, next) => {
    if (USER_ORIGINS.includes(e.origin?.kind) && phase !== 'clearing') ourClear = null
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'handoff-status' }, async ($) => {
    const percent = await readPercent($)
    const fill = percent === null ? 'no reading yet' : `${Math.round(percent)}%`
    const where = active ? '' : ' Inactive: not an interactive terminal session.'
    return {
      text:
        `Phase: ${phase}. Context: ${fill} (threshold ${cfg.threshold}%). ` +
        `Automatic hand-off: ${autoOn(cfg) ? 'on' : 'off'}${sessionAuto === null ? '' : ' for this conversation'}. ` +
        `Fallback: ${cfg.fallback}.${where} Last: ${lastOutcome}.${notesTrouble ? ` ${cfg.notesFolder} is not used: ${notesTrouble}.` : ''}${lastGoal ? ` Goal: ${lastGoal}` : ''}`,
    }
  })

  // /handoff-off: this conversation goes on, or ends, with no automatic hand-off. One in progress is
  // stopped too, up to the /clear itself
  on('command.run', { command: 'handoff-off' }, async ($) => {
    sessionAuto = false
    const after = '/handoff-on turns it on again, and /handoff-now still hands off.'
    if (phase === 'resuming' || (phase === 'clearing' && clearAsked)) {
      note($, `automatic hand-off off for this conversation; the hand-off in progress (${phase}) goes on`)
      return {
        text:
          `Automatic hand-off is off for this conversation, but /clear has already been asked for (${phase}), ` +
          `so the fresh session still starts. ${after}`,
      }
    }
    if (phase === 'holding') putOff($, '/handoff-off')
    else if (phase !== 'idle') {
      const was = phase
      abandon($, 'stopped with /handoff-off')
      return {
        text:
          `Automatic hand-off is off for this conversation, and the one in progress (${was}) is stopped: ` +
          `${was === 'closing' ? 'its turn may still write the notes, but no fresh session starts' : 'this session goes on'}. ${after}`,
      }
    }
    note($, 'automatic hand-off off for this conversation')
    return { text: `Automatic hand-off is off for this conversation. ${after}` }
  })

  // /handoff-on: the hand-off starts on its own again, even where the option has it off. The next
  // tool call or turn end past the threshold starts it, however far the last one had got
  on('command.run', { command: 'handoff-on' }, async ($) => {
    sessionAuto = true
    notBefore = null
    if (phase === 'idle') triggeredAt = null
    putOffs = 0
    note($, 'automatic hand-off on for this conversation')
    return {
      text: `Automatic hand-off is on for this conversation: the next turn to end past ${cfg.threshold}% starts it${cfg.midTurn ? ', or its next tool call' : ''}.`,
    }
  })
}
