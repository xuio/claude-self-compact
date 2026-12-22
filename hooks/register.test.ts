import { expect, mock, test, type TestBody } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'

const TOOL = 'mcp__self-compact__request_compaction'
const CANCEL = 'mcp__self-compact__cancel_compaction'
const WORK = 'mcp__lab__run' // any other tool the agent might call
const NOTES = 'mcp__notes__write'
const SETTLE_MS = 1500 // the resume prompt waits this long for another turn to start first
const summary: SessionMessage = { role: 'user', text: 'SUMMARY', toolUses: [] }

// Beneath the plugin: a store, HOME, a log file kept in memory, the context size
// the host reports, and a compaction that answers one summary message.
const hello: SessionMessage = { role: 'user', text: 'hello', toolUses: [] }

// A store the test itself can change between calls (mock.store keeps a copy). `state`
// makes it fail (`storeFails`), answer the next read late (`storeGate`), with the
// value it held when the read began, or do the next write late (`writeGate`).
function liveStore(
  on: On,
  store: Record<string, unknown>,
  state: { storeFails?: boolean; storeGate?: Promise<void>; writeGate?: Promise<void> } = {},
) {
  const down = { deny: 'store unavailable' } as const
  on('store.get', async ($, e) => {
    if (state.storeFails) return down
    const value = store[e.key]
    const gate = state.storeGate
    if (gate) {
      state.storeGate = undefined
      await gate
    }
    return { value }
  })
  on('store.set', async ($, e) => {
    if (state.storeFails) return down
    const gate = state.writeGate
    if (gate) {
      state.writeGate = undefined
      await gate
    }
    store[e.key] = e.value
    return { value: undefined }
  })
  on('store.delete', ($, e) => {
    if (state.storeFails) return down
    delete store[e.key]
    return { value: undefined }
  })
  on('store.keys', () => (state.storeFails ? down : { value: Object.keys(store) }))
}

function world(on: On, store: Record<string, unknown> = {}, live = false, env: Record<string, string> = {}) {
  const seen = {
    instructions: [] as (string | undefined)[],
    logs: [] as { text: string; to: string }[],
    prompts: [] as { text: string; context?: readonly string[] }[],
    commands: [] as string[],
    args: [] as string[],
    appended: [] as string[],
    files: {} as Record<string, string>,
    hold: false, // the plugin's own prompts wait (the session never goes idle)
    held: [] as string[], // the plugin's prompts that wait so
    dropPlugin: undefined as string | undefined, // the host drops the plugin's own prompts, with this reason
    messages: [summary] as SessionMessage[] | undefined, // the chat the host reports; undefined: it cannot be read
    gate: undefined as Promise<void> | undefined, // the next file write waits for this (a slow disk)
    gated: undefined as string | undefined, // what that write was writing
    skip: undefined as string | undefined, // another plugin's hook skips every compaction
    tries: 0, // the compactions asked for, skipped ones included
    refuses: false, // the host refuses a compaction between turns (as the desktop app does)
    usage: undefined as number | undefined, // the context tokens the host reports
    after: 100, // the context tokens a compaction leaves
    root: undefined as string | undefined, // the project root, where the host reports one
    compacts: 0,
    ran: [] as string[], // the other tools that really ran
    aborted: [] as string[], // the turns the plugin ended
    toasts: [] as string[],
    registered: [] as { name: string; argumentHint?: string; immediate?: boolean }[], // the slash commands registered
    noCommands: false, // the host refuses a plugin's slash commands
    storeFails: false, // a live store's calls fail
    storeGate: undefined as Promise<void> | undefined, // a live store's next read waits for this
    writeGate: undefined as Promise<void> | undefined, // a live store's next write waits for this
    usageGate: undefined as Promise<void> | undefined, // the next read of the context size waits for this
    clock: mock.clock(on, { now: 1_000_000_000 }),
  }
  for (const tool of [WORK, NOTES]) {
    on('tool.call', { tool } as never, () => {
      seen.ran.push(tool)
      return { result: 'ran' } as never
    })
  }
  if (live) liveStore(on, store, seen)
  else mock.store(on, store)
  on('ui.log', ($, e) => {
    seen.logs.push(e)
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    seen.toasts.push(e.text)
    return { value: undefined }
  })
  on('command.register', ($, e) => {
    if (seen.noCommands) return { deny: 'no plugin commands here' }
    seen.registered.push(e)
    return { value: { command: e.name } }
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.append', ($, e, next) => {
    seen.appended.push(JSON.stringify(e.message))
    return next(e)
  })
  on('prompt.submit', async ($, e) => {
    if (e.origin?.kind === 'plugin' && seen.dropPlugin !== undefined) return { drop: seen.dropPlugin }
    if (seen.hold && e.origin?.kind === 'plugin') {
      seen.held.push(e.text)
      await seen.clock.sleep(1e9)
    }
    seen.prompts.push({ text: e.text, context: e.context })
    return { text: e.text, context: e.context }
  })
  on('turn.abort', ($, e) => {
    seen.aborted.push(e.turnId)
    return { value: undefined }
  })
  on('command.run', ($, e) => {
    seen.commands.push(e.command)
    seen.args.push(e.args ?? '')
    return { text: '' }
  })
  on('session.usage', async () => {
    const gate = seen.usageGate
    if (gate) {
      seen.usageGate = undefined
      await gate
    }
    return {
      value: {
        startedAt: 0,
        context: seen.usage === undefined ? { window: 200_000 } : { tokens: seen.usage, window: 200_000 },
        rateLimits: [],
      },
    }
  })
  on('fs.read', ($, e) => {
    // A missing file rejects, as the real fs.read does (the log reader catches it).
    const text = seen.files[e.path]
    return text === undefined ? { deny: `ENOENT: ${e.path}` } : { value: text }
  })
  on('session.root', () => {
    return seen.root === undefined ? { deny: 'no project root' } : { value: seen.root }
  })
  on('fs.write', async ($, e) => {
    const gate = seen.gate
    if (gate) {
      seen.gate = undefined
      seen.gated = e.text
      await gate
    }
    seen.files[e.path] = e.text
    return { value: undefined }
  })
  on('session.id', () => ({ value: 'S1' }))
  on('session.messages', () => (seen.messages ? { value: seen.messages } : { deny: 'no transcript here' }))
  mock.env(on, { HOME: '/nonexistent-home', ...env })
  on('session.compact', ($, e) => {
    if (seen.refuses) throw new Error('no compaction between turns here')
    seen.tries++
    if (seen.skip !== undefined) return { skip: seen.skip } as never
    seen.compacts++
    seen.instructions.push(e.instructions)
    return { messages: [summary], tokensBefore: 1000, tokensAfter: seen.after }
  })
  return seen
}

test('carries text verbatim after the summary and adds alwaysInstructions', { options: { alwaysInstructions: 'keep the branch name' } }, async ($, on) => {
  const seen = world(on)
  const res = await $.session.compact({ trigger: 'manual', instructions: 'the plan', messages: [hello] })
  expect(seen.instructions).toEqual(['the plan\n\nkeep the branch name'])
  expect(res.messages?.length).toBe(1)
})

test('alwaysCarry lands after every compaction', { options: { alwaysCarry: 'Re-read HANDOFF.md' } }, async ($, on) => {
  world(on)
  const res = await $.session.compact({ trigger: 'auto', messages: [hello] })
  if (!res.messages) throw new Error('skipped')
  expect(res.messages.length).toBe(2)
  expect(res.messages[1]?.text).toContain('Re-read HANDOFF.md')
  expect(res.messages[1]?.text).toContain('<self-compact-carry>')
})

test('a second request in the same turn replaces the first', async ($, on) => {
  world(on)
  const first = await $.tool.call({ tool: TOOL, carry: 'x' } as never)
  const second = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(first)).toContain('Compaction scheduled')
  expect(JSON.stringify(second)).toContain('request replaced')
})

test('a replacement is not refused by minIntervalMinutes', { options: { minIntervalMinutes: 10 } }, async ($, on) => {
  const store: Record<string, unknown> = {}
  world(on, store, true)
  await $.tool.call({ tool: TOOL } as never)
  store.lastAt = { S1: 1_000_000_000 }
  const res = await $.tool.call({ tool: TOOL, carry: 'y' } as never)
  expect(JSON.stringify(res)).toContain('request replaced')
})

test('cancel_compaction drops the request', async ($, on) => {
  world(on)
  const none = await $.tool.call({ tool: CANCEL } as never)
  await $.tool.call({ tool: TOOL } as never)
  const cancelled = await $.tool.call({ tool: CANCEL } as never)
  const again = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(none)).toContain('Nothing to cancel')
  expect(JSON.stringify(cancelled)).toContain('Compaction cancelled')
  expect(JSON.stringify(again)).toContain('Compaction scheduled')
})

test('the tool refuses within minIntervalMinutes of the last self-compaction', { options: { minIntervalMinutes: 10 } }, async ($, on) => {
  world(on, { lastAt: { S1: 1_000_000_000 - 60_000 } })
  const res = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(res)).toContain('Not scheduled')
})

test("another session's compaction does not count", async ($, on) => {
  world(on, { lastAt: { S2: 1_000_000_000 - 60_000 } })
  const res = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(res)).toContain('Compaction scheduled')
})

test('routine steps stay off the transcript', async ($, on) => {
  const seen = world(on)
  await $.tool.call({ tool: TOOL } as never)
  await $.session.compact({ trigger: 'manual', messages: [hello] })
  expect(seen.logs.length).toBe(2)
  expect(seen.logs.every(l => l.to === 'debug')).toBe(true)
})

// The desktop app sends a message typed mid-turn right after the turn ends: its
// turn (T2) starts before the compaction requested in T1 runs (seen live).
const ended = (turnId: string) =>
  ({ turnId, reason: 'answer', isAborted: false, answer: '', durationMs: 1 }) as const

async function queuedTurn($: Parameters<TestBody>[0], seen: ReturnType<typeof world>) {
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'c', resume: 'go on' } as never)
  await $.turn.complete(ended('T1'))
  await $.prompt.submit({ text: 'queued-test' } as never)
  await $.turn.start({ turnId: 'T2', text: 'queued-test' })
  await seen.clock.settle()
}

test('a turn that starts first keeps the request pending and cancellable', async ($, on) => {
  const seen = world(on)
  await queuedTurn($, seen)
  expect(seen.compacts).toBe(0)
  expect(JSON.stringify(seen.prompts[0]?.context ?? [])).toContain('has not run yet')
  const cancelled = await $.tool.call({ tool: CANCEL } as never)
  expect(JSON.stringify(cancelled)).toContain('Compaction cancelled')
  await $.turn.complete(ended('T2'))
  await seen.clock.advance(200_000)
  expect(seen.compacts).toBe(0)
  expect(seen.commands).toEqual([])
})

test('a deferred request runs when the other turn ends, then resumes', async ($, on) => {
  const seen = world(on)
  await queuedTurn($, seen)
  expect(seen.compacts).toBe(0)
  await $.turn.complete(ended('T2'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  await seen.clock.advance(SETTLE_MS) // the resume prompt waits briefly for another turn
  expect(seen.prompts.map(p => p.text.split('\n')[0])).toEqual(['queued-test', 'go on'])
})

// A subagent message queued during the compaction starts the next turn; the
// resume prompt waits for an idle session (seen live in the desktop app).
test('the resume text is carried and a waiting resume prompt blocks nothing', async ($, on) => {
  const seen = world(on)
  seen.hold = true
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'ids', resume: 'add the row' } as never)
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(seen.appended.join()).toContain('add the row')
  expect(seen.prompts).toEqual([])
  await $.turn.start({ turnId: 'T2', text: 'agent message' })
  await seen.clock.advance(11 * 60_000)
  const again = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(again)).toContain('Compaction scheduled')
})

test('a misspelled field is refused, not dropped', async ($, on) => {
  const seen = world(on)
  const bad = await $.tool.call({ tool: TOOL, carry: 'c', resume_prompt: 'go on' } as never)
  expect(JSON.stringify(bad)).toContain('unknown field resume_prompt')
  const none = await $.tool.call({ tool: CANCEL } as never)
  expect(JSON.stringify(none)).toContain('Nothing to cancel')
  const ok = await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  expect(JSON.stringify(ok)).toContain('no resume')
  expect(seen.logs.some(l => l.text.includes('refused: unknown field'))).toBe(true)
})

const NOW = 1_000_000_000
const MIN = 60_000

// 0.3 refused every request within 10 minutes of the last self-compaction, also
// when the context had filled again. 0.3 stored one number per session.
test('a second self-compaction a minute later is allowed by default', async ($, on) => {
  world(on, { lastAt: { S1: NOW - MIN } })
  const res = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(res)).toContain('Compaction scheduled')
})

// Since 0.5.1 the limits are options: nothing is refused for its rate or its
// size unless burstLimit, minIntervalMinutes or minContextTokens is set.
test('by default there is no burst limit', async ($, on) => {
  world(on, { lastAt: { S1: [NOW - 9 * MIN, NOW - 7 * MIN, NOW - 5 * MIN, NOW - 3 * MIN, NOW - MIN] } })
  const res = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(res)).toContain('Compaction scheduled')
})

test('the burst limit refuses the next request and says when to retry', { options: { burstLimit: 3 } }, async ($, on) => {
  world(on, { lastAt: { S1: [NOW - 25 * MIN, NOW - 10 * MIN, NOW - MIN] } })
  const res = JSON.stringify(await $.tool.call({ tool: TOOL } as never))
  expect(res).toContain('Not scheduled: 3 self-compactions in the last 30 min')
  expect(res).toContain('allowed in 5 min')
})

test('self-compactions older than the window do not count', { options: { burstLimit: 3 } }, async ($, on) => {
  world(on, { lastAt: { S1: [NOW - 40 * MIN, NOW - 10 * MIN, NOW - MIN] } })
  const res = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(res)).toContain('Compaction scheduled')
})

