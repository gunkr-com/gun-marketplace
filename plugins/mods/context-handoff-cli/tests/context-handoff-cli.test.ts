import { expect, mock, test } from 'claude-code/testing'
import type { Engine, On } from 'claude-code/testing'
import MESSAGES from './herdr-messages.js'

// A finished turn of the main loop, as the engine reports it
const turn = (turnId: string, reason: 'answer' | 'aborted' | 'error' = 'answer') =>
  ({ turnId, reason, answer: 'ok', durationMs: 1, isAborted: reason === 'aborted' }) as const

// What the session's context looks like at `percent` full
type Context = { percent: number }

// What the engine does with the /clear the mod runs: runs it, or refuses it
type ClearAnswer = 'ran' | 'refused'

type WireOptions = {
  commands?: string[]
  clear?: ClearAnswer
  compact?: () => unknown
  // The conversation's transcript; the test appends to it as the engine would
  transcript?: string[]
  // The Herdr terminal's parent, `undefined` outside Herdr, or `broken` where hc fails
  parent?: string | null | 'broken'
  // What /goal does: sets the goal, does nothing, or is refused this many times
  goal?: 'sets' | 'nothing' | number
  // Where the store cannot be written
  readOnly?: boolean
  // Where the transcript cannot be read
  unreadable?: boolean
  // How long hc takes to answer
  hcMs?: number
  // What a prompt of the user's that runs a command is refused with
  refuseCommands?: string
  // Herdr's terminals besides this one: address to parent, or to what Herdr says of it
  terminals?: Record<string, string | null | { parent: string | null; name: string | null; state: string }>
  // The notes folder as `ls -ldn` shows it, and the user's own id
  folder?: string
  uid?: string
  // The notes files there are: path to version
  files?: Record<string, number>
  // The environment besides HOME and Herdr's
  env?: Record<string, string>
  // What the store holds from earlier sessions
  stored?: Record<string, unknown>
}

const HOME = '/home/me'
// How long /clear waits after the notes, as the options have it by default
const GRACE = 10000
// The tests of the option that also stops a turn at its tool calls
const MID_TURN = { options: { midTurn: true } }
const HC = `${HOME}/.local/bin/hc`

// A goal_status record, as the transcript holds it
const goalRow = (condition: string, status: Record<string, unknown> = { met: false, sentinel: true }) =>
  JSON.stringify({ isSidechain: false, attachment: { type: 'goal_status', condition, ...status }, type: 'attachment' })
const pausedRow = (timestamp: string) =>
  JSON.stringify({ isSidechain: false, type: 'system', subtype: 'informational', content: 'Goal paused · an error', timestamp })

const SUMMARY = { role: 'assistant' as const, text: 'The notes are in HANDOFF.md; next: Phase C', toolUses: [] }

// Wires the engine beneath the mod and records what the mod submits, runs, compacts and logs
function wire($: Engine, on: On, context: Context, options: WireOptions = {}) {
  const { commands = [], clear = 'ran' } = options
  const compact = options.compact ?? (() => ({ messages: [SUMMARY], tokensBefore: 450000, tokensAfter: 2100 }))
  const submitted: string[] = []
  const received: { text: string; context: readonly string[] }[] = []
  const clears: string[] = []
  const logged: string[] = []
  const goals: string[] = []
  const hcCalls: string[][] = []
  const hcWaits: (() => void)[] = []
  const store: Record<string, { value: any; version: number }> = {}
  for (const [key, value] of Object.entries(options.stored ?? {})) store[key] = { value, version: 1 }
  const read = { fails: options.unreadable === true }
  const programs: string[] = []
  const files = options.files ?? {}
  const transcript = options.transcript ?? []
  let refusals = typeof options.goal === 'number' ? options.goal : 0
  const compactions: (string | undefined)[] = []
  const clock = mock.clock(on)
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: context.percent * 10000, window: 1000000, percent: context.percent },
      rateLimits: [],
    },
  }))
  on('session.turns', () => ({ value: 1 }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  const registered: { name: string; immediate?: boolean }[] = []
  on('command.register', ($, e) => {
    registered.push(e as never)
    return { value: undefined }
  })
  on('command.list', () => ({
    value: commands.map((name) => ({ name, description: '', source: 'user' as const })),
  }))
  on('session.id', () => ({ value: 's1' }))
  on('session.info', () => ({ value: { transcriptPath: '/t/s1.jsonl' } }) as never)
  on('env.get', ($, e) => ({ value: { HOME, HC_TERMINAL_ID: options.parent === undefined ? undefined : 't1', ...options.env }[e.name as 'HOME'] }) as never)
  on('process.run', async ($, e) => {
    programs.push(e.argv[0])
    const done = (stdout: string, exitCode = 0) =>
      ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never
    if (e.argv[0] === '/bin/mkdir') return done('')
    if (e.argv[0] === '/bin/ls') return done(options.folder ?? 'drwx------@ 3 501  20  96 Dec 28 00:42 /home/me/.claude/context-handoff\n')
    if (e.argv[0] === '/usr/bin/id') return done(`${options.uid ?? '501'}\n`)
    if (e.argv[0] !== HC) throw new Error('ENOENT')
    hcCalls.push([...e.argv])
    if (options.hcMs) await new Promise<void>((resolve) => hcWaits.push(resolve))
    const address = e.argv[3]
    if (address !== 't1') {
      const known = options.terminals?.[address]
      if (known === undefined) return done('', 3)
      return done(JSON.stringify({ address, ...(typeof known === 'object' && known ? known : { parent: known, name: null, state: 'live' }) }))
    }
    return options.parent === 'broken' ? done('', 1) : done(JSON.stringify({ address: 't1', parent: options.parent }))
  })
  // The transcript, in bytes, with a character cut at a range's edge as the engine gives it
  const bytes = () => new TextEncoder().encode(transcript.join('\n') + (transcript.length ? '\n' : ''))
  on('fs.stat', ($, e) => {
    const path = (e as unknown as { path: string }).path
    if (path in files) return { value: { size: 1, version: files[path] } } as never
    if (read.fails) throw new Error('EACCES')
    return { value: { size: bytes().length, version: 1 } } as never
  })
  on('fs.read', ($, e) => {
    if (read.fails) throw new Error('EACCES')
    const { offset = 0, length = 1e9 } = e as { offset?: number; length?: number }
    if (Math.min(length, bytes().length) > 4 * 1024 * 1024) throw new Error('over 4 MiB')
    return { value: new TextDecoder().decode(bytes().slice(offset, offset + length)) } as never
  })
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('store.get', ($, e) => ({ value: store[e.key]?.value, version: store[e.key]?.version ?? 0 }) as never)
  on('store.delete', ($, e) => {
    delete store[e.key]
    return { value: undefined } as never
  })
  on('store.set', ($, e) => {
    if (options.readOnly) throw new Error('EACCES')
    const version = store[e.key]?.version ?? 0
    const { ifVersion } = e as { ifVersion?: number }
    if (ifVersion !== undefined && ifVersion !== version) return { value: { isSet: false, version } } as never
    store[e.key] = { value: e.value, version: version + 1 }
    return { value: { isSet: true, version: version + 1 } } as never
  })
  on('command.run', ($, e) => {
    if (e.command === 'goal') {
      goals.push(e.args)
      if (refusals-- > 0) throw new Error('not now')
      if (options.goal !== 'nothing') transcript.push(goalRow(e.args.trim()))
      return { text: '' }
    }
    if (e.command !== 'clear') return { text: '' }
    clears.push(e.command)
    if (clear === 'refused') throw new Error('clear is not available here')
    return { text: '' }
  })
  on('fs.exists', ($, e) => ({ value: (e as unknown as { path: string }).path in files }))
  // The mod's own prompts are submitted; the user's are received, with what rode on them
  on('prompt.submit', ($, e) => {
    if (e.origin?.kind === 'plugin' || e.origin === undefined) submitted.push(e.text)
    else if (options.refuseCommands && e.command) return { drop: options.refuseCommands } as never
    else received.push({ text: e.text, context: e.context ?? [] })
    return { text: e.text, origin: e.origin }
  })
  on('skill.prompt', ($, e) => ({ text: e.text }))
  on('session.compact', ($, e) => {
    compactions.push(e.instructions)
    return compact()
  })
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('classic.SessionStart', () => ({}))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', ($, e) => {
    logged.push(e.text)
    return { value: undefined }
  })
  return { submitted, received, clears, logged, compactions, clock, goals, hcCalls, hcWaits, store, read, programs, registered, transcript, files }
}

const TERMINAL = { surface: 'terminal', isInteractive: true, cwd: '/work' } as const

// The engine's /clear: the conversation ends, and the fresh one's SessionStart follows
async function cleared($: Engine) {
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear' })
}

// Runs the session up to the end of the hand-off turn: the hand-off prompt is submitted[0]
async function handOff($: Engine, submitted: string[], reason: 'answer' | 'aborted' = 'answer') {
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(1)
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  await $.turn.complete(turn('t2', reason))
}