test('every self-compaction is recorded, so the burst limit holds across turns', { options: { burstLimit: 3 } }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  for (const turn of ['T1', 'T2', 'T3']) {
    await $.turn.start({ turnId: turn, text: 'work' })
    expect(JSON.stringify(await $.tool.call({ tool: TOOL } as never))).toContain('Compaction scheduled')
    await $.turn.complete(ended(turn))
    await seen.clock.settle()
    await seen.clock.advance(MIN)
  }
  expect(seen.compacts).toBe(3)
  expect((store.lastAt as Record<string, number[]>).S1?.length).toBe(3)
  const fourth = JSON.stringify(await $.tool.call({ tool: TOOL } as never))
  expect(fourth).toContain('Not scheduled: 3 self-compactions')
})

test('a context that is still small is refused; an unknown size is not', { options: { minContextTokens: 40000 } }, async ($, on) => {
  const seen = world(on)
  seen.usage = 20_000
  const small = JSON.stringify(await $.tool.call({ tool: TOOL } as never))
  expect(small).toContain('Not scheduled: your context holds 20k tokens')
  seen.usage = undefined
  const unknown = await $.tool.call({ tool: TOOL } as never)
  expect(JSON.stringify(unknown)).toContain('Compaction scheduled')
})

test('by default a small context is not refused', async ($, on) => {
  const seen = world(on)
  seen.usage = 20_000
  const res = JSON.stringify(await $.tool.call({ tool: TOOL } as never))
  expect(res).toContain('Compaction scheduled')
  expect(res).toContain('context 20k of 200k tokens')
})

// The tool compacts the main conversation: a sub-agent that calls it would
// compact (or un-schedule) under the main agent.
test('a sub-agent can neither request nor cancel', async ($, on) => {
  const seen = world(on)
  const asked = await $.tool.call({ tool: TOOL, carry: 'x', agentId: 'agent-1' } as never)
  expect(JSON.stringify(asked)).toContain('only the main agent')
  expect(JSON.stringify(await $.tool.call({ tool: CANCEL } as never))).toContain('Nothing to cancel')
  await $.tool.call({ tool: TOOL, carry: 'main' } as never)
  const cancel = await $.tool.call({ tool: CANCEL, agentId: 'agent-1' } as never)
  expect(JSON.stringify(cancel)).toContain('only the main agent')
  expect(JSON.stringify(await $.tool.call({ tool: CANCEL } as never))).toContain('Compaction cancelled')
  expect(seen.logs.filter(l => l.text.includes('sub-agent agent-1')).length).toBe(2)
})

test('a field over the limit is refused with its length, and nothing is cut', async ($, on) => {
  world(on)
  const first = await $.tool.call({ tool: TOOL, carry: 'short' } as never)
  expect(JSON.stringify(first)).toContain('Compaction scheduled')
  const long = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'x'.repeat(8001), resume: 'go on' } as never))
  expect(long).toContain('Not scheduled: carry is 8001 characters')
  expect(long).toContain('stays scheduled')
  const limit = await $.tool.call({ tool: TOOL, carry: 'x'.repeat(8000) } as never)
  expect(JSON.stringify(limit)).toContain('carry 8000 chars')
})

test('a stopped turn drops the request and the model is told once', async ($, on) => {
  const seen = world(on)
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  await $.turn.complete({ turnId: 'T1', reason: 'aborted', isAborted: true, answer: '', durationMs: 1 } as never)
  await seen.clock.settle()
  expect(seen.compacts).toBe(0)
  await $.prompt.submit({ text: 'next' } as never)
  await $.prompt.submit({ text: 'later' } as never)
  expect(JSON.stringify(seen.prompts[0]?.context ?? [])).toContain('did not run (the turn it was scheduled in was stopped')
  expect(seen.prompts[1]?.context).toBe(undefined)
})

// The desktop app: no compaction between turns, so /compact runs instead, and the
// session.compact hook does not see that either (seen live, 44 of 44).
test('the /compact fallback gets alwaysInstructions and alwaysCarry', { options: { alwaysInstructions: 'keep the branch name', alwaysCarry: 'Re-read HANDOFF.md' } }, async ($, on) => {
  const seen = world(on)
  seen.refuses = true
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, instructions: 'the plan', carry: 'ids' } as never)
  await $.turn.complete(ended('T1'))
  for (let i = 0; i < 130; i++) await seen.clock.advance(1000) // past the retries
  expect(seen.compacts).toBe(0)
  expect(seen.commands).toEqual(['compact'])
  expect(seen.args).toEqual(['the plan\n\nkeep the branch name'])
  expect(seen.appended.length).toBe(1)
  expect(seen.appended[0]).toContain('Re-read HANDOFF.md')
  expect(seen.appended[0]).toContain('ids')
})

test('alwaysInstructions is not added twice', { options: { alwaysInstructions: 'keep the branch name' } }, async ($, on) => {
  const seen = world(on)
  await $.session.compact({ trigger: 'manual', instructions: 'the plan\n\nkeep the branch name', messages: [hello] })
  expect(seen.instructions).toEqual(['the plan\n\nkeep the branch name'])
})

// The plugin's own session.compact hook does not see a compaction the plugin
// starts: 0.3 lost alwaysInstructions and alwaysCarry on every self-compaction.
test('a self-compaction gets alwaysInstructions and carries alwaysCarry once', { options: { alwaysInstructions: 'keep the branch name', alwaysCarry: 'Re-read HANDOFF.md' } }, async ($, on) => {
  const seen = world(on)
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, instructions: 'the plan', carry: 'ids' } as never)
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(seen.instructions).toEqual(['the plan\n\nkeep the branch name'])
  expect(seen.appended.length).toBe(1)
  expect(seen.appended[0]).toContain('Re-read HANDOFF.md')
  expect(seen.appended[0]).toContain('ids')
})

// A task notification or a typed message delivered into the turn that made the
// request (seen live: 67 notes for 43 requests, 25 needless replacements).
test('a prompt delivered into the turn of the request gets one short note', async ($, on) => {
  const seen = world(on)
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  await $.prompt.submit({ text: 'first', turnId: 'T1' } as never)
  await $.prompt.submit({ text: 'second', turnId: 'T1' } as never)
  const note = JSON.stringify(seen.prompts[0]?.context ?? [])
  expect(note).toContain('still scheduled for the end of this turn')
  expect(note).toContain('The request stands')
  expect(seen.prompts[1]?.context).toBe(undefined)
})

test('a later turn gets the long note once', async ($, on) => {
  const seen = world(on)
  await queuedTurn($, seen)
  await $.prompt.submit({ text: 'into T2', turnId: 'T2' } as never)
  expect(JSON.stringify(seen.prompts[0]?.context ?? [])).toContain('has not run yet')
  expect(seen.prompts[1]?.context).toBe(undefined)
})

test('what the engine adds beside the arguments is not taken for a misspelled field', async ($, on) => {
  world(on)
  const res = await $.tool.call({ tool: TOOL, carry: 'c', requestMeta: { trace: 'x' } } as never)
  expect(JSON.stringify(res)).toContain('Compaction scheduled')
})

test('log lines name the session', async ($, on) => {
  const seen = world(on)
  await $.tool.call({ tool: TOOL } as never)
  await $.tool.call({ tool: CANCEL } as never)
  const lines = (seen.files['/nonexistent-home/.claude/self-compact/mod.log'] ?? '').trim().split('\n')
  expect(lines.length).toBe(2)
  expect(lines[0]).toContain(' S1 scheduled for end of turn')
  expect(lines[1]).toContain(' S1 cancelled')
})

// The compaction needs the turn to end. Agents often kept working after the
// request, the context filled up and the automatic compaction fired first.
test('after a request the main agent\'s other tool calls are refused until it ran', async ($, on) => {
  const seen = world(on)
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: WORK } as never)
  expect(seen.ran).toEqual([WORK])
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  const refused = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(refused).toContain('you scheduled a compaction')
  expect(refused).toContain('End your turn now')
  expect(seen.ran).toEqual([WORK])
  await $.tool.call({ tool: WORK, agentId: 'agent-1' } as never) // a sub-agent goes on working
  expect(seen.ran).toEqual([WORK, WORK])
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  await $.tool.call({ tool: WORK } as never)
  expect(seen.ran).toEqual([WORK, WORK, WORK])
})

test('a refused agent can replace or cancel the request, and then work again', async ($, on) => {
  const seen = world(on)
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  await $.tool.call({ tool: WORK } as never)
  await $.tool.call({ tool: WORK } as never)
  const third = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(third).toContain('refusal 3 in a row')
  const replaced = await $.tool.call({ tool: TOOL, carry: 'new step' } as never)
  expect(JSON.stringify(replaced)).toContain('request replaced')
  expect(JSON.stringify(await $.tool.call({ tool: CANCEL } as never))).toContain('Compaction cancelled')
  await $.tool.call({ tool: WORK } as never)
  expect(seen.ran).toEqual([WORK])
  expect(seen.logs.filter(l => l.text.includes(`refused ${WORK}`)).length).toBe(3)
})

test('a turn that starts before the compaction is refused tools too, then compacts', async ($, on) => {
  const seen = world(on)
  await queuedTurn($, seen)
  expect(JSON.stringify(seen.prompts[0]?.context ?? [])).toContain('your other tool calls are refused')
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).toContain('you scheduled a compaction')
  await $.turn.complete(ended('T2'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(seen.ran).toEqual([])
})

test('allowAfterRequest names tools that stay allowed', { options: { allowAfterRequest: 'SendMessage, mcp__notes__*' } }, async ($, on) => {
  const seen = world(on)
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  await $.tool.call({ tool: NOTES } as never)
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).toContain('you scheduled a compaction')
  expect(seen.ran).toEqual([NOTES])
})

test('blockToolsAfterRequest off: the call runs and the agent is reminded', { options: { blockToolsAfterRequest: false } }, async ($, on) => {
  const seen = world(on)
  const scheduled = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'c' } as never))
  expect(scheduled).not.toContain('are refused')
  const res = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(seen.ran).toEqual([WORK])
  expect(res).toContain('waiting for this turn to end')
})

test('an agent that will not end its turn has it ended, and the compaction runs', async ($, on) => {
  const seen = world(on)
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'c', resume: 'go on' } as never)
  let last = ''
  for (let i = 0; i < 6; i++) last = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  await seen.clock.settle()
  expect(last).toContain('the self-compact plugin is ending it now')
  expect(seen.aborted).toEqual(['T1'])
  expect(seen.ran).toEqual([])
  await $.turn.complete({ turnId: 'T1', reason: 'aborted', isAborted: true, answer: '', durationMs: 1 } as never)
  await seen.clock.advance(SETTLE_MS)
  expect(seen.compacts).toBe(1)
  expect(seen.prompts.map(p => p.text.split('\n')[0])).toEqual(['go on'])
})

test('where the turn cannot be ended the request is cancelled and the agent is told', async ($, on) => {
  const seen = world(on) // no turn.start: the plugin knows no running turn
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  for (let i = 0; i < 6; i++) await $.tool.call({ tool: WORK } as never)
  await seen.clock.settle()
  expect(seen.aborted).toEqual([])
  await $.tool.call({ tool: WORK } as never)
  expect(seen.ran).toEqual([WORK])
  await $.prompt.submit({ text: 'next' } as never)
  expect(JSON.stringify(seen.prompts[0]?.context ?? [])).toContain('the request was cancelled')
})

// 0.6.0: an agent that never asks ran into the host's automatic compaction mid-task,
// with nothing carried. remindAtTokens asks it to; autoCompactAtTokens is the safety net.
const remindAt = { remindAtTokens: 100_000, autoCompactAtTokens: 150_000 }

test('remindAtTokens: one note per turn, beside the first tool result, from the reminder point on', { options: remindAt }, async ($, on) => {
  const seen = world(on)
  seen.usage = 90_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).not.toContain('self-compact')
  seen.usage = 120_000
  expect(JSON.stringify(await $.tool.call({ tool: WORK, agentId: 'agent-1' } as never))).not.toContain('self-compact')
  const first = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(first).toContain('your context holds 120k tokens, past the reminder point of 100k')
  expect(first).toContain('call request_compaction as the last action of this turn')
  expect(first).toContain('From 150k tokens the plugin compacts by itself')
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).not.toContain('self-compact')
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(0) // below autoCompactAtTokens
  // A prompt that starts the next turn gets the note; that turn's tool results do not.
  await $.prompt.submit({ text: 'next' } as never)
  await $.turn.start({ turnId: 'T2', text: 'next' })
  expect(JSON.stringify(seen.prompts[0]?.context ?? [])).toContain('past the reminder point')
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).not.toContain('self-compact')
  expect(seen.ran.length).toBe(5)
})

test('remindAtTokens: within one long turn the note comes again after 20k of growth, and names the own compaction', { options: remindAt }, async ($, on) => {
  const seen = world(on)
  const call = async (tokens: number) => {
    seen.usage = tokens
    return JSON.stringify(await $.tool.call({ tool: WORK } as never))
  }
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(await call(120_000)).toContain('your context holds 120k tokens')
  expect(await call(135_000)).not.toContain('self-compact')
  const second = await call(141_000)
  expect(second).toContain('your context has grown to 141k tokens and no compaction is requested (reminder point 100k)')
  expect(second).toContain('From 150k tokens the plugin compacts by itself')
  expect(await call(155_000)).not.toContain('self-compact')
  const third = await call(165_000)
  expect(third).toContain('has grown to 165k tokens')
  expect(third).toContain('It is past 150k tokens: when this turn ends the plugin compacts by itself')
  expect(seen.logs.filter(l => l.text.startsWith('self-compact: reminded')).length).toBe(3)
  // Once the agent has asked, the notes stop.
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  expect(await call(199_000)).not.toContain('reminder point')
})

test('remindAtTokens: no note while a request waits, where the size is unknown, or by default', { options: { remindAtTokens: 100_000 } }, async ($, on) => {
  const seen = world(on)
  await $.turn.start({ turnId: 'T1', text: 'work' })
  const unknown = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(unknown).not.toContain('self-compact')
  seen.usage = 120_000
  const scheduled = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'c' } as never))
  expect(scheduled).not.toContain('reminder point')
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).not.toContain('reminder point')
  const note = JSON.stringify(await $.tool.call({ tool: CANCEL } as never))
  expect(note).not.toContain('reminder point')
  expect(seen.logs.some(l => l.text.startsWith('self-compact: reminded'))).toBe(false)
})

test('by default there is no reminder and no own compaction', async ($, on) => {
  const seen = world(on)
  seen.usage = 199_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).not.toContain('self-compact')
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(0)
})

const auto = { autoCompactAtTokens: 150_000, alwaysInstructions: 'keep the branch name', alwaysCarry: 'Re-read HANDOFF.md' }

test('autoCompactAtTokens: the plugin compacts by itself, with the fixed instructions, alwaysCarry and the note, no resume', { options: auto }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(seen.instructions).toEqual(['keep the branch name'])
  expect(seen.appended.length).toBe(1)
  const carried = seen.appended[0] ?? ''
  expect(carried).toContain('started this compaction by itself, because the context reached 160k tokens')
  expect(carried).toContain('no next step was carried')
  expect(carried.indexOf('Re-read HANDOFF.md')).toBeLessThan(carried.indexOf('by itself'))
  expect(seen.prompts).toEqual([])
  expect((store.lastAt as Record<string, number[]>).S1?.length).toBe(1) // recorded like any self-compaction
  expect(seen.logs.some(l => l.text.includes('compacting by itself'))).toBe(true)
})

test('autoCompactAtTokens: not below the threshold, not on a sub-agent turn, not after a stopped or failed turn', { options: auto }, async ($, on) => {
  const seen = world(on)
  seen.usage = 140_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.turn.complete(ended('T1'))
  seen.usage = 160_000
  await $.turn.complete({ ...ended('A1'), agentId: 'agent-1' } as never)
  await $.turn.start({ turnId: 'T2', text: 'work' })
  await $.turn.complete({ turnId: 'T2', reason: 'aborted', isAborted: true, answer: '', durationMs: 1 } as never)
  await $.turn.start({ turnId: 'T3', text: 'work' })
  await $.turn.complete({ turnId: 'T3', reason: 'error', isAborted: false, answer: '', durationMs: 1 } as never)
  await seen.clock.settle()
  expect(seen.compacts).toBe(0)
  expect(seen.logs.filter(l => l.text.includes('own compaction not started')).length).toBe(2)
  // A stopped turn is not a dropped request: the model is not told anything.
  await $.prompt.submit({ text: 'next' } as never)
  expect(seen.prompts[0]?.context).toBe(undefined)
})

test('autoCompactAtTokens: a waiting request runs instead, with its own carry', { options: auto }, async ($, on) => {
  const seen = world(on)
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'my ids' } as never)
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(seen.appended[0]).toContain('my ids')
  expect(seen.appended[0]).not.toContain('by itself')
})

test('autoCompactAtTokens: a turn that starts first drops the own compaction', { options: auto }, async ($, on) => {
  const seen = world(on)
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.turn.complete(ended('T1'))
  await $.turn.start({ turnId: 'T2', text: 'queued' })
  await seen.clock.settle()
  expect(seen.compacts).toBe(0)
  expect(seen.logs.some(l => l.text.includes('own compaction dropped: turn T2 started first'))).toBe(true)
})

test('autoCompactAtTokens: an own compaction that a hook skipped is not tried again at every turn\'s end', { options: auto }, async ($, on) => {
  const seen = world(on, {}, true)
  seen.usage = 160_000
  seen.skip = 'not now'
  for (const turn of ['T1', 'T2', 'T3']) {
    await $.turn.start({ turnId: turn, text: 'work' })
    await $.turn.complete(ended(turn))
    await seen.clock.settle()
    await seen.clock.advance(MIN)
  }
  expect(seen.tries).toBe(1)
  expect(seen.compacts).toBe(0)
  // Nothing was requested, so the model is not told that a request was lost.
  await $.prompt.submit({ text: 'next' } as never)
  expect(JSON.stringify(seen.prompts[0]?.context ?? [])).not.toContain('did not run')
  // After the 10 minutes it may try once more.
  await seen.clock.advance(10 * MIN)
  seen.skip = undefined
  await $.turn.start({ turnId: 'T4', text: 'work' })
  await $.turn.complete(ended('T4'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
})

test('autoCompactAtTokens: at most one per 10 minutes; the request limits do not refuse it', { options: { ...auto, burstLimit: 1, minIntervalMinutes: 60, minContextTokens: 500_000 } }, async ($, on) => {
  const seen = world(on, { lastAt: { S1: [NOW - MIN] } }, true)
  seen.usage = 160_000
  for (const turn of ['T1', 'T2']) {
    await $.turn.start({ turnId: turn, text: 'work' })
    await $.turn.complete(ended(turn))
    await seen.clock.settle()
    await seen.clock.advance(MIN)
  }
  expect(seen.compacts).toBe(1)
  expect(seen.logs.some(l => l.text.includes('the last one was 60 s ago (at most one per 10 min)'))).toBe(true)
  await seen.clock.advance(10 * MIN)
  await $.turn.start({ turnId: 'T3', text: 'work' })
  await $.turn.complete(ended('T3'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(2)
})

test('autoCompactAtTokens: a compaction that leaves the context above holds until it has been below once', { options: auto }, async ($, on) => {
  const seen = world(on)
  seen.usage = 160_000
  seen.after = 155_000
  const turn = async (id: string) => {
    await $.turn.start({ turnId: id, text: 'work' })
    await $.turn.complete(ended(id))
    await seen.clock.settle()
    await seen.clock.advance(11 * MIN)
  }
  await turn('T1')
  expect(seen.compacts).toBe(1)
  await turn('T2')
  await turn('T3')
  expect(seen.compacts).toBe(1)
  const held = seen.logs.filter(l => l.text.includes('left the context at 155000 tokens'))
  expect(held.length).toBe(1)
  expect(held[0]?.to).toBe('transcript')
  seen.usage = 90_000
  await turn('T4')
  seen.usage = 160_000
  seen.after = 50_000
  await turn('T5')
  expect(seen.compacts).toBe(2)
})

// The desktop app: /compact reports no size afterwards, so the next measurement decides.
test('autoCompactAtTokens: via /compact, the next turn above the threshold holds instead of looping', { options: auto }, async ($, on) => {
  const seen = world(on)
  seen.refuses = true
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.turn.complete(ended('T1'))
  for (let i = 0; i < 130; i++) await seen.clock.advance(1000) // past the retries
  expect(seen.commands).toEqual(['compact'])
  expect(seen.args).toEqual(['keep the branch name'])
  expect(seen.appended[0]).toContain('by itself')
  await seen.clock.advance(11 * MIN)
  await $.turn.start({ turnId: 'T2', text: 'work' })
  await $.turn.complete(ended('T2'))
  for (let i = 0; i < 5; i++) await seen.clock.advance(1000)
  expect(seen.commands).toEqual(['compact'])
  expect(seen.logs.some(l => l.text.includes('no further own compaction'))).toBe(true)
})

test('instructionsFile: relative to the project root, read fresh, after the request\'s own text and alwaysInstructions', { options: { instructionsFile: 'docs/compact.md', alwaysInstructions: 'keep the branch name' } }, async ($, on) => {
  const seen = world(on)
  seen.root = '/proj'
  seen.files['/proj/docs/compact.md'] = 'old text'
  await $.turn.start({ turnId: 'T1', text: 'work' })
  const res = JSON.stringify(await $.tool.call({ tool: TOOL, instructions: 'the plan' } as never))
  expect(res).toContain('instructions: yours (8 chars) + alwaysInstructions (20 chars) + file /proj/docs/compact.md (8 chars)')
  seen.files['/proj/docs/compact.md'] = 'file text'
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.instructions).toEqual(['the plan\n\nkeep the branch name\n\nfile text'])
  // A typed /compact gets it too, and a text that already holds it is not doubled.
  await $.session.compact({ trigger: 'manual', instructions: 'mine', messages: [hello] })
  await $.session.compact({ trigger: 'manual', instructions: 'mine\n\nkeep the branch name\n\nfile text', messages: [hello] })
  expect(seen.instructions.slice(1)).toEqual(['mine\n\nkeep the branch name\n\nfile text', 'mine\n\nkeep the branch name\n\nfile text'])
})

test('instructionsFile: ~/ is under HOME', { options: { instructionsFile: '~/compact.md' } }, async ($, on) => {
  const seen = world(on)
  seen.files['/nonexistent-home/compact.md'] = 'home text'
  await $.session.compact({ trigger: 'auto', messages: [hello] })
  expect(seen.instructions).toEqual(['home text'])
})

test('instructionsFile: without a project root, CLAUDE_PROJECT_DIR is used', { options: { instructionsFile: 'compact.md' } }, async ($, on) => {
  const seen = world(on, {}, false, { CLAUDE_PROJECT_DIR: '/work/' })
  seen.files['/work/compact.md'] = 'env text'
  await $.session.compact({ trigger: 'auto', messages: [hello] })
  expect(seen.instructions).toEqual(['env text'])
})

test('instructionsFile: missing or unusable, the compaction goes ahead and the log says so once', { options: { instructionsFile: 'compact.md', alwaysInstructions: 'keep the branch name' } }, async ($, on) => {
  const seen = world(on)
  // No project root and no CLAUDE_PROJECT_DIR: a relative path is unusable.
  const res = JSON.stringify(await $.tool.call({ tool: TOOL } as never))
  expect(res).toContain('file compact.md (missing, empty or unreadable now; left out)')
  await $.session.compact({ trigger: 'manual', messages: [hello] })
  expect(seen.instructions).toEqual(['keep the branch name'])
  expect(seen.logs.filter(l => l.text.includes('project folder is unknown')).length).toBe(1)
  // With a root but no file: compacted without it, logged once.
  seen.root = '/proj'
  await $.session.compact({ trigger: 'manual', messages: [hello] })
  await $.session.compact({ trigger: 'manual', messages: [hello] })
  expect(seen.compacts).toBe(3)
  const missing = seen.logs.filter(l => l.text.includes('/proj/compact.md is missing or unreadable'))
  expect(missing.length).toBe(1)
  expect(missing[0]?.to).toBe('transcript')
})

test('instructionsFile: only the first 8000 characters are used, and the log says so', { options: { instructionsFile: '/abs/compact.md' } }, async ($, on) => {
  const seen = world(on)
  seen.files['/abs/compact.md'] = 'x'.repeat(8001)
  await $.session.compact({ trigger: 'manual', messages: [hello] })
  expect(seen.instructions[0]?.length).toBe(8000)
  expect(seen.logs.some(l => l.text.includes('is 8001 characters; only the first 8000'))).toBe(true)
})

test('instructionsFile: the tool description says that instructions can be left out', { options: { instructionsFile: 'docs/compact.md' } }, async ($, on) => {
  world(on)
  const described: string[] = []
  on('tool.register', ($, e) => {
    described.push(String((e as { description?: string }).description))
    return { value: undefined } as never
  })
  on('session.start', () => ({ cwd: '/proj' }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: false } as never)
  const mine = described.find(d => d.startsWith('Compact your own context')) ?? ''
  expect(mine).toContain('An instructions file is configured (docs/compact.md)')
  expect(mine).toContain('leave `instructions` out')
})

// The resume prompt after a compaction: a message queued during the compaction can
// start the next turn first (seen in use). The prompt is held back briefly; if
// another main-loop turn starts, that turn's tool calls decide whether it still comes.
const modLog = (seen: ReturnType<typeof world>) => seen.files['/nonexistent-home/.claude/self-compact/mod.log'] ?? ''
const firstLines = (seen: ReturnType<typeof world>) => seen.prompts.map(p => p.text.split('\n')[0])

async function compactWithResume($: Parameters<TestBody>[0], seen: ReturnType<typeof world>, resume = 'Port the parser') {
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'ids', resume } as never)
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBeGreaterThan(0)
}

test('resume (a): with no other turn the prompt is sent after a short wait', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  expect(seen.prompts).toEqual([])
  await seen.clock.advance(SETTLE_MS)
  expect(firstLines(seen)).toEqual(['Port the parser'])
  expect(seen.prompts[0]?.text).toContain('Skip what you already did.')
  expect(seen.appended.join()).toContain('act on it in the next turn, together with whatever message starts that turn')
})

test('resume (b): another turn that makes 10 tool calls drops the prompt for good', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 10; i++) await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  expect(seen.prompts).toEqual([])
  await $.turn.complete(ended('T2'))
  await seen.clock.advance(60_000)
  expect(seen.prompts).toEqual([])
  expect(modLog(seen)).toContain('resume prompt dropped: 10 tool calls since the compaction')
})

// The default is above what orienting after a compaction takes (the playbook's own list
// is about seven calls): a turn that only did that has not done the next step.
test('resume (c): another turn with fewer tool calls gets the prompt when it ends', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 9; i++) await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  expect(seen.prompts).toEqual([])
  await $.turn.complete(ended('T2'))
  await seen.clock.settle()
  expect(firstLines(seen)).toEqual(['Port the parser'])
  expect(seen.prompts[0]?.text).toContain('(Queued when the compaction finished')
})