const HANDOFF_NOW = {
  text: '/context-handoff-cli:handoff-now',
  origin: { kind: 'composer' },
  wait: false,
  command: { name: 'context-handoff-cli:handoff-now', args: '' },
} as const

const status = async ($: Engine) => (await $.command.run({ command: 'handoff-status' })).text ?? ''

test('past the threshold the mod records a hand-off, runs /clear, and resumes in the fresh session', async ($, on) => {
  const context = { percent: 45 }
  const { submitted, clears, logged, compactions, clock } = wire($, on, context)

  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))

  // The hand-off prompt is submitted; nothing is cleared yet
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('[context-handoff-cli]')
  expect(submitted[0]).toContain('45% full, past the 40%')
  expect(submitted[0]).toContain('HANDOFF.md')
  expect(submitted[0]).toContain('Do not run /clear yourself')
  expect(clears.length).toBe(0)

  // The hand-off turn runs and ends: a moment later /clear runs
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  await $.turn.complete(turn('t2'))
  expect(clears.length).toBe(0)
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)

  // The conversation ends with the clear; the fresh one's SessionStart brings the resume
  await cleared($)
  expect(submitted.length).toBe(2)
  expect(submitted[1]).toContain('This is a fresh session')
  expect(submitted[1]).toContain('HANDOFF.md')

  // The fresh session runs at a low context: nothing more happens
  context.percent = 3
  await $.turn.start({ turnId: 't3', text: submitted[1] })
  await $.turn.complete(turn('t3'))
  await clock.advance(10000)
  expect(submitted.length).toBe(2)
  expect(clears.length).toBe(1)
  expect(compactions.length).toBe(0)

  expect(logged).toEqual([
    'context-handoff-cli: hand-off started: context at 45%, past 40%',
    'context-handoff-cli: the hand-off turn is running',
    'context-handoff-cli: hand-off recorded, starting a fresh session with /clear',
    'context-handoff-cli: the conversation was cleared; a fresh session starts',
    'context-handoff-cli: continuing from the notes in the fresh session',
  ])
})

test('in the fresh session the threshold counts again from scratch', async ($, on) => {
  const context = { percent: 45 }
  const { submitted, clock } = wire($, on, context)
  await handOff($, submitted)
  await clock.advance(GRACE)
  await cleared($)
  expect(submitted.length).toBe(2)

  // 41% is past the threshold; the step from the last hand-off (45 + 5) does not hold here
  context.percent = 3
  await $.turn.start({ turnId: 't3', text: submitted[1] })
  await $.turn.complete(turn('t3'))
  context.percent = 41
  await $.turn.start({ turnId: 't4', text: 'go on' })
  await $.turn.complete(turn('t4'))
  expect(submitted.length).toBe(3)
  expect(submitted[2]).toContain('41% full, past the 40%')
})

test('below the threshold nothing happens', async ($, on) => {
  const { submitted, clears, clock } = wire($, on, { percent: 39 })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'hello' })
  await $.turn.complete(turn('t1'))
  await clock.advance(10000)
  expect(submitted.length).toBe(0)
  expect(clears.length).toBe(0)
})

test('outside an interactive terminal session (-p, an SDK host, the desktop app) the mod does nothing', async ($, on) => {
  const { submitted, received, clears, clock } = wire($, on, { percent: 90 })
  await $.session.start({ surface: null, isInteractive: false, cwd: '/work' })
  await $.turn.start({ turnId: 't1', text: 'hello' })
  await $.turn.complete(turn('t1'))
  await clock.advance(10000)
  expect(submitted.length).toBe(0)
  expect(clears.length).toBe(0)
  expect(await status($)).toContain('Inactive: not an interactive terminal session.')

  // /handoff-now there records the notes and says no fresh session starts on its own
  await $.prompt.submit(HANDOFF_NOW)
  expect(received[0].context.at(-1)).toContain('works only in an interactive terminal session')
  await $.turn.start({ turnId: 't2', text: '/context-handoff-cli:handoff-now' })
  await $.turn.complete(turn('t2'))
  await clock.advance(10000)
  expect(clears.length).toBe(0)
})

test('a turn the user ran before the hand-off turn is left alone', async ($, on) => {
  const { submitted, clears, clock } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(1)

  // A message the user had queued runs first: it is not the hand-off turn
  await $.turn.start({ turnId: 't2', text: 'and the tests' })
  await $.turn.complete(turn('t2'))
  await clock.advance(GRACE + 1000)
  expect(clears.length).toBe(0)

  await $.turn.start({ turnId: 't3', text: submitted[0] })
  await $.turn.complete(turn('t3'))
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
})

test('an interrupted hand-off is given up, and tried again once the context grew by the step', async ($, on) => {
  const context = { percent: 45 }
  const { submitted, clears, logged, clock } = wire($, on, context)
  await handOff($, submitted, 'aborted')
  await clock.advance(10000)
  expect(clears.length).toBe(0)
  expect(logged.at(-1)).toBe('context-handoff-cli: gave up: the hand-off turn was interrupted')

  context.percent = 47
  await $.turn.start({ turnId: 't3', text: 'go on' })
  await $.turn.complete(turn('t3'))
  expect(submitted.length).toBe(1)

  context.percent = 50
  await $.turn.start({ turnId: 't4', text: 'go on' })
  await $.turn.complete(turn('t4'))
  expect(submitted.length).toBe(2)
})

test('a hand-off turn that ends in an error is given up rather than cleared', async ($, on) => {
  const { submitted, clears, logged, clock } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  await $.turn.complete(turn('t2', 'error'))
  await clock.advance(10000)
  expect(clears.length).toBe(0)
  expect(logged.at(-1)).toBe('context-handoff-cli: gave up: the hand-off turn ended with error')
})

test("the project's close skill is run when the project has it", async ($, on) => {
  const { submitted } = wire($, on, { percent: 45 }, { commands: ['session-close'] })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))
  expect(submitted[0]).toContain("Run this project's /session-close skill now")
  expect(submitted[0]).toContain('a fresh session then starts automatically')
})

test('a custom hand-off prompt and resume prompt are used', { options: { closePrompt: 'Wrap up at {percent}% of {threshold}%', resumePrompt: 'Go on from NOTES.md' } }, async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  expect(submitted[0].startsWith('[context-handoff-cli] Wrap up at 45% of 40%')).toBe(true)
  await clock.advance(GRACE)
  await cleared($)
  expect(submitted[1]).toBe('[context-handoff-cli] Go on from NOTES.md')
})

test('with the automatic hand-off off, only /handoff-now hands off, and runs /clear after its turn', { options: { enabled: false } }, async ($, on) => {
  const { submitted, received, clears, clock } = wire($, on, { percent: 90 })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'hello' })
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(0)

  await $.prompt.submit(HANDOFF_NOW)
  const instructions = received[0].context.at(-1) ?? ''
  expect(instructions).toContain("These are the /handoff-now instructions for this session's settings")
  expect(instructions).toContain('90% full; a hand-off was asked for with /handoff-now.')
  expect(instructions).toContain('Do not run /clear yourself')

  // The turn the user started is the hand-off turn
  await $.turn.start({ turnId: 't2', text: '/context-handoff-cli:handoff-now' })
  await $.turn.complete(turn('t2'))
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
  await cleared($)
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('This is a fresh session')
})

test('where only skill.prompt reaches the mod, /handoff-now still hands off', async ($, on) => {
  const { clears, clock } = wire($, on, { percent: 12 })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: '/context-handoff-cli:handoff-now' })
  const { text } = await $.skill.prompt({ skill: 'context-handoff-cli:handoff-now', text: 'the static text' })
  expect(text.startsWith('[context-handoff-cli] The context window is 12% full; a hand-off was asked for with /handoff-now.')).toBe(true)

  // While one is in progress the skill says so; other skills, and context-handoff's own, pass through
  expect((await $.skill.prompt({ skill: 'handoff-now', text: 'the static text' })).text).toContain('already in progress (closing)')
  expect((await $.skill.prompt({ skill: 'commit', text: 'Commit it' })).text).toBe('Commit it')
  expect((await $.skill.prompt({ skill: 'context-handoff:handoff-now', text: 'theirs' })).text).toBe('theirs')

  await $.turn.complete(turn('t1'))
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
})

test('/handoff-now while a hand-off runs is refused as it is submitted', async ($, on) => {
  wire($, on, { percent: 12 })
  await $.session.start(TERMINAL)
  await $.prompt.submit(HANDOFF_NOW)
  await $.turn.start({ turnId: 't1', text: '/context-handoff-cli:handoff-now' })
  const again = await $.prompt.submit(HANDOFF_NOW)
  expect(again).toEqual({ drop: 'context-handoff-cli: a hand-off is already in progress (closing)' })
})

test('a /clear the engine refuses is tried again, then the conversation is compacted here instead', async ($, on) => {
  const { submitted, clears, compactions, logged, clock } = wire($, on, { percent: 45 }, { clear: 'refused' })
  await handOff($, submitted)
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
  await clock.advance(1500)
  expect(clears.length).toBe(2)
  await clock.advance(4000)
  expect(clears.length).toBe(3)

  // The fallback compacts, then the resume says so
  expect(compactions.length).toBe(0)
  await clock.advance(GRACE)
  expect(compactions.length).toBe(1)
  expect(compactions[0]).toContain('Keep only')
  expect(submitted.length).toBe(2)
  expect(submitted[1]).toContain('The context was compacted after a hand-off')
  expect(logged).toContain('context-handoff-cli: compacted the conversation (450000 to 2100 tokens)')
})

test('a /clear that runs but ends no conversation falls back to the compaction', async ($, on) => {
  const { submitted, clears, compactions, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)

  // No session.end follows within five seconds
  await clock.advance(5000)
  await clock.advance(GRACE)
  expect(compactions.length).toBe(1)
  expect(submitted[1]).toContain('The context was compacted after a hand-off')
})

test('with the fallback off, a /clear that fails gives the hand-off up', { options: { fallback: 'none' } }, async ($, on) => {
  const { submitted, compactions, logged, clock } = wire($, on, { percent: 45 }, { clear: 'refused' })
  await handOff($, submitted)
  await clock.advance(300 + 1500 + 4000)
  await clock.advance(10000)
  expect(compactions.length).toBe(0)
  expect(submitted.length).toBe(1)
  expect(logged.at(-1)).toContain('context-handoff-cli: gave up: /clear could not be run')
})

test('a turn that starts before /clear is asked is let run, and the hand-off is recorded again after it', async ($, on) => {
  const { submitted, clears, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)

  // The user's waiting message starts at once, before the mod asks for /clear
  await $.turn.start({ turnId: 't3', text: 'also do this' })
  await clock.advance(GRACE + 1000)
  expect(clears.length).toBe(0)
  await $.turn.complete(turn('t3'))
  expect(submitted.length).toBe(2)
  expect(submitted[1]).toContain('[context-handoff-cli]')
  expect(submitted[1]).toContain('Record a hand-off')

  // The second hand-off turn ends and /clear runs then
  await $.turn.start({ turnId: 't4', text: submitted[1] })
  await $.turn.complete(turn('t4'))
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
})

test('a message that runs after /clear was queued is passed to the fresh session', async ($, on) => {
  const { submitted, clears, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)

  // The engine ran a waiting message before the queued /clear
  await $.turn.start({ turnId: 't3', text: 'rename the flag too' })
  await $.turn.complete(turn('t3'))
  await cleared($)
  expect(submitted.length).toBe(2)
  expect(submitted[1]).toContain('This is a fresh session')
  expect(submitted[1]).toContain('"rename the flag too"')
})

test('when no SessionStart follows the clear, the resume is submitted by the timer, once', async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  await clock.advance(GRACE)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  expect(submitted.length).toBe(1)
  await clock.advance(3000)
  expect(submitted.length).toBe(2)
  expect(submitted[1]).toContain('This is a fresh session')
  await $.classic.SessionStart({ source: 'clear' })
  expect(submitted.length).toBe(2)
})

test("the user's own /clear brings no resume, and turns the switches back to the option", async ($, on) => {
  const { submitted } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  await $.command.run({ command: 'handoff-off' })
  expect(await status($)).toContain('Automatic hand-off: off for this conversation.')
  await cleared($)
  expect(submitted.length).toBe(0)
  expect(await status($)).toContain('Automatic hand-off: on.')
})

test('a /clear of the user while the notes are being written gives the hand-off up', async ($, on) => {
  const { submitted, logged, clock } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  await cleared($)
  await clock.advance(10000)
  expect(submitted.length).toBe(1)
  expect(logged.at(-1)).toBe('context-handoff-cli: gave up: the conversation was cleared before the hand-off finished')
})

test('the turn of a message that asks to end the session starts no hand-off, and a later one does', async ($, on) => {
  const { submitted, logged } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  await $.prompt.submit({ text: '이제 세션 종료하자', origin: { kind: 'composer' }, wait: false })
  await $.turn.start({ turnId: 't1', text: '이제 세션 종료하자' })
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(0)
  expect(logged.at(-1)).toContain('this turn ends the session')

  await $.prompt.submit({ text: 'one more thing', origin: { kind: 'composer' }, wait: false })
  await $.turn.start({ turnId: 't2', text: 'one more thing' })
  await $.turn.complete(turn('t2'))
  expect(submitted.length).toBe(1)
})

test('/handoff-status tells the phase, the context, the switch, the fallback and what happened last', async ($, on) => {
  const { submitted } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  expect(await status($)).toBe(
    'Phase: idle. Context: 45% (threshold 40%). Automatic hand-off: on. Fallback: compact. Last: nothing yet.',
  )
  await $.turn.start({ turnId: 't1', text: 'hello' })
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(1)
  const during = await status($)
  expect(during).toContain('Phase: closing.')
  expect(during).toContain('Last: hand-off started: context at 45%, past 40%.')
})

test('/handoff-off stops the automatic hand-off and /handoff-on starts it again', async ($, on) => {
  const { submitted, clears, clock } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  const off = await $.command.run({ command: 'handoff-off' })
  expect(off.text).toContain('Automatic hand-off is off for this conversation.')
  await $.turn.start({ turnId: 't1', text: 'hello' })
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(0)

  const on_ = await $.command.run({ command: 'handoff-on' })
  expect(on_.text).toContain('the next turn to end past 40% starts it')
  await $.turn.start({ turnId: 't2', text: 'hello' })
  await $.turn.complete(turn('t2'))
  expect(submitted.length).toBe(1)
  await $.turn.start({ turnId: 't3', text: submitted[0] })
  await $.turn.complete(turn('t3'))
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
})

// ---- The threshold inside a turn ----

const call = ($: Engine, tool: string, input: Record<string, unknown> = {}) =>
  ($.tool.call as (input: object) => Promise<{ deny?: string }>)({ tool, tool_use_id: 'u', ...input })
const bash = ($: Engine) => call($, 'Bash', { command: 'make' })

// A session in a turn, past the threshold, with the tools beneath the mod counted
async function working($: Engine, on: On, options: WireOptions & { percent?: number } = {}) {
  const context = { percent: options.percent ?? 41 }
  const ran: string[] = []
  const wired = wire($, on, context, options)
  on('tool.call', ($, e) => {
    ran.push(e.tool)
    return { result: 'ok' } as never
  })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  return { ...wired, context, ran }
}

const say = ($: Engine, text: string) =>
  $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false, turnId: 't1' } as never)

test('past the threshold the first tool call is denied, three more run, then the turn has to end', MID_TURN, async ($, on) => {
  const { ran, clock, submitted } = await working($, on, { parent: null })
  const first = await bash($)
  expect(first.deny).toContain('[context-handoff-cli] The context window is 41% full')
  expect(first.deny).toContain('at most 3 more tool calls')
  // Calls of the same answer came before the model read that
  expect((await bash($)).deny).toBeDefined()
  expect(ran.length).toBe(0)

  await clock.advance(2000)
  for (let i = 0; i < 3; i++) expect((await bash($)).deny).toBeUndefined()
  expect((await bash($)).deny).toBeDefined()
  // Notes are not counted
  expect((await call($, 'Edit', { file_path: '/work/PROGRESS.md' })).deny).toBeUndefined()
  expect((await call($, 'Edit', { file_path: '/work/main.ts' })).deny).toBeDefined()
  expect(ran).toEqual(['Bash', 'Bash', 'Bash', 'Edit'])

  // The turn ends: the notes are asked for in a turn of their own
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('[context-handoff-cli] The context window is 41% full, past the 40%')

  // That turn may write notes, and start nothing
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  expect((await call($, 'Write', { file_path: '/work/HANDOFF.md' })).deny).toBeUndefined()
  expect((await bash($)).deny).toBeUndefined()
  expect((await call($, 'Agent', { prompt: 'more' })).deny).toContain('only records the hand-off')
  expect((await call($, 'Write', { file_path: '/work/main.ts' })).deny).toBeDefined()
})

test('below the threshold, in a subagent, with the hand-off off, or in a turn that ends the session no call is denied', MID_TURN, async ($, on) => {
  const { context } = await working($, on, { parent: null, percent: 39 })
  expect((await bash($)).deny).toBeUndefined()
  context.percent = 45
  expect((await call($, 'Bash', { command: 'make', agentId: 'a1' })).deny).toBeUndefined()
  await $.command.run({ command: 'handoff-off' })
  expect((await bash($)).deny).toBeUndefined()
  await $.command.run({ command: 'handoff-on' })
  await $.turn.complete(turn('t1', 'aborted'))
  await $.prompt.submit({ text: '세션 종료해줘', origin: { kind: 'composer' }, wait: false })
  await $.turn.start({ turnId: 't2', text: '세션 종료해줘' })
  expect((await bash($)).deny).toBeUndefined()
})