test('resume (d): resumeSkipAfterToolCalls 0 queues the prompt at once and never drops it', { options: { resumeSkipAfterToolCalls: 0 } }, async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  expect(firstLines(seen)).toEqual(['Port the parser'])
  expect(seen.appended.join()).toContain('it is also queued as a prompt')
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 5; i++) await $.tool.call({ tool: WORK } as never)
  await $.turn.complete(ended('T2'))
  await seen.clock.advance(60_000)
  expect(seen.prompts.length).toBe(1)
  expect(modLog(seen)).not.toContain('dropped')
})

test('resume (d): the threshold is the option; the tool description names it', { options: { resumeSkipAfterToolCalls: 3 } }, async ($, on) => {
  const seen = world(on)
  const described: string[] = []
  on('tool.register', ($, e) => {
    described.push(String((e as { description?: string }).description))
    return { value: undefined } as never
  })
  on('session.start', () => ({ cwd: '/proj' }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: false } as never)
  expect(described.find(d => d.startsWith('Compact your own context'))).toContain('fewer than 3 tool calls')
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 3; i++) await $.tool.call({ tool: WORK } as never)
  await $.turn.complete(ended('T2'))
  await seen.clock.advance(60_000)
  expect(seen.prompts).toEqual([])
  expect(modLog(seen)).toContain('resume prompt dropped: 3 tool calls since the compaction')
})

test('resume (e): sub-agent tool calls do not count', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'agent message' })
  for (let i = 0; i < 8; i++) await $.tool.call({ tool: WORK, agentId: 'A1' } as never)
  await $.tool.call({ tool: WORK } as never)
  await $.turn.complete(ended('T2'))
  await seen.clock.settle()
  expect(firstLines(seen)).toEqual(['Port the parser'])
})

test('resume (f): a new request drops the held prompt; the new one brings its own', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  await $.tool.call({ tool: TOOL, carry: 'ids', resume: 'Write the tests' } as never)
  await $.turn.complete(ended('T2'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(2)
  await seen.clock.advance(60_000)
  expect(firstLines(seen)).toEqual(['Write the tests'])
  expect(modLog(seen)).toContain('resume prompt dropped: a new request_compaction')
})

test('resume (f): cancel_compaction drops the held prompt', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  const res = await $.tool.call({ tool: CANCEL } as never)
  expect(JSON.stringify(res)).toContain('the resume prompt of the last one is dropped')
  await $.turn.complete(ended('T2'))
  await seen.clock.advance(60_000)
  expect(seen.prompts).toEqual([])
})

test('resume (f): the session ending drops the held prompt', async ($, on) => {
  const seen = world(on)
  on('session.end', () => ({ sessionId: 'S1' }))
  await compactWithResume($, seen)
  await $.session.end({ reason: 'other' } as never)
  await seen.clock.advance(60_000)
  expect(seen.prompts).toEqual([])
  expect(modLog(seen)).toContain('resume prompt dropped: the session ended')
})

test('resume: a turn whose end is never reported hands the decision to the next turn', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 4; i++) await $.tool.call({ tool: WORK } as never)
  await $.turn.start({ turnId: 'T3', text: 'agent message' })
  for (let i = 0; i < 6; i++) await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  expect(seen.prompts).toEqual([])
  await $.turn.complete(ended('T3'))
  await seen.clock.advance(60_000)
  expect(seen.prompts).toEqual([])
  expect(modLog(seen)).toContain('resume prompt dropped: 10 tool calls since the compaction')
})

const STALL_MS = 10 * 60_000

test('resume: a turn that never reports its end does not hold the prompt for good', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  // Still working: a tool call in every window keeps the prompt held.
  await seen.clock.advance(STALL_MS - 1000)
  await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(STALL_MS)
  expect(seen.prompts).toEqual([])
  // A whole window without one: decided as at a turn's end.
  await seen.clock.advance(STALL_MS)
  expect(firstLines(seen)).toEqual(['Port the parser'])
  expect(modLog(seen)).toContain('resume prompt queued: turn T2 made no tool call for 10 min, its end was not reported, after 2 tool calls')
})

test('resume: with the work done, such a turn drops the prompt', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 10; i++) await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  await seen.clock.advance(STALL_MS)
  expect(seen.prompts).toEqual([])
  expect(modLog(seen)).toContain('resume prompt dropped: 10 tool calls since the compaction')
  // Nothing is left for a later turn's end to decide.
  await $.turn.complete(ended('T2'))
  await seen.clock.advance(STALL_MS)
  expect(seen.prompts).toEqual([])
})

// The end of an earlier turn can arrive after the next turn started. It must not decide:
// the turn that runs now may do the work, or replace the prompt.
test("resume: a late end of an earlier turn leaves the decision to the running turn", async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  await $.turn.start({ turnId: 'T3', text: 'agent message' })
  await $.turn.complete(ended('T2'))
  await seen.clock.settle()
  expect(seen.prompts).toEqual([])
  await $.turn.complete(ended('T3'))
  await seen.clock.settle()
  expect(firstLines(seen)).toEqual(['Port the parser'])
  expect(modLog(seen)).toContain('resume prompt queued: turn T3 ended after 1 tool calls')
})

test('resume: a new request while an earlier turn\'s end is handled drops the prompt, and it is not sent', async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  const late = $.turn.complete(ended('T2'))
  await $.turn.start({ turnId: 'T3', text: 'agent message' })
  await $.tool.call({ tool: TOOL, carry: 'new' } as never)
  await late
  await seen.clock.settle()
  expect(seen.prompts).toEqual([])
  expect(modLog(seen)).toContain('resume prompt dropped: a new request_compaction')
})

test("resume: the turn's end and the look after ten minutes together send the prompt once", async ($, on) => {
  const seen = world(on)
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  await seen.clock.advance(STALL_MS - 1)
  const end = $.turn.complete(ended('T2'))
  await seen.clock.advance(1)
  await end
  await seen.clock.settle()
  expect(seen.prompts.length).toBe(1)
  await seen.clock.advance(STALL_MS * 3)
  expect(seen.prompts.length).toBe(1)
})

// A sub-agent's turn raises turn.start too (seen in the plugin's log: a compaction waited
// for a "turn" whose end the main loop never reports).
test("a sub-agent's turn neither defers the compaction nor decides the resume prompt", async ($, on) => {
  const seen = world(on)
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'ids', resume: 'Port the parser' } as never)
  await $.turn.start({ turnId: 'A1-1', text: 'review this', agentId: 'A1' } as never)
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(modLog(seen)).not.toContain('deferred')
  await $.turn.start({ turnId: 'A1-2', text: 'go on', agentId: 'A1' } as never)
  await seen.clock.advance(SETTLE_MS)
  expect(firstLines(seen)).toEqual(['Port the parser'])
})

// Where a host runs the plugin's prompt.submit hook again as its own prompt is about to
// start, the hook can still withhold it. The tests ask the way such a host would.
const NOTE = '\n\n(Queued when the compaction finished; the same text is in the carry block. Skip what you already did.)'
const asHost = ($: Parameters<TestBody>[0], text: string) =>
  $.prompt.submit({ text: text + NOTE, origin: { kind: 'plugin' } } as never)

test('resume: a sent prompt is withheld if the work was done before its turn starts', async ($, on) => {
  const seen = world(on)
  seen.hold = true // the prompt is sent and waits for an idle session
  await compactWithResume($, seen)
  await seen.clock.advance(SETTLE_MS)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 10; i++) await $.tool.call({ tool: WORK } as never)
  await $.turn.complete(ended('T2'))
  seen.hold = false
  expect(JSON.stringify(await asHost($, 'Port the parser'))).toContain('resume prompt dropped (10 tool calls after it was queued)')
  expect(seen.prompts).toEqual([])
})

test('resume: a dropped prompt does not take a later one with the same text with it', async ($, on) => {
  const seen = world(on)
  seen.hold = true
  await compactWithResume($, seen)
  await seen.clock.advance(SETTLE_MS) // sent, and its turn never starts
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  await $.tool.call({ tool: TOOL, carry: 'ids', resume: 'Port the parser' } as never)
  await $.turn.complete(ended('T2'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(2)
  await seen.clock.advance(SETTLE_MS) // the second prompt, same text, is sent
  seen.hold = false
  expect(JSON.stringify(await asHost($, 'Port the parser'))).not.toContain('dropped')
  expect(firstLines(seen)).toEqual(['Port the parser'])
})

// Sent at a turn's end (not after the short wait) and then replaced: withheld the same way.
test("resume: a prompt sent at a turn's end is withheld when a new request replaces it", async ($, on) => {
  const seen = world(on)
  seen.hold = true
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  await $.turn.complete(ended('T2')) // decided: sent, and its turn never starts
  expect(modLog(seen)).toContain('resume prompt queued: turn T2 ended after 1 tool calls')
  await $.turn.start({ turnId: 'T3', text: 'agent message' })
  await $.tool.call({ tool: TOOL, carry: 'new' } as never)
  seen.hold = false
  expect(JSON.stringify(await asHost($, 'Port the parser'))).toContain('a newer request or a cancel replaced it')
  expect(seen.prompts).toEqual([])
})

// Sent at a turn's end after 9 calls: those calls were weighed then. A call in a turn that
// starts before the prompt's own turn must not drop it after all (the agent would sit idle).
test("resume: a prompt sent at a turn's end is not withheld for a call in a later turn", async ($, on) => {
  const seen = world(on)
  seen.hold = true
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 9; i++) await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  await $.turn.complete(ended('T2'))
  expect(modLog(seen)).toContain('resume prompt queued: turn T2 ended after 9 tool calls')
  await $.turn.start({ turnId: 'T3', text: 'task notification' })
  await $.tool.call({ tool: WORK } as never)
  await $.turn.complete(ended('T3'))
  seen.hold = false
  expect(JSON.stringify(await asHost($, 'Port the parser'))).not.toContain('dropped')
  expect(firstLines(seen)).toEqual(['Port the parser'])
})

test("resume: a prompt sent at a turn's end is withheld when a later turn does the work", async ($, on) => {
  const seen = world(on)
  seen.hold = true
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  for (let i = 0; i < 9; i++) await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  await $.turn.complete(ended('T2'))
  await $.turn.start({ turnId: 'T3', text: 'agent message' })
  for (let i = 0; i < 10; i++) await $.tool.call({ tool: WORK } as never)
  await $.turn.complete(ended('T3'))
  seen.hold = false
  expect(JSON.stringify(await asHost($, 'Port the parser'))).toContain('resume prompt dropped (10 tool calls after it was queued)')
  expect(seen.prompts).toEqual([])
})

// A log write takes time on a disk. A request that drops the prompt while the line about
// sending it is being written must still find it sent (and mark it), not see it sent after.
// The next file write waits until the returned function is called.
function slowWrite(seen: ReturnType<typeof world>) {
  let open = () => {}
  seen.gate = new Promise<void>(resolve => (open = resolve))
  return open
}
const droppedByRequest = (seen: ReturnType<typeof world>) =>
  seen.logs.some(l => l.text.includes('resume prompt dropped: a new request_compaction'))

test("resume: a request while the send at a turn's end is being logged still withholds the prompt", async ($, on) => {
  const seen = world(on)
  seen.hold = true
  await compactWithResume($, seen)
  await $.turn.start({ turnId: 'T2', text: 'task notification' })
  await $.tool.call({ tool: WORK } as never)
  await seen.clock.advance(SETTLE_MS)
  const open = slowWrite(seen)
  const end = $.turn.complete(ended('T2'))
  await seen.clock.settle() // as far as it gets while the write waits
  expect(seen.gated).toContain('resume prompt queued: turn T2 ended after 1 tool calls')
  await $.turn.start({ turnId: 'T3', text: 'agent message' })
  const request = $.tool.call({ tool: TOOL, carry: 'new' } as never)
  await seen.clock.settle()
  expect(droppedByRequest(seen)).toBe(true)
  open()
  await request
  await end
  await seen.clock.settle()
  seen.hold = false
  expect(JSON.stringify(await asHost($, 'Port the parser'))).toContain('a newer request or a cancel replaced it')
  expect(seen.prompts).toEqual([])
})

test('resume: a request while the send after the short wait is being logged still withholds the prompt', async ($, on) => {
  const seen = world(on)
  seen.hold = true
  await compactWithResume($, seen)
  const open = slowWrite(seen)
  await seen.clock.advance(SETTLE_MS) // as far as it gets while the write waits
  expect(seen.gated).toContain('resume prompt queued')
  await $.turn.start({ turnId: 'T2', text: 'agent message' })
  const request = $.tool.call({ tool: TOOL, carry: 'new' } as never)
  await seen.clock.settle()
  expect(droppedByRequest(seen)).toBe(true)
  open()
  await request
  await seen.clock.settle()
  seen.hold = false
  expect(JSON.stringify(await asHost($, 'Port the parser'))).toContain('a newer request or a cancel replaced it')
  expect(seen.prompts).toEqual([])
})

test('the carry block says it wins over the summary', { options: { alwaysCarry: 'Re-read HANDOFF.md' } }, async ($, on) => {
  world(on)
  const res = await $.session.compact({ trigger: 'manual', messages: [hello] })
  expect(res.messages?.at(-1)?.text).toContain('Where the summary above and this block disagree, this block is right')
})

// 0.7.0: the reminder point per chat. remindAtTokens is one value for every chat; a
// chat with a different rhythm (a long review, a short errand) sets its own with
// /compact-reminder, or asks Claude, and it is kept under the session id.
const POINT = 'mcp__self-compact__compaction_reminder'
const KEY = 'remind:S1' // the store key of the test session's own reminder point
const DAY = 24 * 3600_000
const perChat = { remindAtTokens: 200_000 }
const slash = async ($: Parameters<TestBody>[0], args = '') =>
  (await $.command.run({ command: 'compact-reminder', args } as never)).text ?? ''
const work = async ($: Parameters<TestBody>[0]) => JSON.stringify(await $.tool.call({ tool: WORK } as never))

test("chat reminder: /compact-reminder sets this chat's point, and the note comes from it on", { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  seen.usage = 120_000
  const set = await slash($, '150k')
  expect(set).toContain('Compaction reminder for this chat set to 150k tokens (this chat only; the remindAtTokens option stays 200k tokens for other chats).')
  expect(set).toContain('The context now holds 120k of 200k tokens.')
  expect(set).not.toContain('already past it')
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW })
  expect(seen.commands).toEqual([]) // answered by the plugin: no command ran beneath it
  expect(seen.toasts).toEqual([]) // the command's answer is on screen already
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(await work($)).not.toContain('self-compact')
  seen.usage = 160_000
  expect(await work($)).toContain("your context holds 160k tokens, past this chat's reminder point of 150k")
  expect(await work($)).not.toContain('self-compact')
  seen.usage = 181_000
  expect(await work($)).toContain("no compaction is requested (this chat's reminder point 150k)")
  expect(modLog(seen)).toContain("S1 reminder point of this chat set to 150000 tokens (command); remindAtTokens is 200000")
  expect(modLog(seen)).toContain("context 160000 tokens, this chat's reminder point 150000 (turn T1)")
  // The prompt that starts the next turn carries it too.
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  await $.prompt.submit({ text: 'next' } as never)
  expect(JSON.stringify(seen.prompts[0]?.context ?? [])).toContain("past this chat's reminder point of 150k")
})

test("chat reminder: a higher point or `off` silences the option's reminder in this chat; `default` brings it back", { options: { remindAtTokens: 100_000 } }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  seen.usage = 120_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(await slash($, '180k')).toContain('set to 180k tokens')
  expect(await work($)).not.toContain('self-compact')
  const off = await slash($, 'off')
  expect(off).toContain('Compaction reminder switched off for this chat only (the remindAtTokens option stays 100k tokens for other chats).')
  expect(store[KEY]).toEqual({ tokens: 0, at: NOW })
  seen.usage = 199_000
  expect(await work($)).not.toContain('self-compact')
  expect(await slash($)).toContain('No compaction reminder in this chat: it is switched off for this chat only (the remindAtTokens option is 100k tokens).')
  const back = await slash($, 'default')
  expect(back).toContain("This chat's own reminder point is removed; the remindAtTokens option applies again (a reminder from 100k tokens on).")
  expect(back).toContain('The context is already past it: the reminder comes beside the next tool result or prompt.')
  expect(KEY in store).toBe(false)
  expect(await work($)).toContain('your context holds 199k tokens, past the reminder point of 100k')
  expect(seen.logs.every(l => l.to === 'debug')).toBe(true) // routine: nothing in the transcript
})

test('chat reminder: with the option off, a chat can still have a reminder of its own', async ($, on) => {
  const seen = world(on)
  seen.usage = 130_000
  expect(await slash($)).toContain('No compaction reminder in this chat: the remindAtTokens option is off and this chat has no value of its own.')
  const set = await slash($, '120k')
  expect(set).toContain('set to 120k tokens (this chat only; the remindAtTokens option stays off for other chats).')
  expect(set).toContain('The context is already past it')
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(await work($)).toContain("past this chat's reminder point of 120k")
  expect(await slash($, 'reset')).toContain('the remindAtTokens option applies again (off, so no reminder).')
  seen.usage = 190_000
  expect(await work($)).not.toContain('self-compact')
})

test('chat reminder: the ways to write a size', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  world(on, store, true)
  for (const text of ['150k', '150K', '150 k', '150', '150000', '150,000', '150.000', '150_000', '0.15m', '0,15m', '150k tokens']) {
    delete store[KEY]
    expect(await slash($, text)).toContain('set to 150k tokens')
    expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW })
  }
  expect(await slash($, '150500')).toContain('set to 150,500 tokens')
  expect(await slash($, '150.5k')).toContain('set to 150,500 tokens')
  expect(await slash($, '1m')).toContain('set to 1000k tokens')
  // The smallest point is 10k tokens; a bare number below 1,000 counts thousands.
  expect(await slash($, '10')).toContain('set to 10k tokens')
  expect(await slash($, '10000')).toContain('set to 10k tokens')
  expect(await slash($, '999')).toContain('set to 999k tokens')
  for (const text of ['off', 'none', '0', 'OFF']) {
    delete store[KEY]
    expect(await slash($, text)).toContain('switched off for this chat only')
    expect(store[KEY]).toEqual({ tokens: 0, at: NOW })
  }
  for (const text of ['default', 'reset', 'clear', 'global']) {
    store[KEY] = { tokens: 1, at: NOW }
    expect(await slash($, text)).toContain("This chat's own reminder point is removed")
    expect(KEY in store).toBe(false)
  }
})

test('chat reminder: what is not a size changes nothing', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = { [KEY]: { tokens: 150_000, at: NOW } }
  const seen = world(on, store, true)
  for (const text of ['abc', '-5', '1e9', '150kk', '1.5', '150 000 0', '999999999999', 'off please']) {
    const res = await slash($, text)
    expect(res).toContain(`Not changed: "${text}" is not a context size.`)
    expect(res).toContain('Use /compact-reminder 150k')
  }
  expect(store).toEqual({ [KEY]: { tokens: 150_000, at: NOW } })
  expect(await slash($)).toContain('from 150k tokens on (set for this chat only; the remindAtTokens option is 200k tokens).')
  expect(modLog(seen)).toContain('reminder point not changed (command): "abc" is not a size')
})

// "1500" for 150000 or "1.5k" for 150k would bring the reminder beside every tool result.
test('chat reminder: a size below 10k tokens is taken for a typing error and changes nothing', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = { [KEY]: { tokens: 150_000, at: NOW } }
  const seen = world(on, store, true)
  const small = [['1000', '1k'], ['1500', '1,500'], ['1.000', '1k'], ['1.5k', '1,500'], ['5', '5k'], ['9999', '9,999'], ['0.005m', '5k']] as const
  for (const [text, said] of small) {
    const res = await slash($, text)
    expect(res).toContain(`Not changed: ${said} tokens is too small for a reminder point (the smallest is 10k tokens).`)
    expect(res).toContain('Use /compact-reminder 150k')
  }
  expect(store).toEqual({ [KEY]: { tokens: 150_000, at: NOW } })
  expect(await slash($)).toContain('from 150k tokens on (set for this chat only')
  expect(modLog(seen)).toContain('reminder point not changed (command): 1500 tokens is below 10000')
  // The tool answers the same, and nothing is shown to the person.
  const res = String((await $.tool.call({ tool: POINT, at: '1500' } as never) as { result?: unknown }).result)
  expect(res).toContain('Not changed: 1,500 tokens is too small for a reminder point')
  expect(res).toContain('Give `at` as a context size')
  expect(seen.toasts).toEqual([])
  expect(store).toEqual({ [KEY]: { tokens: 150_000, at: NOW } })
})

test('chat reminder: `on` undoes `off` and leaves every other point as it is', { options: { remindAtTokens: 100_000 } }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  seen.usage = 120_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  // Nothing to undo: the option's point is in force and stays.
  expect(await slash($, 'on')).toContain('from 100k tokens on (the remindAtTokens option; this chat has no value of its own).')
  expect(store).toEqual({})
  expect(await slash($, 'off')).toContain('switched off for this chat only')
  expect(await work($)).not.toContain('self-compact')
  const back = await slash($, 'on')
  expect(back).toContain("This chat's own reminder point is removed; the remindAtTokens option applies again (a reminder from 100k tokens on).")
  expect(KEY in store).toBe(false)
  expect(await work($)).toContain('your context holds 120k tokens, past the reminder point of 100k')
  // A point of the chat's own is a reminder that is on: `on` shows it and keeps it.
  expect(await slash($, '150k')).toContain('set to 150k tokens')
  expect(await slash($, 'ON')).toContain('from 150k tokens on (set for this chat only; the remindAtTokens option is 100k tokens).')
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW })
})

test('chat reminder: with no argument the command shows the point in force and where it comes from', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  const none = await slash($)
  expect(none).toContain('Compaction reminder in this chat: from 200k tokens on (the remindAtTokens option; this chat has no value of its own).')
  expect(none).toContain('The host reports no context size at the moment; the reminder needs it.')
  expect(none).toContain('Change it with /compact-reminder <tokens | off | on | default>.')
  seen.usage = 120_000
  const sized = await slash($, 'show')
  expect(sized).toContain('The context now holds 120k of 200k tokens.')
  // The option's own point is the window here: the reminder would never come.
  expect(sized).toContain('at or above the context window the host reports (200k)')
  expect(await slash($, '250k')).toContain('That point is at or above the context window the host reports (200k), so the reminder may never come.')
  const own = await slash($, '90k')
  expect(own).not.toContain('context window the host reports')
  expect(own).not.toContain('Change it with')
  expect(await slash($)).toContain('Compaction reminder in this chat: from 90k tokens on (set for this chat only; the remindAtTokens option is 200k tokens).')
  expect(store).toEqual({ [KEY]: { tokens: 90_000, at: NOW } }) // showing writes nothing
})

test('chat reminder: a point set earlier comes back with the chat, and a chat in use keeps it', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = { [KEY]: { tokens: 150_000, at: NOW - 2 * DAY } }
  const seen = world(on, store, true)
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(await work($)).toContain("past this chat's reminder point of 150k")
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW }) // used today: the entry is not let go as stale
})

test('chat reminder: an entry used within the last day is not written again', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = { [KEY]: { tokens: 0, at: NOW - DAY + 1000 } }
  const seen = world(on, store, true)
  seen.usage = 230_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(await work($)).not.toContain('self-compact') // off in this chat, though the context is past the option's 200k
  expect(store[KEY]).toEqual({ tokens: 0, at: NOW - DAY + 1000 })
})

test("chat reminder: another chat's point is neither used nor touched; entries unused for 180 days go when one is set", { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {
    'remind:S2': { tokens: 90_000, at: NOW - 10 * DAY },
    'remind:OLD': { tokens: 90_000, at: NOW - 181 * DAY },
    'remind:BROKEN': 'not an entry',
    lastAt: { S9: [NOW - MIN] },
  }
  const seen = world(on, store, true)
  seen.usage = 120_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(await work($)).not.toContain('self-compact') // S2's 90k is not this chat's
  expect(Object.keys(store).length).toBe(4) // reading prunes nothing
  expect(await slash($, '110k')).toContain('set to 110k tokens')
  expect(Object.keys(store).sort()).toEqual(['lastAt', KEY, 'remind:S2'].sort())
  expect(store['remind:S2']).toEqual({ tokens: 90_000, at: NOW - 10 * DAY })
  expect(store.lastAt).toEqual({ S9: [NOW - MIN] })
  expect(await work($)).toContain("past this chat's reminder point of 110k")
})

test('chat reminder: a lowered point is checked at the next tool result, though this turn had its note', { options: { remindAtTokens: 100_000 } }, async ($, on) => {
  const seen = world(on)
  seen.usage = 120_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  expect(await work($)).toContain('past the reminder point of 100k')
  expect(await work($)).not.toContain('self-compact')
  expect(await slash($, '110k')).toContain('The context is already past it')
  expect(await work($)).toContain("your context holds 120k tokens, past this chat's reminder point of 110k")
  expect(await work($)).not.toContain('self-compact')
})

test('chat reminder: Claude reads and sets it with the tool, and the person sees a change', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  seen.usage = 100_000
  const call = async (input: Record<string, unknown>) =>
    String((await $.tool.call({ tool: POINT, ...input } as never) as { result?: unknown }).result)
  expect(await call({})).toContain('from 200k tokens on (the remindAtTokens option; this chat has no value of its own).')
  expect(seen.toasts).toEqual([])
  const set = await call({ at: '150k' })
  expect(set).toContain('Compaction reminder for this chat set to 150k tokens (this chat only')
  expect(set).not.toContain('/compact-reminder')
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW })
  expect(await call({ at: 120000 })).toContain('set to 120k tokens')
  expect(await call({ at: 'off' })).toContain('switched off for this chat only')
  expect(await call({ at: 'default' })).toContain("This chat's own reminder point is removed")
  expect(KEY in store).toBe(false)
  expect(seen.toasts).toEqual([
    'Compaction reminder in this chat: 150k',
    'Compaction reminder in this chat: 120k',
    'Compaction reminder in this chat: off',
    'Compaction reminder in this chat: back to the default',
  ])
  const bad = await call({ at: 'soon' })
  expect(bad).toContain('Not changed: "soon" is not a context size.')
  expect(bad).toContain('Give `at` as a context size')
  expect(seen.toasts.length).toBe(4)
  expect(modLog(seen)).toContain('reminder point of this chat set to 150000 tokens (tool)')
})

test('chat reminder: a sub-agent cannot use the tool', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  const res = JSON.stringify(await $.tool.call({ tool: POINT, at: '50k', agentId: 'agent-1' } as never))
  expect(res).toContain('only the main agent can use this tool')
  expect(res).toContain('nothing was changed')
  expect(store).toEqual({})
  expect(seen.toasts).toEqual([])
  expect(modLog(seen)).toContain('refused: reminder point from sub-agent agent-1')
  expect(await slash($)).toContain('this chat has no value of its own')
})

test('chat reminder: while a request waits the tool is refused like any other; the command still works', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  seen.usage = 180_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  const refused = JSON.stringify(await $.tool.call({ tool: POINT, at: '150k' } as never))
  expect(refused).toContain('you scheduled a compaction')
  expect(JSON.stringify(await $.tool.call({ tool: POINT } as never))).toContain('you scheduled a compaction')
  expect(seen.logs.filter(l => l.text.includes(`refused ${POINT}`)).length).toBe(2) // counted like any other tool's
  expect(store).toEqual({})
  expect(seen.toasts).toEqual([])
  const set = await slash($, '150k')
  expect(set).toContain('set to 150k tokens')
  expect(set).not.toContain('already past it') // a compaction is on its way: no reminder is coming
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW })
  await $.turn.complete(ended('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
})