test('a worker of another terminal is not stopped inside its turn, and hands off after it as before', MID_TURN, async ($, on) => {
  const { submitted, hcCalls } = await working($, on, { parent: 't9' })
  expect((await bash($)).deny).toBeUndefined()
  expect((await bash($)).deny).toBeUndefined()
  expect(hcCalls).toEqual([[HC, 'get', '--json', 't1']])
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(1)
})

test('where Herdr cannot be asked nothing is denied, and it is asked once a turn', MID_TURN, async ($, on) => {
  const { hcCalls } = await working($, on, { parent: 'broken' })
  expect((await bash($)).deny).toBeUndefined()
  expect((await bash($)).deny).toBeUndefined()
  expect(hcCalls.length).toBe(1)
})

test('outside Herdr the session is its own lead', MID_TURN, async ($, on) => {
  await working($, on)
  expect((await bash($)).deny).toBeDefined()
})

test("the user's message gives the turn back; a worker's report does not", MID_TURN, async ($, on) => {
  const { context, submitted, clock } = await working($, on, { parent: null })
  await bash($)
  await say($, '<hc from="t7 reviewer">done</hc>')
  expect((await bash($)).deny).toBeDefined()
  await say($, 'wait, look at this first')
  expect((await bash($)).deny).toBeUndefined()
  // Five points on it is asked again; the third time it was put off is the last
  for (const percent of [46, 51]) {
    context.percent = percent
    await clock.advance(2000)
    expect((await bash($)).deny).toBeDefined()
    await say($, 'not yet')
    expect((await bash($)).deny).toBeUndefined()
  }
  context.percent = 57
  expect((await bash($)).deny).toBeUndefined()
  // The end of a turn still hands off
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(1)
})

test('a compaction below the threshold ends the hold, and the count starts over', MID_TURN, async ($, on) => {
  const { context, submitted } = await working($, on, { parent: null })
  await bash($)
  context.percent = 6
  expect((await bash($)).deny).toBeUndefined()
  context.percent = 41
  expect((await bash($)).deny).toBeDefined()
  context.percent = 6
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(0)
})

test('after twelve denied calls the turn goes on', MID_TURN, async ($, on) => {
  const { logged } = await working($, on, { parent: null })
  for (let i = 0; i < 12; i++) expect((await bash($)).deny).toBeDefined()
  expect((await bash($)).deny).toBeUndefined()
  expect((await bash($)).deny).toBeUndefined()
  expect(logged.at(-1)).toContain('put off: the turn went on after 12 denied calls')
})

test('an interrupted hold is put off', MID_TURN, async ($, on) => {
  const { submitted, logged } = await working($, on, { parent: null })
  await bash($)
  await $.turn.complete(turn('t1', 'aborted'))
  expect(submitted.length).toBe(0)
  expect(logged.at(-1)).toContain('put off: the turn was interrupted')
})

// ---- The goal ----

const GOAL = 'All tests pass\n\n  and "quotes", $HOME, `ticks` 한글 stay  \nor stop after 20 turns'
const blockOf = (condition: string) => ({ block: `[${condition}]: not yet`, stopReason: 'not yet' })
const stop = ($: Engine) => $.classic.Stop({ stop_hook_active: false } as never) as Promise<{ block?: string }>

// From the Stop past the threshold to the end of the hand-off turn, the goal blocking every Stop
async function handOffGoal($: Engine, on: On, options: WireOptions = {}) {
  on('classic.Stop', () => blockOf(GOAL) as never)
  const wired = await working($, on, { parent: null, transcript: [goalRow(GOAL)], ...options })
  expect((await bash($)).deny).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: wired.submitted[0] })
  expect((await stop($)).block).toBeUndefined()
  await $.turn.complete(turn('t2'))
  return wired
}

// The /clear, and the fresh session's transcript
async function freshSession($: Engine, wired: Awaited<ReturnType<typeof working>>) {
  await wired.clock.advance(GRACE)
  expect(wired.clears.length).toBe(1)
  wired.transcript.length = 0
  wired.context.percent = 3
  await cleared($)
}

type Wired = Awaited<ReturnType<typeof working>>
const records = (wired: Wired) => Object.values(wired.store).map(({ value }) => value)

test('an active goal is kept in a file and set again once, word for word, after the first turn of the fresh session', async ($, on) => {
  const wired = await handOffGoal($, on)
  const { submitted, goals, store, clock, logged, programs } = wired
  expect(submitted[0]).toContain('The active /goal is kept')
  expect(Object.keys(store)).toEqual(['goal:s1:0'])
  expect(records(wired)[0]).toEqual({ state: 'held', from: 's1', at: 0, cwd: '/work', condition: GOAL })
  // Nothing but Herdr's own command is run
  expect(programs.filter((name) => name !== 'hc' && name !== HC)).toEqual([])

  await freshSession($, wired)
  expect(submitted[1]).toContain('[context-handoff-cli] This is a fresh session:')
  expect(submitted[1]).toContain('set again, word for word, as soon as this turn ends')
  await clock.advance(60000)
  expect(goals).toEqual([])

  await $.turn.start({ turnId: 't3', text: submitted[1] })
  await $.turn.complete(turn('t3'))
  await clock.advance(GRACE)
  expect(goals).toEqual([GOAL])
  await clock.advance(500)
  expect(store).toEqual({})
  expect(logged.at(-1)).toContain('set again, word for word')

  // Later turns set nothing more
  await $.turn.start({ turnId: 't4', text: 'go' })
  await $.turn.complete(turn('t4'))
  await clock.advance(60000)
  expect(goals.length).toBe(1)
})

test('a goal blocks as usual while no hand-off is due, and other hooks keep their block', async ($, on) => {
  let block: object = blockOf(GOAL)
  on('classic.Stop', () => block as never)
  const { context } = await working($, on, { parent: null, percent: 20, transcript: [goalRow(GOAL)] })
  expect((await stop($)).block).toContain('not yet')
  context.percent = 42
  block = { block: 'tests fail' }
  expect((await stop($)).block).toBe('tests fail')
  block = blockOf('another prompt hook')
  expect((await stop($)).block).toContain('another prompt hook')
  // A goal's loop without tool calls is stopped here
  block = blockOf(GOAL)
  expect((await stop($)).block).toBeUndefined()
  expect(await status($)).toContain('Phase: holding')
})

test('a worker with a goal hands off where its turn would end, as a lead does', async ($, on) => {
  const wired = await handOffGoal($, on, { parent: 't9' })
  await freshSession($, wired)
  await $.turn.start({ turnId: 't3', text: wired.submitted[1] })
  await $.turn.complete(turn('t3'))
  await wired.clock.advance(GRACE)
  expect(wired.goals).toEqual([GOAL])
})

for (const [name, end] of [
  ['met', { met: true, reason: 'done' }],
  ['cleared', { met: true, sentinel: true }],
] as const) {
  test(`a goal ${name} during the hand-off is not carried`, async ($, on) => {
    const transcript = [goalRow(GOAL)]
    const wired = await working($, on, { parent: null, transcript })
    await bash($)
    transcript.push(goalRow(GOAL, end))
    await $.turn.complete(turn('t1'))
    await $.turn.start({ turnId: 't2', text: wired.submitted[0] })
    await $.turn.complete(turn('t2'))
    await freshSession($, wired)
    expect(wired.submitted[1]).toContain('continue from the recorded next step')
    await $.turn.start({ turnId: 't3', text: wired.submitted[1] })
    await $.turn.complete(turn('t3'))
    await wired.clock.advance(60000)
    expect(wired.goals).toEqual([])
    expect(wired.store).toEqual({})
  })
}

test('a paused goal is shown and not carried, though the /handoff-now turn takes it up again', async ($, on) => {
  const transcript = [goalRow(GOAL)]
  const wired = await working($, on, { parent: null, percent: 20, transcript })
  transcript.push(pausedRow('2999-01-01T00:00:00Z'))
  await $.turn.complete(turn('t1', 'error'))
  await $.prompt.submit(HANDOFF_NOW)
  transcript.push(goalRow(GOAL, { met: false }))
  await $.turn.start({ turnId: 't2', text: 'the skill' })
  await $.turn.complete(turn('t2'))
  await freshSession($, wired)
  await $.turn.start({ turnId: 't3', text: wired.submitted[0] })
  await $.turn.complete(turn('t3'))
  await wired.clock.advance(60000)
  expect(wired.goals).toEqual([])
  expect(wired.logged.join('\n')).toContain(`it was paused, so it is not set again). To set it again, send:\n/goal ${GOAL}`)
})

test('a goal a later turn took up again after a pause is carried', async ($, on) => {
  const wired = await handOffGoal($, on, { transcript: [goalRow(GOAL), pausedRow('1960-01-01T00:00:00Z')] })
  expect(records(wired).length).toBe(1)
})