test("chat reminder: a point lowered by the tool brings the note beside that tool's own result", { options: perChat }, async ($, on) => {
  const seen = world(on)
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  const res = JSON.stringify(await $.tool.call({ tool: POINT, at: '150k' } as never))
  expect(res).toContain('set to 150k tokens')
  expect(res).not.toContain('the reminder comes beside the next tool result') // it comes with this one
  expect(res).toContain("your context holds 160k tokens, past this chat's reminder point of 150k")
  expect(await work($)).not.toContain('self-compact')
  // Reading the point is a tool call like any other: no second note in this turn.
  expect(JSON.stringify(await $.tool.call({ tool: POINT } as never))).not.toContain('your context')
})

test('chat reminder: a store that cannot be written is said, and the point holds for the session', { options: { remindAtTokens: 100_000 } }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  seen.storeFails = true
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  // A store that cannot be read is no "off": the option applies.
  expect(await work($)).toContain('your context holds 160k tokens, past the reminder point of 100k')
  const set = await slash($, '150k')
  expect(set).toContain('set to 150k tokens')
  expect(set).toContain("It could not be written to the plugin's store (")
  expect(set).toContain('store unavailable')
  expect(set).toContain('so it holds only until this session restarts or the plugin reloads.')
  expect(store).toEqual({})
  expect(await work($)).toContain("your context holds 160k tokens, past this chat's reminder point of 150k")
  expect(await slash($)).toContain('from 150k tokens on (set for this chat only')
})

// Two changes can overlap (the person types the command while Claude's tool call is
// still being written, or twice in a row): the store must end with the later one.
test('chat reminder: of two changes that overlap, the store keeps the later one', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  world(on, store, true)
  const set = slash($, '150k')
  const back = slash($, 'default')
  expect(await set).toContain('set to 150k tokens')
  expect(await back).toContain("This chat's own reminder point is removed")
  expect(KEY in store).toBe(false)
  expect(await slash($)).toContain('this chat has no value of its own')
  const gone = slash($, 'default')
  const again = slash($, '120k')
  await gone
  await again
  expect(store[KEY]).toEqual({ tokens: 120_000, at: NOW })
  expect(await slash($)).toContain('from 120k tokens on (set for this chat only')
  const first = slash($, '130k')
  const second = slash($, '140k')
  await first
  await second
  expect(store[KEY]).toEqual({ tokens: 140_000, at: NOW })
})

// A chat in use gets its entry written again once a day. A point set while that write
// is under way is written after it, and is what the waiting reader gets.
test("chat reminder: a point set while the day's rewrite of the entry is under way stands", { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = { [KEY]: { tokens: 150_000, at: NOW - 2 * DAY } }
  const seen = world(on, store, true)
  let open = () => {}
  seen.writeGate = new Promise<void>(resolve => (open = resolve))
  const shown = slash($) // reads 150k and writes the entry again: that write waits
  await seen.clock.settle()
  expect(seen.writeGate).toBe(undefined)
  const set = slash($, '120k')
  await seen.clock.settle()
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW - 2 * DAY }) // neither write is done
  open()
  expect(await shown).toContain('from 120k tokens on (set for this chat only')
  expect(await set).toContain('set to 120k tokens')
  expect(store[KEY]).toEqual({ tokens: 120_000, at: NOW })
})

// A check reads the point, then asks the host for the context size. `off` in between
// must win: the note would name a point that is no longer in force.
test('chat reminder: a point switched off while a check waits for the context size brings no note', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = { [KEY]: { tokens: 150_000, at: NOW } }
  const seen = world(on, store, true)
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  let open = () => {}
  seen.usageGate = new Promise<void>(resolve => (open = resolve))
  const first = $.tool.call({ tool: WORK } as never) // its check has read 150k and waits for the size
  await seen.clock.settle()
  expect(seen.usageGate).toBe(undefined)
  expect(await slash($, 'off')).toContain('switched off for this chat only')
  open()
  expect(JSON.stringify(await first)).not.toContain('self-compact')
  expect(await work($)).not.toContain('self-compact')
  expect(store[KEY]).toEqual({ tokens: 0, at: NOW })
  // And a point lowered in that wait is the one the note names.
  expect(await slash($, '170k')).toContain('set to 170k tokens')
  seen.usage = 175_000
  seen.usageGate = new Promise<void>(resolve => (open = resolve))
  const next = $.tool.call({ tool: WORK } as never)
  await seen.clock.settle()
  expect(seen.usageGate).toBe(undefined)
  expect(await slash($, '155k')).toContain('set to 155k tokens')
  open()
  expect(JSON.stringify(await next)).toContain("your context holds 175k tokens, past this chat's reminder point of 155k")
})

// The first check of a session reads the store. A point set while that read is under
// way must stand: the read began before it and holds the older state.
test('chat reminder: a point set while the store is being read is not overwritten by that read', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  let open = () => {}
  seen.storeGate = new Promise<void>(resolve => (open = resolve))
  const first = $.tool.call({ tool: WORK } as never) // its reminder check reads the store and waits
  await seen.clock.settle()
  expect(seen.storeGate).toBe(undefined)
  expect(await slash($, '150k')).toContain('set to 150k tokens')
  open()
  expect(JSON.stringify(await first)).toContain("past this chat's reminder point of 150k")
  expect(await slash($)).toContain('from 150k tokens on (set for this chat only')
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW })
})

// The note is logged before it is given, and the log is a file write. `off` in that wait
// must win as well.
test('chat reminder: a point switched off while the note is being logged brings no note', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = { [KEY]: { tokens: 150_000, at: NOW } }
  const seen = world(on, store, true)
  seen.usage = 160_000
  await $.turn.start({ turnId: 'T1', text: 'work' })
  await seen.clock.settle()
  let open = () => {}
  seen.gate = new Promise<void>(resolve => (open = resolve))
  const first = $.tool.call({ tool: WORK } as never) // its note is decided; the log line waits for the disk
  await seen.clock.settle()
  expect(seen.gate).toBe(undefined)
  expect(seen.gated).toContain("reminded: context 160000 tokens, this chat's reminder point 150000 (turn T1)")
  const off = slash($, 'off')
  await seen.clock.settle()
  open()
  expect(await off).toContain('switched off for this chat only')
  expect(JSON.stringify(await first)).not.toContain('self-compact')
  expect(await work($)).not.toContain('self-compact')
  expect(modLog(seen)).toContain("that note is not given: this chat's reminder point changed meanwhile (turn T1)")
})

// `on` reads the point before it decides; a size or `off` does not. A change asked for
// right after `on` must still come after it: changes are taken in the order they came.
test('chat reminder: a change asked for right after `on` stands', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = { [KEY]: { tokens: 0, at: NOW } }
  world(on, store, true)
  expect(await slash($)).toContain('it is switched off for this chat only')
  const undo = slash($, 'on')
  const set = slash($, '150k')
  expect(await undo).toContain("This chat's own reminder point is removed")
  expect(await set).toContain('set to 150k tokens')
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW })
  expect(await slash($)).toContain('from 150k tokens on (set for this chat only')
  // An `on` with nothing to undo does not undo the `off` that follows it.
  const none = slash($, 'on')
  const off = slash($, 'off')
  await none
  expect(await off).toContain('switched off for this chat only')
  expect(store[KEY]).toEqual({ tokens: 0, at: NOW })
  expect(await slash($)).toContain('it is switched off for this chat only')
  // And one that undoes an `off` leaves a `default` or a size after it as the last word.
  const back = slash($, 'on')
  const size = slash($, '120k')
  const gone = slash($, 'default')
  await back
  await size
  await gone
  expect(KEY in store).toBe(false)
  expect(await slash($)).toContain('this chat has no value of its own')
})

test('chat reminder: the tool and the command are registered at session start', async ($, on) => {
  const seen = world(on)
  const tools: { name?: string; description?: string; isDeferred?: boolean }[] = []
  on('tool.register', ($, e) => {
    tools.push(e as never)
    return { value: undefined } as never
  })
  on('session.start', () => ({ cwd: '/proj' }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: false } as never)
  expect(tools.map(t => t.name)).toEqual(['request_compaction', 'cancel_compaction', 'compaction_reminder'])
  expect(tools[2]?.description).toContain('Change it only when the user asks for it in this chat')
  expect(tools[2]?.description).toContain('"on" undoes it') // every way to set it is named
  expect(tools[2]?.isDeferred).toBe(undefined) // found by tool search, like cancel_compaction
  expect(seen.registered.length).toBe(1)
  expect(seen.registered[0]?.name).toBe('compact-reminder')
  expect(seen.registered[0]?.argumentHint).toBe('[tokens | off | on | default]')
  expect(seen.registered[0]?.immediate).toBe(true) // it answers mid-turn too
  expect(seen.logs.every(l => l.to === 'debug')).toBe(true)
})

test('chat reminder: a host without plugin commands still gets every tool', async ($, on) => {
  const seen = world(on)
  seen.noCommands = true
  const tools: string[] = []
  on('tool.register', ($, e) => {
    tools.push(String((e as { name?: string }).name))
    return { value: undefined } as never
  })
  on('session.start', () => ({ cwd: '/proj' }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: false } as never)
  expect(tools).toEqual(['request_compaction', 'cancel_compaction', 'compaction_reminder'])
  expect(seen.logs.some(l => l.text.includes('/compact-reminder is not available here: ') && l.text.includes('no plugin commands here'))).toBe(true)
  expect(seen.logs.some(l => l.text.includes('the compaction_reminder tool is not available here'))).toBe(false)
  expect(JSON.stringify(await $.tool.call({ tool: POINT, at: '150k' } as never))).toContain('set to 150k tokens')
})

test('chat reminder: a host that refuses the tool still gets the command', { options: perChat }, async ($, on) => {
  const store: Record<string, unknown> = {}
  const seen = world(on, store, true)
  const tools: string[] = []
  on('tool.register', ($, e) => {
    const name = String((e as { name?: string }).name)
    if (name === 'compaction_reminder') return { deny: 'no room for another tool' } as never
    tools.push(name)
    return { value: undefined } as never
  })
  on('session.start', () => ({ cwd: '/proj' }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: false } as never)
  expect(tools).toEqual(['request_compaction', 'cancel_compaction'])
  expect(seen.registered.map(c => c.name)).toEqual(['compact-reminder'])
  expect(seen.logs.some(l => l.text.includes('the compaction_reminder tool is not available here: ') && l.text.includes('no room for another tool'))).toBe(true)
  expect(seen.logs.some(l => l.text.includes('/compact-reminder is not available here'))).toBe(false)
  expect(await slash($, '150k')).toContain('set to 150k tokens')
  expect(store[KEY]).toEqual({ tokens: 150_000, at: NOW })
})

// 0.7.1: the reply comes before the compaction. Seen in use: a turn that the person's
// question started wrote its answer to a file, requested the compaction without a resume
// and ended with one short line, so the chat showed no answer. Such a turn is asked for
// the reply once, and the compaction waits for the end of the turn that prompt starts.
type Sim = Parameters<TestBody>[0]
type Seen = ReturnType<typeof world>
const ASK_WAIT_MS = 60_000 // a reply prompt that starts no turn within this lets the compaction run
const QUESTION = 'What does the page say about the second dose?'
const SHORT = 'Context saved; ready for your next message.' // how such a turn ended
const LONG = 'The page gives two doses. '.repeat(12) // a reply: 312 characters
const byPerson = { kind: 'sdk' } // how a message typed into the desktop app or an SDK host arrives
const endedWith = (turnId: string, answer: string) => ({ ...ended(turnId), answer })
const said = (role: 'user' | 'assistant', text: string): SessionMessage => ({ role, text, toolUses: [] })
const toolResult = { ...said('user', ''), toolResults: [{ tool_use_id: 'u1', text: 'ok', isError: false, result: 'ok' }] } as SessionMessage
const asks = (seen: Seen) =>
  seen.prompts.filter(p => p.text.startsWith('self-compact: your last turn ended with a compaction request'))
const stopped = (turnId: string) => ({ turnId, reason: 'aborted', isAborted: true, answer: '', durationMs: 1 }) as never

// One main-loop turn: `text` starts it (`origin`: who sent it; null: not said), it
// requests a compaction and ends with `answer` as its final text. Answers the tool's result.
async function turnOf(
  $: Sim,
  seen: Seen,
  turnId: string,
  text: string,
  { answer = SHORT, origin = byPerson as unknown, more = {} as Record<string, unknown>, request = {} as Record<string, unknown> } = {},
) {
  await $.prompt.submit({ text, ...(origin === null ? {} : { origin }), ...more } as never)
  await $.turn.start({ turnId, text })
  const result = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'c', ...request } as never))
  await $.turn.complete(endedWith(turnId, answer))
  await seen.clock.settle()
  return result
}

// The turn the reply prompt starts.
async function replyTurn($: Sim, seen: Seen, turnId: string, answer = 'Already answered.') {
  await $.turn.start({ turnId, text: 'the reply prompt' })
  await $.turn.complete(endedWith(turnId, answer))
  await seen.clock.settle()
}

test('reply first: a turn that ends without the reply is asked for it once, and the compaction waits for that turn', async ($, on) => {
  const seen = world(on)
  const result = await turnOf($, seen, 'T1', QUESTION)
  expect(result).toContain('A message from the user started this turn and you gave no resume')
  expect(seen.compacts).toBe(0)
  expect(asks(seen).length).toBe(1)
  const prompt = asks(seen)[0]?.text ?? ''
  expect(prompt).toContain('the chat shows no reply to the message that started it')
  expect(prompt).toContain(`«${QUESTION}»`)
  expect(prompt).toContain('what you wrote to a file or into the carry is not shown to the user')
  expect(prompt).toContain('Your other tool calls stay refused, so write it from what you already know.')
  expect(prompt).toContain('If the chat does show your reply, write only: Already answered.')
  expect(modLog(seen)).toContain('turn T1 ends with a request, no resume and at most 43 characters of text')
  expect(modLog(seen)).toContain('reply asked for before compacting (the request of turn T1 stays pending)')
  // Its turn: tools stay refused, and its end runs the compaction, whatever it wrote.
  await $.turn.start({ turnId: 'T2', text: 'the reply prompt' })
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).toContain('write it first, in full, as plain text')
  await $.turn.complete(endedWith('T2', 'Ok.'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(asks(seen).length).toBe(1)
  expect(seen.ran).toEqual([])
  await seen.clock.advance(ASK_WAIT_MS)
  expect(seen.compacts).toBe(1)
  expect(modLog(seen)).not.toContain('compacting without the reply')
})

test('reply first: a final text of 200 characters is a reply, one of 199 is not', async ($, on) => {
  const seen = world(on)
  const result = await turnOf($, seen, 'T1', QUESTION, { answer: 'a'.repeat(200) })
  expect(result).toContain('write it now, in full, as plain text with no tool call')
  expect(seen.compacts).toBe(1)
  expect(asks(seen)).toEqual([])
  expect(modLog(seen)).toContain('turn T1 wrote 200 characters of text for the person who started it')
  await turnOf($, seen, 'T2', QUESTION, { answer: ` ${'a'.repeat(199)}\n` })
  expect(seen.compacts).toBe(1)
  expect(asks(seen).length).toBe(1)
})

test('reply first: a long prompt is quoted by its first 500 characters', async ($, on) => {
  const seen = world(on)
  await turnOf($, seen, 'T1', `  ${'q'.repeat(600)}`)
  expect(asks(seen)[0]?.text).toContain(`«${'q'.repeat(500)} […]»`)
})

test('reply first: a reply written before the request is found in the chat', async ($, on) => {
  const seen = world(on)
  // The long answer of an earlier turn is not this turn's reply.
  seen.messages = [said('user', 'An earlier question'), said('assistant', LONG), said('user', QUESTION), said('assistant', SHORT)]
  await turnOf($, seen, 'T1', QUESTION)
  expect(seen.compacts).toBe(0)
  expect(asks(seen).length).toBe(1)
  await replyTurn($, seen, 'T2', LONG)
  expect(seen.compacts).toBe(1)
  // This turn wrote the reply, then called tools, then ended with one short line.
  seen.messages = [said('user', `${QUESTION} And the third?`), said('assistant', LONG), toolResult, said('assistant', SHORT)]
  await turnOf($, seen, 'T3', `${QUESTION} And the third?`)
  expect(seen.compacts).toBe(2)
  // Where the chat does not hold the prompt as it was submitted, the turn begins at the
  // last message that is not a tool result.
  seen.messages = [said('user', 'the same question, as the host stored it'), said('assistant', LONG), toolResult, said('assistant', SHORT)]
  await turnOf($, seen, 'T4', 'A third question')
  expect(seen.compacts).toBe(3)
  expect(asks(seen).length).toBe(1)
})

test('reply first: where the chat cannot be read, the final text decides', async ($, on) => {
  const seen = world(on)
  seen.messages = undefined
  await turnOf($, seen, 'T1', QUESTION, { answer: LONG })
  expect(seen.compacts).toBe(1)
  expect(asks(seen)).toEqual([])
  await turnOf($, seen, 'T2', QUESTION)
  expect(seen.compacts).toBe(1)
  expect(asks(seen).length).toBe(1)
})

test('reply first: with resume the reply may follow the compaction, so the turn is not asked', async ($, on) => {
  const seen = world(on)
  await $.prompt.submit({ text: QUESTION, origin: byPerson } as never)
  await $.turn.start({ turnId: 'T1', text: QUESTION })
  const bare = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'c' } as never))
  const withResume = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'c', resume: 'Answer the question about the second dose' } as never))
  expect(bare).toContain('you gave no resume')
  expect(withResume).toContain('request replaced')
  expect(withResume).not.toContain('you gave no resume')
  expect(withResume).toContain('End your turn now with one short line; do not start new work in this turn.')
  expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).toContain('End your turn now with one short line; your carry and resume')
  await $.turn.complete(endedWith('T1', SHORT))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(asks(seen)).toEqual([])
  await seen.clock.advance(SETTLE_MS)
  expect(firstLines(seen)).toEqual([QUESTION, 'Answer the question about the second dose'])
})

test("reply first: only a turn that a person's message started is asked", async ($, on) => {
  const seen = world(on)
  // However the person's message arrives; a plugin's prompt counts when it was
  // submitted as the person's own words.
  const people: unknown[] = [
    { kind: 'composer' },
    { kind: 'bridge' },
    { kind: 'sdk' },
    { kind: 'channel', server: 'chat' },
    { kind: 'slack-ping' },
    { kind: 'auto-continuation' },
    { kind: 'unclassified' },
    { kind: 'plugin', name: 'other', asUser: true },
  ]
  let n = 0
  for (const origin of people) {
    const result = await turnOf($, seen, `P${n}`, QUESTION, { origin })
    expect(result).toContain('A message from the user started this turn and you gave no resume')
    expect(asks(seen).length).toBe(n + 1)
    expect(seen.compacts).toBe(n)
    await replyTurn($, seen, `R${n}`)
    expect(seen.compacts).toBe(++n)
  }
  const others: [string, unknown, Record<string, unknown>][] = [
    ['a task notification', { kind: 'task-notification' }, {}],
    ['a scheduled prompt', { kind: 'scheduled-trigger' }, {}],
    ["another session's message", { kind: 'peer' }, {}],
    ["another plugin's prompt", { kind: 'plugin', name: 'other' }, {}],
    ['a prompt that does not say where it comes from', null, {}],
    ['/status', byPerson, { command: { name: 'status', args: '' } }],
    ["a notice of the engine's own", { kind: 'unclassified' }, { isMeta: true }],
  ]
  for (const [text, origin, more] of others) {
    const result = await turnOf($, seen, `T${n}`, text, { origin, more })
    expect(result).toContain('End your turn now with one short line; do not start new work in this turn.')
    expect(seen.compacts).toBe(++n)
  }
  expect(asks(seen).length).toBe(people.length)
  // The log says which prompt started a turn that was not asked.
  const log = modLog(seen)
  expect(log).toContain("no reply check for turn T8: no person's message started it (the last prompt to start a turn: task-notification)")
  expect(log).toContain('(the last prompt to start a turn: no origin)')
  expect(log).toContain('(the last prompt to start a turn: sdk, a slash command)')
  expect(log).toContain('(the last prompt to start a turn: unclassified, a notice)')
})

test('reply first: a message that arrives mid-turn starts no turn, the turn still owes its first message', async ($, on) => {
  const seen = world(on)
  await $.prompt.submit({ text: QUESTION, origin: byPerson } as never)
  await $.turn.start({ turnId: 'T1', text: QUESTION })
  await $.prompt.submit({ text: 'and be quick', origin: byPerson } as never)
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  await $.turn.complete(endedWith('T1', SHORT))
  await seen.clock.settle()
  expect(seen.compacts).toBe(0)
  expect(asks(seen)[0]?.text).toContain(`«${QUESTION}»`)
})

// (The text 'false' is not a case: the engine refuses it for a boolean option of plugin.json.)
test('askForReply false: the turn is not asked, the wording still puts the reply first', { options: { askForReply: false } }, async ($, on) => {
  const seen = world(on)
  const result = await turnOf($, seen, 'T1', QUESTION)
  expect(result).toContain('write it now, in full, as plain text with no tool call')
  expect(seen.compacts).toBe(1)
  expect(asks(seen)).toEqual([])
  expect(modLog(seen)).not.toContain('reply asked for')
})

test('reply first: where the reply prompt is dropped, the compaction runs at once', async ($, on) => {
  const seen = world(on)
  seen.dropPlugin = 'the session is closing'
  await turnOf($, seen, 'T1', QUESTION)
  expect(seen.compacts).toBe(1)
  expect(asks(seen)).toEqual([])
  expect(modLog(seen)).toContain('reply prompt did not start: the session is closing')
  expect(modLog(seen)).toContain('compacting without the reply: its prompt was dropped')
})

test('reply first: a reply prompt that starts no turn within 60 s lets the compaction run', async ($, on) => {
  const seen = world(on)
  seen.hold = true // the prompt is sent and its turn never starts
  await turnOf($, seen, 'T1', QUESTION)
  expect(seen.held.length).toBe(1)
  await seen.clock.advance(ASK_WAIT_MS - 1)
  expect(seen.compacts).toBe(0)
  await seen.clock.advance(1)
  expect(seen.compacts).toBe(1)
  expect(modLog(seen)).toContain('compacting without the reply: no turn started within 60 s')
  // Where a host then runs the hook for the late prompt, it is withheld.
  seen.hold = false
  const late = await $.prompt.submit({ text: seen.held[0], origin: { kind: 'plugin' } } as never)
  expect(JSON.stringify(late)).toContain('reply prompt dropped (the compaction it belonged to ran or was withdrawn)')
  expect(asks(seen)).toEqual([])
})

test('reply first: the reply prompt gets no "has not run yet" note, and is withheld once the request is cancelled', async ($, on) => {
  const seen = world(on)
  seen.hold = true
  await turnOf($, seen, 'T1', QUESTION)
  seen.hold = false
  // As a host does that runs the plugin's hook when the prompt is about to start.
  const asHostDoes = () => $.prompt.submit({ text: seen.held[0], origin: { kind: 'plugin' } } as never)
  await asHostDoes()
  expect(asks(seen).length).toBe(1)
  expect(JSON.stringify(asks(seen)[0]?.context ?? [])).not.toContain('has not run yet')
  // Any other prompt that starts a turn first is told, and is asked to answer in the chat.
  await $.prompt.submit({ text: 'something else' } as never)
  const note = JSON.stringify(seen.prompts[seen.prompts.length - 1]?.context ?? [])
  expect(note).toContain('has not run yet')
  expect(note).toContain('So answer this prompt briefly, as text in the chat, and end your turn.')
  expect(JSON.stringify(await $.tool.call({ tool: CANCEL } as never))).toContain('Compaction cancelled')
  expect(JSON.stringify(await asHostDoes())).toContain('reply prompt dropped (the compaction it belonged to ran or was withdrawn)')
  expect(asks(seen).length).toBe(1)
  await seen.clock.advance(ASK_WAIT_MS)
  expect(seen.compacts).toBe(0)
})

test('reply first: a stopped turn drops the request as before and is not asked', async ($, on) => {
  const seen = world(on)
  await $.prompt.submit({ text: QUESTION, origin: byPerson } as never)
  await $.turn.start({ turnId: 'T1', text: QUESTION })
  expect(JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'c' } as never))).toContain('you gave no resume')
  await $.turn.complete(stopped('T1'))
  await seen.clock.advance(ASK_WAIT_MS)
  expect(seen.compacts).toBe(0)
  expect(asks(seen)).toEqual([])
  expect(modLog(seen)).toContain('dropped (turn ended: aborted)')
})

test('reply first: a turn the plugin had to end is compacted without asking', async ($, on) => {
  const seen = world(on)
  await $.prompt.submit({ text: QUESTION, origin: byPerson } as never)
  await $.turn.start({ turnId: 'T1', text: QUESTION })
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  const refused = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(refused).toContain('if the chat does not show your reply to the user yet, write it first, in full')
  for (let i = 0; i < 5; i++) await $.tool.call({ tool: WORK } as never)
  await seen.clock.settle()
  expect(seen.aborted).toEqual(['T1'])
  await $.turn.complete(stopped('T1'))
  await seen.clock.settle()
  expect(seen.compacts).toBe(1)
  expect(asks(seen)).toEqual([])
})

test('reply first: the tool description and both reminder notes put the reply before the call', { options: remindAt }, async ($, on) => {
  const seen = world(on)
  const described: string[] = []
  on('tool.register', ($, e) => {
    described.push(String((e as { description?: string }).description))
    return { value: undefined } as never
  })
  on('session.start', () => ({ cwd: '/proj' }))
  await $.session.start({ cwd: '/proj', surface: null, isInteractive: false } as never)
  const mine = described.find(d => d.startsWith('Compact your own context')) ?? ''
  expect(mine).toContain('A reply this turn owes the user comes before the call: write it in full as text in the chat')
  expect(mine).toContain('or, when the work is not finished, give `resume` and reply after the compaction')
  await $.turn.start({ turnId: 'T1', text: 'work' })
  seen.usage = 120_000
  const first = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(first).toContain('If this turn owes the user a reply, write it first, in full, as text in the chat (a file is not a reply)')
  expect(first).toContain('call request_compaction as the last action of this turn')
  seen.usage = 141_000
  const again = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(again).toContain('write it in the chat before the call, in full, or give `resume`')
})

test('reply first: with blockToolsAfterRequest off, the reminder and the reply prompt fit', { options: { blockToolsAfterRequest: false } }, async ($, on) => {
  const seen = world(on)
  await $.prompt.submit({ text: QUESTION, origin: byPerson } as never)
  await $.turn.start({ turnId: 'T1', text: QUESTION })
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  const res = JSON.stringify(await $.tool.call({ tool: WORK } as never))
  expect(res).toContain('Finish now: with the reply this turn still owes the user, if any, as plain text, else with one short line.')
  await $.turn.complete(endedWith('T1', SHORT))
  await seen.clock.settle()
  expect(asks(seen).length).toBe(1)
  expect(asks(seen)[0]?.text).not.toContain('Your other tool calls stay refused')
  await replyTurn($, seen, 'T2', LONG)
  expect(seen.compacts).toBe(1)
})