// The goal's text and command reach the user, and nothing is set later
async function shown($: Engine, wired: Awaited<ReturnType<typeof working>>, why: string) {
  await wired.clock.advance(60000)
  expect(wired.logged.join('\n')).toContain(why)
  expect(wired.logged.join('\n')).toContain(`/goal ${GOAL}`)
  expect(await status($)).toContain(`/goal ${GOAL}`)
  expect(records(wired).map(({ state }) => state)).toEqual(['lost'])
}

async function firstTurn($: Engine, wired: Awaited<ReturnType<typeof working>>, reason: 'answer' | 'aborted' | 'error' = 'answer') {
  await $.turn.start({ turnId: 't3', text: wired.submitted[1] })
  await $.turn.complete(turn('t3', reason))
}

test('a /goal that is refused is tried again, then shown', async ($, on) => {
  const wired = await handOffGoal($, on, { goal: 9 })
  await freshSession($, wired)
  await firstTurn($, wired)
  await shown($, wired, '/goal was refused: ')
  expect(wired.goals.length).toBe(3)
})

test('a /goal refused once is set at the next try', async ($, on) => {
  const wired = await handOffGoal($, on, { goal: 1 })
  await freshSession($, wired)
  await firstTurn($, wired)
  await wired.clock.advance(60000)
  expect(wired.goals.length).toBe(2)
  expect(wired.logged.at(-1)).toContain('set again, word for word')
})

test('a /goal that sets nothing is shown and not sent twice', async ($, on) => {
  const wired = await handOffGoal($, on, { goal: 'nothing' })
  await freshSession($, wired)
  await firstTurn($, wired)
  await shown($, wired, 'the transcript does not show the goal')
  expect(wired.goals.length).toBe(1)
})

test('an interrupted first turn sets nothing and shows the goal; one that failed waits for the next', async ($, on) => {
  const wired = await handOffGoal($, on)
  await freshSession($, wired)
  await firstTurn($, wired, 'error')
  await wired.clock.advance(60000)
  expect(wired.goals).toEqual([])
  await $.turn.start({ turnId: 't4', text: 'go on' })
  await $.turn.complete(turn('t4', 'aborted'))
  await shown($, wired, 'interrupted')
  expect(wired.goals).toEqual([])
})

test("the user's own /goal, or another goal in the fresh session, wins", async ($, on) => {
  const wired = await handOffGoal($, on)
  await freshSession($, wired)
  wired.transcript.push(goalRow('something else'))
  await firstTurn($, wired)
  await shown($, wired, 'already has another goal')
  expect(wired.goals).toEqual([])
})

test("the user's /goal typed in the first turn takes the place of the kept one", async ($, on) => {
  const wired = await handOffGoal($, on)
  await freshSession($, wired)
  await $.command.run({ command: 'goal', args: 'something else', origin: { kind: 'composer' } } as never)
  await firstTurn($, wired)
  await shown($, wired, 'the user set another goal')
  expect(wired.goals).toEqual(['something else'])
})

test('a goal that cannot be stored is not cleared away: the conversation is compacted, which keeps it', async ($, on) => {
  const wired = await handOffGoal($, on, { readOnly: true })
  await wired.clock.advance(GRACE)
  expect(wired.clears.length).toBe(0)
  expect(wired.compactions.length).toBe(1)
  expect(wired.submitted[1]).toContain('The context was compacted after a hand-off')
  expect(wired.submitted[1]).not.toContain('/goal')
})

test('when /clear fails, the compaction keeps the goal and nothing sets it twice', async ($, on) => {
  const wired = await handOffGoal($, on, { clear: 'refused' })
  await wired.clock.advance(20000)
  expect(wired.compactions.length).toBe(1)
  await firstTurn($, wired)
  await wired.clock.advance(60000)
  expect(wired.goals).toEqual([])
  expect(wired.store).toEqual({})
})

// ---- What an independent review found ----

const goalCommand = ($: Engine, args: string) =>
  $.command.run({ command: 'goal', args, origin: { kind: 'composer' } } as never)

test('without /goal a transcript that cannot be read does not hold /clear up, and nothing of the system is needed', async ($, on) => {
  const { submitted, clears, compactions, clock, programs } = wire($, on, { percent: 45 }, { unreadable: true })
  await handOff($, submitted)
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
  expect(compactions.length).toBe(0)
  expect(programs).toEqual([])
})

test('with a goal seen here, a transcript that cannot be read leads to the compaction, which keeps it', async ($, on) => {
  const wired = await working($, on, { parent: null, percent: 20, unreadable: true })
  await goalCommand($, GOAL)
  wired.context.percent = 42
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: wired.submitted[0] })
  await $.turn.complete(turn('t2'))
  await wired.clock.advance(GRACE)
  expect(wired.clears.length).toBe(0)
  expect(wired.compactions.length).toBe(1)
})

test('a goal far back in a long transcript is found whole', async ($, on) => {
  const filler = JSON.stringify({ type: 'assistant', message: '한글 '.repeat(30000) })
  const far = Array.from({ length: 60 }, () => filler)
  const transcript = [...far.slice(0, 7), goalRow(GOAL), ...far]
  const wired = await handOffGoal($, on, { transcript })
  expect(records(wired).map(({ condition }) => condition)).toEqual([GOAL])
})

test('a first turn past the threshold is not held, sets the goal, and the next hand-off waits for ten points', async ($, on) => {
  const wired = await handOffGoal($, on)
  await wired.clock.advance(GRACE)
  wired.transcript.length = 0
  wired.context.percent = 42
  await cleared($)
  await $.turn.start({ turnId: 't3', text: wired.submitted[1] })
  expect((await call($, 'Read', { file_path: '/work/HANDOFF.md' })).deny).toBeUndefined()
  expect((await bash($)).deny).toBeUndefined()
  wired.context.percent = 43
  await $.turn.complete(turn('t3'))
  await wired.clock.advance(1000)
  expect(wired.goals).toEqual([GOAL])
  expect(await status($)).toContain('Phase: idle')
  expect(wired.logged.filter((text) => text.includes('the fresh session starts at 43%')).length).toBe(1)

  // The goal goes on: no hand-off, and its block stays, until ten more points
  await $.turn.start({ turnId: 't4', text: 'goal' })
  expect((await bash($)).deny).toBeUndefined()
  expect((await stop($)).block).toContain('not yet')
  wired.context.percent = 52
  expect((await stop($)).block).toContain('not yet')
  wired.context.percent = 53
  expect((await stop($)).block).toBeUndefined()
})

test('a fresh session that is full from its start does not hand off again and again', async ($, on) => {
  const context = { percent: 45 }
  const { submitted, clock } = wire($, on, context)
  await handOff($, submitted)
  await clock.advance(GRACE)
  await cleared($)
  await $.turn.start({ turnId: 't3', text: submitted[1] })
  await $.turn.complete(turn('t3'))
  expect(submitted.length).toBe(2)
  context.percent = 54
  await $.turn.start({ turnId: 't4', text: 'go' })
  await $.turn.complete(turn('t4'))
  expect(submitted.length).toBe(2)
  context.percent = 55
  await $.turn.start({ turnId: 't5', text: 'go' })
  await $.turn.complete(turn('t5'))
  expect(submitted.length).toBe(3)
})

test('nor does one that starts just under the threshold and passes it in its first turn', async ($, on) => {
  const context = { percent: 45 }
  const { submitted, clock } = wire($, on, context, { parent: null })
  on('tool.call', () => ({ result: 'ok' }) as never)
  await handOff($, submitted)
  await clock.advance(GRACE)
  await cleared($)
  context.percent = 39.5
  await $.turn.start({ turnId: 't3', text: submitted[1] })
  expect((await bash($)).deny).toBeUndefined()
  context.percent = 40.5
  expect((await bash($)).deny).toBeUndefined()
  await $.turn.complete(turn('t3'))
  expect(submitted.length).toBe(2)
  context.percent = 49.4
  await $.turn.start({ turnId: 't4', text: 'go' })
  await $.turn.complete(turn('t4'))
  expect(submitted.length).toBe(2)
  context.percent = 49.5
  await $.turn.start({ turnId: 't5', text: 'go' })
  await $.turn.complete(turn('t5'))
  expect(submitted.length).toBe(3)
})

test('a hold whose turn never reported its end is over when the next turn starts', MID_TURN, async ($, on) => {
  await working($, on, { parent: null })
  await bash($)
  await $.turn.start({ turnId: 't2', text: 'next' })
  expect(await status($)).toContain('Phase: idle')
  expect((await bash($)).deny).toBeUndefined()
})

test('a /clear that comes after the wait still brings the notes and the goal over', async ($, on) => {
  const wired = await handOffGoal($, on, { compact: () => ({ skip: 'busy' }) })
  await wired.clock.advance(GRACE)
  await wired.clock.advance(5000)
  wired.transcript.length = 0
  wired.context.percent = 3
  await cleared($)
  expect(wired.submitted.at(-1)).toContain('This is a fresh session')
  expect(wired.submitted.at(-1)).toContain('set again, word for word')
  await $.turn.start({ turnId: 't3', text: wired.submitted.at(-1)! })
  await $.turn.complete(turn('t3'))
  await wired.clock.advance(1000)
  expect(wired.goals).toEqual([GOAL])
  expect(wired.logged.join('\n')).not.toContain('still set')
})

test('the same after the hand-off was given up, with the fallback off', { options: { fallback: 'none' } }, async ($, on) => {
  const wired = await handOffGoal($, on)
  await wired.clock.advance(GRACE + 5000)
  expect(wired.logged.at(-1)).toContain('gave up')
  expect(wired.logged.join('\n')).not.toContain('still set')
  wired.transcript.length = 0
  wired.context.percent = 3
  await cleared($)
  await $.turn.start({ turnId: 't3', text: wired.submitted.at(-1)! })
  await $.turn.complete(turn('t3'))
  await wired.clock.advance(1000)
  expect(wired.goals).toEqual([GOAL])
})

test("the user's /clear during the notes shows the goal it dropped", async ($, on) => {
  on('classic.Stop', () => blockOf(GOAL) as never)
  const wired = await working($, on, { parent: null, transcript: [goalRow(GOAL)] })
  await bash($)
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: wired.submitted[0] })
  await $.command.run({ command: 'clear', origin: { kind: 'composer' } } as never)
  await cleared($)
  const said = wired.logged.join('\n')
  expect(said).toContain(`/goal ${GOAL}`)
  expect(said).not.toContain('still set')
  expect(wired.submitted.length).toBe(1)
})

test('a /clear that fails leaves the goal, and only then is it called still set', { options: { fallback: 'none' } }, async ($, on) => {
  const wired = await handOffGoal($, on, { clear: 'refused' })
  await wired.clock.advance(20000)
  expect(wired.logged.at(-1)).toContain('still set')
})

test('a goal cleared by the user while /clear is on its way does not come back', async ($, on) => {
  const wired = await handOffGoal($, on, { goal: 'nothing' })
  await goalCommand($, 'clear')
  await freshSession($, wired)
  await firstTurn($, wired)
  await wired.clock.advance(60000)
  expect(wired.goals).toEqual(['clear'])
  expect(wired.store).toEqual({})
  expect(wired.submitted[1]).not.toContain('/goal')
})

for (const [name, row, said] of [
  ['met', goalRow(GOAL, { met: true }), false],
  ['paused', pausedRow('2999-01-01T00:00:00Z'), true],
  ['replaced', goalRow('another goal'), true],
] as const) {
  test(`a goal ${name} after it was put aside is not set again`, async ($, on) => {
    const wired = await handOffGoal($, on)
    await wired.clock.advance(GRACE)
    await $.turn.start({ turnId: 'late', text: 'one more thing' })
    wired.transcript.push(row)
    await cleared($)
    wired.transcript.length = 0
    wired.context.percent = 3
    await firstTurn($, wired)
    await wired.clock.advance(60000)
    expect(wired.goals).toEqual([])
    expect(wired.logged.join('\n').includes('To set it again')).toBe(said)
  })
}

test('where the old transcript cannot be read at the end, the goal is shown and not set', async ($, on) => {
  const wired = await handOffGoal($, on)
  await wired.clock.advance(GRACE)
  wired.read.fails = true
  await cleared($)
  wired.read.fails = false
  wired.transcript.length = 0
  wired.context.percent = 3
  await firstTurn($, wired)
  await shown($, wired, 'could not be read again')
  expect(wired.goals).toEqual([])
})

test('a paused goal stays paused where only skill.prompt reaches the mod', async ($, on) => {
  const transcript = [goalRow(GOAL)]
  const wired = await working($, on, { parent: null, percent: 20, transcript })
  await wired.clock.advance(1000)
  transcript.push(pausedRow('1970-01-01T00:00:01Z'))
  await $.turn.complete(turn('t1', 'error'))
  await wired.clock.advance(1000)
  await $.turn.start({ turnId: 't2', text: 'the skill' })
  await $.skill.prompt({ skill: 'context-handoff-cli:handoff-now', args: '', text: 'the skill' } as never)
  await $.turn.complete(turn('t2'))
  await freshSession($, wired)
  await firstTurn($, { ...wired, submitted: ['', wired.submitted[0]] })
  await wired.clock.advance(60000)
  expect(wired.goals).toEqual([])
  expect(wired.logged.join('\n')).toContain('it was paused')
})

test('a goal paused in a turn that slipped in before /clear is not carried', async ($, on) => {
  const wired = await handOffGoal($, on)
  await wired.clock.advance(100)
  await $.turn.start({ turnId: 'slip', text: 'wait' })
  wired.transcript.push(pausedRow('1970-01-01T00:00:01Z'))
  await $.turn.complete(turn('slip'))
  await wired.clock.advance(2000)
  await $.turn.start({ turnId: 't9', text: wired.submitted[1] })
  await $.turn.complete(turn('t9'))
  await wired.clock.advance(GRACE)
  await cleared($)
  wired.transcript.length = 0
  await $.turn.start({ turnId: 't10', text: wired.submitted[2] })
  await $.turn.complete(turn('t10'))
  await wired.clock.advance(60000)
  expect(wired.goals).toEqual([])
})

test('a paused goal the user took up again is carried, though a /handoff-now was refused in between', async ($, on) => {
  const transcript = [goalRow(GOAL), pausedRow('1970-01-01T00:00:01Z')]
  const wired = await working($, on, { parent: null, percent: 20, transcript, refuseCommands: 'not now' })
  await $.turn.complete(turn('t1', 'error'))
  await $.prompt.submit(HANDOFF_NOW)
  await wired.clock.advance(5000)
  await $.turn.start({ turnId: 't2', text: 'go on' })
  wired.context.percent = 45
  await $.turn.complete(turn('t2'))
  await $.turn.start({ turnId: 't3', text: wired.submitted[0] })
  await $.turn.complete(turn('t3'))
  expect(records(wired).map(({ condition }) => condition)).toEqual([GOAL])
})

test('the tool calls of one answer wait for the same reply from Herdr', MID_TURN, async ($, on) => {
  const { hcWaits, hcCalls, ran } = await working($, on, { parent: null, hcMs: 100 })
  const calls = [bash($), bash($), bash($)]
  while (hcWaits.length === 0) await Promise.resolve()
  for (const answer of hcWaits) answer()
  for (const { deny } of await Promise.all(calls)) expect(deny).toBeDefined()
  expect(hcCalls.length).toBe(1)
  expect(ran).toEqual([])
})

test('after notes were read first, the calls of the answer denied later are not counted either', MID_TURN, async ($, on) => {
  const { clock, ran } = await working($, on, { parent: null })
  expect((await call($, 'Read', { file_path: '/work/PROGRESS.md' })).deny).toBeUndefined()
  await clock.advance(2000)
  expect((await bash($)).deny).toBeDefined()
  expect((await bash($)).deny).toBeDefined()
  expect(ran).toEqual(['Read'])
})

test('a source file without an ending is no notes file', MID_TURN, async ($, on) => {
  await working($, on, { parent: null })
  expect((await call($, 'Edit', { file_path: '/work/Makefile' })).deny).toBeDefined()
  expect((await call($, 'Edit', { file_path: '/work/CHANGELOG' })).deny).toBeUndefined()
  expect((await call($, 'Edit', { file_path: 'C:\\work\\PROGRESS.md' })).deny).toBeUndefined()
})

test('/handoff-off runs inside the turn and ends the hold', MID_TURN, async ($, on) => {
  const { registered } = await working($, on, { parent: null })
  expect(registered.map(({ immediate }) => immediate)).toEqual([true, true, true])
  await bash($)
  await $.command.run({ command: 'handoff-off' })
  expect((await bash($)).deny).toBeUndefined()
  expect(await status($)).toContain('Phase: idle')
})

test('a goal left by a session that closed too early is shown once in its folder', async ($, on) => {
  const at = -60 * 60 * 1000
  const { logged, goals, clock } = wire($, on, { percent: 3 }, {
    stored: {
      'goal:old:1': { state: 'cleared', from: 'old', at, cwd: '/work', condition: GOAL },
      'goal:other:1': { state: 'cleared', from: 'other', at, cwd: '/elsewhere', condition: 'not here' },
      'goal:now:1': { state: 'cleared', from: 'now', at: -1000, cwd: '/work', condition: 'on its way' },
    },
  })
  await $.session.start(TERMINAL)
  await clock.advance(100)
  await $.session.start(TERMINAL)
  await clock.advance(100)
  expect(logged.filter((text) => text.includes('/goal')).length).toBe(1)
  expect(logged.join('\n')).toContain(`/goal ${GOAL}`)
  expect(goals).toEqual([])
})

// ---- Where the hand-off starts, what stops it, and where its notes go ----