// 0.7.2: T3 Code support (CLAUDE_CONFIG_DIR log path, send_to_user / t3_submit_output in askForReply).
const withTools = (text: string, toolUses: SessionMessage['toolUses']): SessionMessage => ({
  role: 'assistant',
  text,
  toolUses,
})

test('mod.log follows CLAUDE_CONFIG_DIR when set (absolute and ~/)', async ($, on) => {
  const seen = world(on, {}, false, { CLAUDE_CONFIG_DIR: '/custom/claude-3p/' })
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  expect(seen.files['/custom/claude-3p/self-compact/mod.log'] ?? '').toContain('scheduled for end of turn')
  expect(seen.files['/nonexistent-home/.claude/self-compact/mod.log']).toBeUndefined()
})

test('mod.log expands ~/ in CLAUDE_CONFIG_DIR against HOME', async ($, on) => {
  const seen = world(on, {}, false, { CLAUDE_CONFIG_DIR: '~/.claude-3p' })
  await $.tool.call({ tool: TOOL, carry: 'c' } as never)
  expect(seen.files['/nonexistent-home/.claude-3p/self-compact/mod.log'] ?? '').toContain('scheduled for end of turn')
  expect(seen.files['/nonexistent-home/.claude/self-compact/mod.log']).toBeUndefined()
})

test('reply first: T3 Code send_to_user counts as a reply unless short or errored', async ($, on) => {
  const seen = world(on)
  // Long message via send_to_user satisfies askForReply without repeating it in plain text.
  seen.messages = [
    said('user', QUESTION),
    withTools('', [{ tool_use_id: 's1', tool: 'mcp__t3-code__send_to_user', input: { message: LONG } }]),
    toolResult,
    said('assistant', SHORT),
  ]
  await turnOf($, seen, 'T1', QUESTION)
  expect(seen.compacts).toBe(1)
  expect(asks(seen)).toEqual([])
  // A short send_to_user message does not satisfy MIN_REPLY.
  seen.messages = [
    said('user', QUESTION),
    withTools('', [{ tool_use_id: 's2', tool: 'mcp__t3-code__send_to_user', input: { message: SHORT } }]),
    toolResult,
    said('assistant', SHORT),
  ]
  await turnOf($, seen, 'T2', QUESTION)
  expect(seen.compacts).toBe(1)
  expect(asks(seen).length).toBe(1)
  await replyTurn($, seen, 'T2R', LONG)
  expect(seen.compacts).toBe(2)
  // An errored send_to_user call does not count as delivered.
  seen.messages = [
    said('user', QUESTION),
    withTools('', [{ tool_use_id: 's3', tool: 'mcp__t3-code__send_to_user', input: { message: LONG }, isError: true }]),
    toolResult,
    said('assistant', SHORT),
  ]
  await turnOf($, seen, 'T3', QUESTION)
  expect(seen.compacts).toBe(2)
  expect(asks(seen).length).toBe(2)
})

test('reply first: T3 Code t3_submit_output counts as a delivered result unless errored', async ($, on) => {
  const seen = world(on)
  seen.messages = [
    said('user', QUESTION),
    withTools('', [{ tool_use_id: 'o1', tool: 'mcp__t3-code__t3_submit_output', input: { json: '{"ok":true}' } }]),
    toolResult,
    said('assistant', SHORT),
  ]
  await turnOf($, seen, 'T1', QUESTION)
  expect(seen.compacts).toBe(1)
  expect(asks(seen)).toEqual([])
  // An errored t3_submit_output does not satisfy the check.
  seen.messages = [
    said('user', QUESTION),
    withTools('', [{ tool_use_id: 'o2', tool: 'mcp__t3-code__t3_submit_output', input: { json: '{}' }, isError: true }]),
    toolResult,
    said('assistant', SHORT),
  ]
  await turnOf($, seen, 'T2', QUESTION)
  expect(seen.compacts).toBe(1)
  expect(asks(seen).length).toBe(1)
})

// 0.8.0: T3 Code threads that an agent started, told apart by T3CODE_THREAD_ID.
const DELEGATE = { T3CODE_THREAD_ID: 'thread:delegated-task:command%3Amcp%3Ax' }
const REMOTE = { T3CODE_THREAD_ID: 'mcp:launch:0123abcd' } // a delegate started from another machine
const LAUNCHED = { T3CODE_THREAD_ID: 'mcp:6f1c2b34-5d6e-4f70-8a9b-0c1d2e3f4a5b' }
const t3Sizes = { remindAtTokens: 100_000, autoCompactAtTokens: 150_000 }

async function t3Turn($: Parameters<TestBody>[0], calls: () => Promise<void>) {
  await $.turn.start({ turnId: 'T1' } as never)
  await calls()
  await $.turn.complete({ turnId: 'T1', answer: 'done', reason: 'answer', isAborted: false } as never)
}

test('T3 Code delegate: a request is refused, blocks no tool and starts no compaction', async ($, on) => {
  const seen = world(on, {}, false, DELEGATE)
  await t3Turn($, async () => {
    const res = JSON.stringify(await $.tool.call({ tool: TOOL, resume: 'go on' } as never))
    expect(res).toContain('T3 Code delegate thread')
    expect(res).toContain('keep working')
    await $.tool.call({ tool: WORK } as never)
  })
  await seen.clock.advance(5000)
  expect(seen.ran).toEqual([WORK])
  expect(seen.compacts).toBe(0)
  expect(seen.commands).toEqual([])
  expect(seen.prompts).toEqual([])
})

test('T3 Code delegate: no reminder and no own compaction', { options: t3Sizes }, async ($, on) => {
  const seen = world(on, {}, false, DELEGATE)
  seen.usage = 180_000
  await t3Turn($, async () => {
    const res = JSON.stringify(await $.tool.call({ tool: WORK } as never))
    expect(res).not.toContain('reminder point')
    expect(res).not.toContain('call request_compaction')
  })
  await seen.clock.advance(5000)
  expect(seen.compacts).toBe(0)
})

test('T3 Code: an ordinary thread still gets the reminder and the own compaction', { options: t3Sizes }, async ($, on) => {
  const seen = world(on, {}, false, { T3CODE_THREAD_ID: 'import:claudeAgent:abc' })
  seen.usage = 180_000
  await t3Turn($, async () => {
    expect(JSON.stringify(await $.tool.call({ tool: WORK } as never))).toContain('self-compact')
  })
  await seen.clock.advance(5000)
  expect(seen.compacts).toBe(1)
})

test('T3 Code delegate: the automatic compaction still gets alwaysCarry', { options: { alwaysCarry: 'Re-read NOTES.md' } }, async ($, on) => {
  world(on, {}, false, DELEGATE)
  const res = await $.session.compact({ trigger: 'auto', messages: [hello] })
  if (!res.messages) throw new Error('skipped')
  expect(res.messages[1]?.text).toContain('Re-read NOTES.md')
})

test('T3 Code delegate: the reminder point says that no reminder comes', { options: t3Sizes }, async ($, on) => {
  world(on, {}, false, DELEGATE)
  const res = await $.tool.call({ tool: 'mcp__self-compact__compaction_reminder' } as never)
  expect(JSON.stringify(res)).toContain('no compaction reminder comes here')
})

test('T3 Code launched thread: a request without resume is sent back once per turn', async ($, on) => {
  world(on, {}, false, LAUNCHED)
  await $.turn.start({ turnId: 'T1' } as never)
  const first = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'x' } as never))
  const second = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'x' } as never))
  expect(first).toContain('Not scheduled')
  expect(first).toContain('resume')
  expect(second).toContain('Compaction scheduled')
})

test('T3 Code launched thread: a request with resume is accepted at once', async ($, on) => {
  world(on, {}, false, LAUNCHED)
  expect(JSON.stringify(await $.tool.call({ tool: TOOL, resume: 'go on' } as never))).toContain('Compaction scheduled')
})

test('t3ThreadRules off: a delegate is treated like any other chat', { options: { t3ThreadRules: false } }, async ($, on) => {
  world(on, {}, false, DELEGATE)
  expect(JSON.stringify(await $.tool.call({ tool: TOOL } as never))).toContain('Compaction scheduled')
})

// 0.9.0: a delegate is prepared for the automatic compaction.
const worked = async ($: Parameters<TestBody>[0]) => JSON.stringify(await $.tool.call({ tool: WORK } as never))
const SAVE = 'Update your notes file now'

test('T3 Code delegate: asked to save its notes from 150k on, again after 50k, and anew after a compaction', async ($, on) => {
  const seen = world(on, {}, false, DELEGATE)
  await $.turn.start({ turnId: 'T1' } as never)
  seen.usage = 149_000
  expect(await worked($)).not.toContain(SAVE)
  seen.usage = 151_000
  const note = await worked($)
  expect(note).toContain(SAVE)
  expect(note).toContain('keep working')
  seen.usage = 200_000
  expect(await worked($)).not.toContain(SAVE)
  seen.usage = 201_000
  expect(await worked($)).toContain(SAVE)
  await $.session.compact({ trigger: 'auto', messages: [hello] })
  seen.usage = 155_000 // the first size reported after it is past the point again
  expect(await worked($)).toContain(SAVE)
})

test('T3 Code delegate: t3DelegateNotesAt sets the point, 0 switches the note off', { options: { t3DelegateNotesAt: 0 } }, async ($, on) => {
  const seen = world(on, {}, false, DELEGATE)
  seen.usage = 300_000
  expect(await worked($)).not.toContain(SAVE)
})

test('T3 Code: an ordinary thread gets no save-your-notes note', async ($, on) => {
  const seen = world(on, {}, false, { T3CODE_THREAD_ID: 'import:claudeAgent:abc' })
  seen.usage = 300_000
  expect(await worked($)).not.toContain(SAVE)
})

test('T3 Code delegate: the brief and the latest order follow the summary verbatim, and the log says so', async ($, on) => {
  const seen = world(on, {}, false, DELEGATE)
  await $.prompt.submit({ text: 'BRIEF: fix the parser', origin: { kind: 'sdk' } } as never)
  await $.turn.start({ turnId: 'T1' } as never)
  const one = await $.session.compact({ trigger: 'auto', messages: [hello] })
  expect(one.messages?.[1]?.text).toContain('BRIEF: fix the parser')
  expect(one.messages?.[1]?.text).toContain('read your notes')
  expect(one.messages?.[1]?.text).not.toContain('The latest message')
  expect(seen.instructions[0]).toContain('path of the notes file')
  await $.turn.complete({ turnId: 'T1', answer: 'done', reason: 'answer', isAborted: false } as never)
  await $.prompt.submit({ text: 'ORDER 2: also the lexer', origin: { kind: 'sdk' } } as never)
  await $.turn.start({ turnId: 'T2' } as never)
  const two = await $.session.compact({ trigger: 'auto', messages: [hello] })
  expect(two.messages?.[1]?.text).toContain('BRIEF: fix the parser')
  expect(two.messages?.[1]?.text).toContain('ORDER 2: also the lexer')
  expect(JSON.stringify(seen.logs)).toContain('compacted (auto, T3 delegate)')
})

test('T3 Code: an ordinary thread gets no brief after a compaction', async ($, on) => {
  world(on, {}, false, { T3CODE_THREAD_ID: 'import:claudeAgent:abc' })
  await $.prompt.submit({ text: 'BRIEF: fix the parser', origin: { kind: 'sdk' } } as never)
  const res = await $.session.compact({ trigger: 'auto', messages: [hello] })
  expect(res.messages?.length).toBe(1)
})

// 0.9.1: a delegate started from another machine has an `mcp:launch:` id.
test('T3 Code remote delegate: a request is refused and starts no compaction', async ($, on) => {
  const seen = world(on, {}, false, REMOTE)
  await t3Turn($, async () => {
    const res = JSON.stringify(await $.tool.call({ tool: TOOL, carry: 'x', resume: 'go on' } as never))
    expect(res).toContain('T3 Code delegate thread')
    expect(res).toContain('closes this session')
    await $.tool.call({ tool: WORK } as never)
  })
  await seen.clock.advance(5000)
  expect(seen.ran).toEqual([WORK])
  expect(seen.compacts).toBe(0)
  expect(seen.commands).toEqual([])
  expect(seen.prompts).toEqual([])
})

test('T3 Code remote delegate: no reminder and no own compaction, but the save-your-notes note', { options: t3Sizes }, async ($, on) => {
  const seen = world(on, {}, false, REMOTE)
  seen.usage = 180_000
  await t3Turn($, async () => {
    const res = await worked($)
    expect(res).not.toContain('call request_compaction')
    expect(res).toContain(SAVE)
  })
  await seen.clock.advance(5000)
  expect(seen.compacts).toBe(0)
})

test('T3 Code remote delegate: the brief follows the summary of an automatic compaction', async ($, on) => {
  const seen = world(on, {}, false, REMOTE)
  await $.prompt.submit({ text: 'BRIEF: fix the parser', origin: { kind: 'sdk' } } as never)
  await $.turn.start({ turnId: 'T1' } as never)
  const res = await $.session.compact({ trigger: 'auto', messages: [hello] })
  expect(res.messages?.[1]?.text).toContain('BRIEF: fix the parser')
  expect(JSON.stringify(seen.logs)).toContain('compacted (auto, T3 delegate)')
})

test('T3 Code launched thread: it still gets the reminder and the own compaction', { options: t3Sizes }, async ($, on) => {
  const seen = world(on, {}, false, LAUNCHED)
  seen.usage = 180_000
  await t3Turn($, async () => {
    const res = await worked($)
    expect(res).toContain('self-compact')
    expect(res).not.toContain(SAVE)
  })
  await seen.clock.advance(5000)
  expect(seen.compacts).toBe(1)
})