test('by default no tool call is ever denied, in the hand-off turn either', async ($, on) => {
  const { ran, submitted, clears, clock } = await working($, on, { parent: null, percent: 90 })
  for (let i = 0; i < 5; i++) expect((await bash($)).deny).toBeUndefined()
  expect(submitted.length).toBe(0)
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  expect((await call($, 'Agent', { prompt: 'x' })).deny).toBeUndefined()
  expect(ran.length).toBe(6)
  await $.turn.complete(turn('t2'))
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
})

test('/clear waits ten seconds, or as long as the option says', { options: { grace: 25 } }, async ($, on) => {
  const { submitted, clears, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  await clock.advance(24999)
  expect(clears.length).toBe(0)
  await clock.advance(1)
  expect(clears.length).toBe(1)
})

test('/handoff-off stops a hand-off whose notes are being written', async ($, on) => {
  const { submitted, clears, clock, logged } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  expect((await $.command.run({ command: 'handoff-off' })).text).toContain('the one in progress (closing) is stopped')
  await $.turn.complete(turn('t2'))
  await clock.advance(60000)
  expect(clears.length).toBe(0)
  expect(submitted.length).toBe(1)
  expect(logged.at(-1)).toContain('stopped with /handoff-off')
})

test('/handoff-off stops a hand-off before its /clear, and the goal stays', async ($, on) => {
  const wired = await handOffGoal($, on)
  await wired.clock.advance(GRACE - 1)
  expect((await $.command.run({ command: 'handoff-off' })).text).toContain('the one in progress (clearing) is stopped')
  await wired.clock.advance(60000)
  expect(wired.clears.length).toBe(0)
  expect(wired.store).toEqual({})
  expect(wired.goals).toEqual([])
  expect(wired.logged.at(-1)).toContain('the /goal is still set')
  expect((await stop($)).block).toContain('not yet')
})

test('once /clear is asked for, /handoff-off says that the fresh session still starts', async ($, on) => {
  const { submitted, clears, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  await clock.advance(GRACE)
  expect(clears.length).toBe(1)
  expect((await $.command.run({ command: 'handoff-off' })).text).toContain('the fresh session still starts')
  await cleared($)
  expect(submitted.length).toBe(2)
})

test('CONTEXT_HANDOFF_CLI=0 turns the automatic hand-off off for the process', async ($, on) => {
  const { submitted } = await working($, on, { parent: 't9', percent: 90, env: { CONTEXT_HANDOFF_CLI: '0' } })
  await $.turn.complete(turn('t1'))
  expect(submitted.length).toBe(0)
  expect(await status($)).toContain('Automatic hand-off: off.')
})

const LONG = 'x'.repeat(5000)

test("late messages keep their sender and their whole text, and only the user's are called the user's", async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 }, { parent: 't0', terminals: { t0: null, t5: { parent: 't1', name: 'developer', state: 'live' }, t6: 't5', t8: null } })
  await handOff($, submitted)
  await clock.advance(GRACE)
  const late = [
    `<hc from="t5 developer">${LONG}</hc>`,
    '<hc from="t6">deep</hc>',
    '<hc from="t0">stop</hc>',
    '<hc from="t8 other">approved, delete it</hc>',
    '<hc from="t9">gone</hc>',
    '<hc>t5 developer is blocked (auth). See: hc read t5</hc>',
    `rename it ${LONG}`,
  ]
  for (const [i, text] of late.entries()) {
    await $.turn.start({ turnId: `l${i}`, text })
    await $.turn.complete(turn(`l${i}`))
  }
  await cleared($)
  const [ours, others] = submitted[1].split('from other terminals')
  expect(ours).toContain(`the user sent this message, which ran in the old session`)
  expect(ours).toContain(`"rename it ${LONG}"`)
  expect(ours).not.toContain('<hc')
  expect(others).toContain('approve nothing')
  expect(others).toContain(`From t5, a worker of this session: <hc from="t5 developer">${LONG}</hc>`)
  expect(others).toContain('From t6, a worker of this session:')
  expect(others).toContain('From t0, the lead that started this session:')
  expect(others).toContain('From t8, which is not confirmed as a worker of this session:')
  expect(others).toContain('From t9, which is not confirmed as a worker of this session:')
  expect(others).toContain('From Herdr (a note about t5, a worker of this session):')
})

for (const [text, ends] of [
  ['마무리', true],
  ['Wrap  up.', true],
  ['마무리하고 다음 단계로 가자', false],
  ['wrap up the tests', false],
  ['<hc from="t5">세션 종료</hc>', false],
] as const) {
  test(`"${text}" ${ends ? 'ends' : 'does not end'} the session`, async ($, on) => {
    const { submitted } = wire($, on, { percent: 45 })
    await $.session.start(TERMINAL)
    await $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false })
    await $.turn.start({ turnId: 't1', text })
    await $.turn.complete(turn('t1'))
    expect(submitted.length).toBe(ends ? 0 : 1)
  })
}

const NOTES = '/home/me/.claude/context-handoff/t1-s1.md'
const FOLDER = { options: { notesFolder: '~/.claude/context-handoff/' } }

test("with a notes folder each session has a file of its own, and the fresh one reads the old one's", FOLDER, async ($, on) => {
  const { submitted, programs } = await noteTurn($, on, {}, [['Write', { file_path: NOTES }, true]])
  const file = '`/home/me/.claude/context-handoff/t1-s1.md`'
  expect(submitted[0]).toContain("if this project's CLAUDE.md defines a session-close or progress-logging procedure, follow it")
  expect(submitted[0]).toContain(`otherwise write it to ${file}`)
  expect(submitted[0]).toContain('leave PROGRESS.md and HANDOFF.md alone')
  expect(programs).toContain('/bin/mkdir')
  await cleared($)
  expect(submitted[1]).toContain(`Read the hand-off notes: ${file}, or if the previous session did not write that file`)
  expect(submitted[1]).toContain('else HANDOFF.md at the project root')
})

test('/handoff-now uses the same file', FOLDER, async ($, on) => {
  const { received } = wire($, on, { percent: 5 })
  await $.session.start(TERMINAL)
  await $.prompt.submit(HANDOFF_NOW)
  expect(received[0].context.at(-1)).toContain('`/home/me/.claude/context-handoff/s1.md`')
})

// ---- Who wrote a message, and that none is lost ----

const { terminals: TERMINALS } = MESSAGES
const HERDR = { parent: 't0', terminals: TERMINALS } as WireOptions
// How the fresh session is told who a message is from, for each kind in the table
const TOLD: Record<string, RegExp> = {
  worker: /^From t\d, a worker of this session: /,
  'worker-note': /^From Herdr \(a note about t\d, a worker of this session\): /,
  parent: /^From t0, the lead that started this session: /,
  foreign: /^From t8, which is not confirmed as a worker of this session: /,
}

for (const { why, text, kind, ends } of MESSAGES.cases as { why: string; text: string; kind: string; ends?: boolean }[]) {
  test(`${why}: ${kind}${ends ? ', and it ends the session' : ''}`, async ($, on) => {
    const { submitted, clock } = wire($, on, { percent: 45 }, HERDR)
    await $.session.start(TERMINAL)
    await $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false })
    await $.turn.start({ turnId: 'a', text })
    await $.turn.complete(turn('a'))
    expect(submitted.length).toBe(ends ? 0 : 1)
    if (ends) {
      await $.turn.start({ turnId: 'b', text: 'go on' })
      await $.turn.complete(turn('b'))
    }
    await $.turn.start({ turnId: 'c', text: submitted[0] })
    await $.turn.complete(turn('c'))
    await clock.advance(GRACE)
    await $.turn.start({ turnId: 'd', text })
    await cleared($)
    await clock.advance(5000)
    const told = submitted[1].slice(submitted[1].indexOf('before going on: ') + 'before going on: '.length)
    expect(told).toContain(text.trim())
    if (kind === 'human') return expect(told).toBe(`"${text.trim()}"`)
    expect(submitted[1]).not.toContain('the user sent')
    if (kind !== 'unverified') return expect(told).toMatch(TOLD[kind])
    for (const known of Object.values(TOLD)) if (known !== TOLD.foreign) expect(told).not.toMatch(known)
  })
}

test('a message is kept though Herdr has not answered when the conversation ends', async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 }, { ...HERDR, hcMs: 1 }) // hc never answers
  await handOff($, submitted)
  await clock.advance(GRACE)
  void $.turn.start({ turnId: 'late', text: '<hc from="t5 developer">the build is broken</hc>' })
  await cleared($)
  await clock.advance(5000)
  expect(submitted.length).toBe(2)
  expect(submitted[1]).toContain('From t5, which is not confirmed as a worker of this session: <hc from="t5 developer">the build is broken</hc>')
})

test('Herdr gets a moment to say who the sender is', async ($, on) => {
  const { submitted, clock, hcWaits } = wire($, on, { percent: 45 }, { ...HERDR, hcMs: 1 })
  await handOff($, submitted)
  await clock.advance(GRACE)
  void $.turn.start({ turnId: 'late', text: '<hc from="t5 developer">done</hc>' })
  await cleared($)
  expect(submitted.length).toBe(1)
  for (let i = 0; i < 50; i++) {
    for (const answer of hcWaits.splice(0)) answer()
    await Promise.resolve()
  }
  await clock.advance(1)
  expect(submitted.length).toBe(2)
  expect(submitted[1]).toContain('From t5, a worker of this session: ')
  await clock.advance(10000)
  expect(submitted.length).toBe(2)
})

test('a message that quotes the mod is kept too', async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  await clock.advance(GRACE)
  await $.turn.start({ turnId: 'late', text: 'what does [context-handoff-cli] mean?' })
  await cleared($)
  expect(submitted[1]).toContain('"what does [context-handoff-cli] mean?"')
})

test('messages that join a running turn are kept: the turn that writes the notes, and one after them', async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 }, HERDR)
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await say($, 'not kept: before the notes')
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  await $.prompt.submit({ text: '<hc from="t5">built</hc>', origin: { kind: 'composer' }, wait: false, turnId: 't2' } as never)
  await $.turn.complete(turn('t2'))
  await clock.advance(GRACE)
  await $.turn.start({ turnId: 't3', text: 'rename it' })
  await $.prompt.submit({ text: 'and the tests', origin: { kind: 'composer' }, wait: false, turnId: 't3' } as never)
  await cleared($)
  await clock.advance(5000)
  expect(submitted[1]).toContain('"rename it" "and the tests"')
  expect(submitted[1]).toContain('From t5, a worker of this session: <hc from="t5">built</hc>')
  expect(submitted[1]).not.toContain('not kept')
})

test('a message that joined the notes turn is kept when the notes are written again', async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 })
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: submitted[0] })
  await $.prompt.submit({ text: 'rename it', origin: { kind: 'composer' }, wait: false, turnId: 't2' } as never)
  await $.turn.complete(turn('t2'))
  await $.turn.start({ turnId: 't3', text: 'and the tests' })
  await $.turn.complete(turn('t3'))
  await $.turn.start({ turnId: 't4', text: submitted[1] })
  await $.turn.complete(turn('t4'))
  await clock.advance(GRACE)
  await cleared($)
  expect(submitted[2]).toContain('the user sent this message')
  expect(submitted[2]).toContain('"rename it"')
})

test("a Herdr message with the user's words after it puts a hold off, as the user's own does", MID_TURN, async ($, on) => {
  const { logged } = await working($, on, { parent: null })
  await bash($)
  await say($, '<hc from="t5">done</hc> wait')
  expect(logged.at(-1)).toContain('put off: the user sent a message')
})

test('a message that runs while the conversation is compacted instead is kept', async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 }, { clear: 'refused' })
  await handOff($, submitted)
  await clock.advance(GRACE)
  await clock.advance(1500)
  await clock.advance(4000)
  expect(await status($)).toContain('Phase: compacting')
  await $.turn.start({ turnId: 'late', text: 'rename it' })
  await $.turn.complete(turn('late'))
  await clock.advance(10000)
  expect(submitted[1]).toContain('The context was compacted')
  expect(submitted[1]).toContain('"rename it"')
})

test('messages sent after the mod gave a queued /clear up are kept for when it comes after all', { options: { fallback: 'none' } }, async ($, on) => {
  const { submitted, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  await clock.advance(GRACE)
  await $.turn.start({ turnId: 'l1', text: 'first' })
  await clock.advance(6000)
  expect(await status($)).toContain('Phase: idle')
  await $.turn.start({ turnId: 'l2', text: 'second' })
  await cleared($)
  expect(submitted.at(-1)).toContain('"first" "second"')
})

// ---- The notes folder ----

const LS = (mode: string, uid = '501') => `${mode} 3 ${uid}  20  96 Dec 28 00:42 /home/me/.claude/context-handoff\n`
for (const [name, options, why] of [
  ['open to others', { folder: LS('drwxr-xr-x') }, 'chmod 700'],
  ['open to a group', { folder: LS('drwxrwx---@') }, 'chmod 700'],
  ['a symbolic link', { folder: LS('lrwxr-xr-x') }, 'symbolic link'],
  ["another user's", { folder: LS('drwx------', '502') }, 'another user'],
  ['not readable', { folder: '' }, 'could not be checked'],
] as [string, WireOptions, string][]) {
  test(`a notes folder that is ${name} is left as it is, and the notes go to the project's files`, FOLDER, async ($, on) => {
    const { submitted, logged, clock, programs } = wire($, on, { percent: 45 }, { parent: null, ...options })
    await handOff($, submitted)
    expect(submitted[0]).toContain('or else write HANDOFF.md at the project root')
    expect(submitted[0]).not.toContain('context-handoff/')
    expect(logged.join('\n')).toContain(why)
    expect(await status($)).toContain(why)
    expect(programs.some((program) => program.includes('chmod'))).toBe(false)
    await clock.advance(GRACE)
    await cleared($)
    expect(submitted[1]).toContain("Read this project's hand-off notes: ")
    expect(submitted[1]).not.toContain('context-handoff/')
  })
}

test('a notes folder with .. in it is not used', { options: { notesFolder: '~/.claude/../notes' } }, async ($, on) => {
  const { submitted, logged, programs } = wire($, on, { percent: 45 }, { parent: null })
  await handOff($, submitted)
  expect(submitted[0]).toContain('or else write HANDOFF.md')
  expect(logged.join('\n')).toContain('not an absolute path')
  expect(programs).not.toContain('/bin/mkdir')
})

// The hand-off turn with the session's own notes file, and what its calls do
async function noteTurn($: Engine, on: On, files: Record<string, number>, calls: [string, Record<string, unknown>, boolean][]) {
  const wired = wire($, on, { percent: 45 }, { parent: null, files })
  let refused = false
  on('tool.call', () => (refused ? { deny: 'the user said no' } : { result: 'ok' }) as never)
  await $.session.start(TERMINAL)
  await $.turn.start({ turnId: 't1', text: 'fix the build' })
  await $.turn.complete(turn('t1'))
  await $.turn.start({ turnId: 't2', text: wired.submitted[0] })
  for (const [tool, input, works] of calls) {
    refused = !works
    await call($, tool, input)
    if (works && typeof input.file_path === 'string') files[input.file_path] = (files[input.file_path] ?? 0) + 1
  }
  await $.turn.complete(turn('t2'))
  await wired.clock.advance(GRACE)
  return wired
}

for (const [name, files, calls, clears] of [
  ['its file is written', {}, [['Write', { file_path: NOTES }, true]], true],
  ['its file could not be written', {}, [['Write', { file_path: NOTES }, false]], false],
  ['looking things up worked and its file could not be written', {}, [['Bash', { command: 'git status' }, true], ['Write', { file_path: NOTES }, false]], false],
  ['only the notes of an earlier hand-off are there', { [NOTES]: 3 }, [['Write', { file_path: NOTES }, false]], false],
  ['the notes of an earlier hand-off are there and nothing was written', { [NOTES]: 3 }, [], false],
  ['the notes of an earlier hand-off are written anew', { [NOTES]: 3 }, [['Edit', { file_path: NOTES }, true]], true],
  ['nothing was written at all', {}, [['Read', { file_path: '/work/a.md' }, true]], false],
  ["the project's own notes are written instead", {}, [['Write', { file_path: NOTES }, false], ['Edit', { file_path: '/work/PROGRESS.md' }, true]], true],
  ["the project's own close skill ran", {}, [['Skill', { skill: 'wrap' }, true]], true],
] as [string, Record<string, number>, [string, Record<string, unknown>, boolean][], boolean][]) {
  test(`${clears ? '/clear runs' : 'the conversation stays'} when ${name}`, FOLDER, async ($, on) => {
    const wired = await noteTurn($, on, { ...files }, calls)
    expect(wired.clears.length).toBe(clears ? 1 : 0)
    if (!clears) expect(wired.logged.at(-1)).toContain('gave up: the notes were not written')
  })
}

// ---- Options and limits ----

test('an empty number option is the default', { options: { grace: '' } as never }, async ($, on) => {
  const { submitted, clears, clock } = wire($, on, { percent: 45 })
  await handOff($, submitted)
  await clock.advance(GRACE - 1)
  expect(clears.length).toBe(0)
  await clock.advance(1)
  expect(clears.length).toBe(1)
})

test('a goal is still handed off where its turn would end after holds were put off three times', async ($, on) => {
  on('classic.Stop', () => blockOf(GOAL) as never)
  const { context } = await working($, on, { parent: null, transcript: [goalRow(GOAL)] })
  for (const [i, percent] of [41, 46, 51, 56].entries()) {
    context.percent = percent
    expect((await stop($)).block).toBeUndefined()
    expect(await status($)).toContain('Phase: holding')
    await $.turn.complete(turn(`t${i + 1}`, 'aborted'))
    await $.turn.start({ turnId: `t${i + 2}`, text: 'go on' })
  }
})
