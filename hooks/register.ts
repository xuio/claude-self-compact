import type { EngineInterface as Engine, Register, SessionMessage } from 'claude-code'

// The model calls request_compaction mid-turn; the tool only records the request,
// because a compaction cannot run while a turn runs. When the main loop's turn
// completes, the compaction runs (the same path as a typed /compact: the visible
// history stays, a summary replaces the context), then an optional resume prompt
// starts the next turn.
//
// What reaches the agent after a compaction:
//   instructions  what the summarizer must keep (the text after /compact)
//   carry         text placed verbatim after the summary (never summarized)
//   resume        a prompt that starts the next turn
// The options alwaysInstructions / alwaysCarry apply to every self-compaction, and
// to a typed /compact and an auto-compaction wherever this plugin's session.compact
// hook sees them (see "Where the hook does not run" in the README).
//
// Calling request_compaction again in the same turn replaces the request;
// cancel_compaction drops it. Both are too late once the compaction runs.
//
// The compaction needs the turn to end, and models tend to keep working after
// the request (then the context fills up and the automatic compaction fires
// first). So while a request is waiting, every other tool call of the main agent
// is refused with the reason and the ways out: end the turn, replace the request,
// or cancel it. Sub-agents are not touched. An agent that still does not end its
// turn after MAX_REFUSALS refused calls has the turn ended for it, and the
// compaction runs. (blockToolsAfterRequest: false turns the refusal into a
// reminder beside each tool result; allowAfterRequest names tools that stay
// allowed.)
//
// A prompt can start a turn before the compaction does (the desktop app sends a
// message typed mid-turn right after the turn ends). The request then stays
// pending, the model is told so beside that prompt (once per turn), and the
// compaction runs when that turn ends.
//
// A message queued during the compaction (a subagent message, a task notification)
// can start the next turn before the resume prompt. So the resume text is also
// carried after the summary, and the prompt is held back for SETTLE_MS: if no turn
// starts, it is sent; if one does, it is sent when that turn ends with fewer than
// resumeSkipAfterToolCalls main-loop tool calls, and dropped otherwise (the work
// was done there). A held prompt never waits for good: it is looked at every
// STALL_MS, and when the main loop made no tool call in that time, it is decided the
// same way without that turn's end.
// resumeSkipAfterToolCalls 0 sends it at once, as before 0.6.1.
//
// Guards:
//   - only the main agent: a sub-agent's call is refused (it would compact the
//     main conversation, not its own);
//   - one request at a time;
//   - three optional limits, all off unless the options set them: a burst
//     limit (burstLimit self-compactions per burstWindowMinutes, kept in
//     $.store per session, so a reload does not reset it), a fixed interval
//     (minIntervalMinutes) and a "context still small" check
//     (minContextTokens); a refusal says why and when to retry;
//   - nothing is cut: a field longer than MAX_TEXT, or an unknown field, refuses
//     the request;
//   - a turn that ends early (the person pressed Stop, an error) drops the request,
//     and the model is told so beside the next prompt.
//
// For an agent that never asks (all three off unless the options set them):
//   - remindAtTokens: from this context size on, a one-line note beside a tool
//     result (and beside a prompt that starts a turn) asks the main agent to request
//     a compaction at the end of the step in hand: once per turn, and again within
//     a long turn each time the context has grown by REMIND_STEP;
//   - autoCompactAtTokens: from this size on, the plugin compacts by itself when a
//     main-loop turn ends normally and no request waits: the fixed instructions,
//     alwaysCarry and a standard note after the summary, no resume. At most one per
//     AUTO_GAP_MS, and not again while a compaction of its own left the context
//     above the threshold, until the context has been below it once;
//   - instructionsFile: a file whose text joins alwaysInstructions on every
//     compaction the plugin starts or sees, read fresh each time.
//
// The reply comes first. A model that is told to compact tends to save its answer to a
// file, request the compaction and end the turn with one line: the person who asked gets
// no answer. So every text that asks for a compaction says that the reply to the user is
// written first, in the chat. And as a safety net (askForReply, on by default): when a
// main-loop turn that a person's prompt started ends normally with a request made in it,
// no resume and no text block of MIN_REPLY characters or more, the compaction does not
// start. The plugin submits one prompt that asks for the reply, and the compaction runs
// when that turn ends. Asked once per request; not after a forced end, not with a resume
// (the work goes on after the compaction), not for turns that a notification, a schedule,
// another session or a plugin started. A prompt that is dropped, fails or starts no turn
// within ASK_WAIT_MS lets the compaction run without the reply.
//
// The reminder point can differ per chat. remindAtTokens is the default for every
// chat; a chat's own value replaces it there (0 = no reminder in that chat) and is
// kept in $.store under the session id, so it comes back when the chat is resumed.
// The person sets it with /compact-reminder <tokens | off | on | default>, or asks
// Claude, which has the compaction_reminder tool for it (main agent only, and
// refused like any other tool while a request waits). After a change the next tool
// result or prompt is checked against the new point. A chat's value goes when the
// chat was not used for CHAT_KEEP_MS.
// T3 Code threads (told apart by T3CODE_THREAD_ID; t3ThreadRules, on by default). T3 Code
// reports a delegate's run as finished as soon as its turn ends, and closes its Claude process
// a moment later (seen: 0.2 s), while a compaction only starts once the turn has ended: a
// delegate that compacts itself hands back unfinished work, and the compaction dies halfway,
// with its carry and resume. So a delegate (delegate_task, from this machine or another one)
// is treated like a sub-agent: its request is refused, it gets no reminder
// and no own compaction, and the host's automatic compaction, which runs inside the turn,
// keeps its context in bounds. For that compaction the delegate is prepared: from
// t3DelegateNotesAt tokens on, a note beside a tool result asks it to save its state and
// keep working (again after NOTES_STEP of growth, and anew after a compaction), and after
// the summary it finds its brief (the prompt that began its work, and the latest one)
// verbatim, with the advice to read its notes and go on. A thread another agent launched
// (t3_thread_launch) may be used by a person too: it can compact, but a request without resume
// is sent back once.
// Every decision is logged to $CLAUDE_CONFIG_DIR/self-compact/mod.log (or
// ~/.claude/self-compact/mod.log when CLAUDE_CONFIG_DIR is unset) with the session id.
// Only failures show in the transcript; routine steps go to the debug log.

const TOOL = 'request_compaction'
const FULL = 'mcp__self-compact__request_compaction'
const CANCEL = 'cancel_compaction'
const CANCEL_FULL = 'mcp__self-compact__cancel_compaction'
const POINT = 'compaction_reminder'
const POINT_FULL = 'mcp__self-compact__compaction_reminder'
const COMMAND = 'compact-reminder'
const RETRIES = 120
const RETRY_MS = 1000
const MAX_TEXT = 8000
const MAX_REFUSALS = 6
const LOG_KEEP = 400
const HISTORY_KEEP = 20
const LAST_KEY = 'lastAt'
const AUTO_KEY = 'autoAt' // when this session last compacted by itself
const AUTO_GAP_MS = 10 * 60_000
const REMIND_STEP = 20_000 // within one turn the reminder comes again after this much growth
const DAY_MS = 24 * 3600_000
const CHAT_KEY = 'remind:' // + session id: that chat's own reminder point, { tokens, at }
const CHAT_KEEP_MS = 180 * DAY_MS // a chat's own reminder point goes when the chat was not used this long
const MAX_POINT = 100_000_000 // a reminder point above this is taken for a typing error
const MIN_POINT = 10_000 // and so is one below this (0 = no reminder is said with `off`)
const IDLE = '(idle)'
const SETTLE_MS = 1500 // how long the resume prompt waits for another turn to start first
const STALL_MS = 10 * 60_000 // a held resume prompt is decided after this long without a main-loop tool call
const RESUME_NOTE =
  '\n\n(Queued when the compaction finished; the same text is in the carry block. Skip what you already did.)'
const MIN_REPLY = 200 // a turn whose longest text block is shorter has not answered (seen: 43 to 60 against 2,000 and more)
const ASK_WAIT_MS = 60_000 // a reply prompt that starts no turn within this lets the compaction run
const ASK_QUOTE = 500 // how much of the person's prompt the reply prompt quotes
const PROBE = 200 // how much of it is looked for in the chat, to find where the turn began
// T3 Code tools that deliver a reply to the person or submit a workflow turn's output
// instead of (or in addition to) plain assistant text.
const T3_SEND_TO_USER = 'mcp__t3-code__send_to_user'
const T3_SUBMIT_OUTPUT = 'mcp__t3-code__t3_submit_output'
// How the ids of T3 Code threads that an agent started begin (T3CODE_THREAD_ID). A delegate
// started from another machine runs in an `mcp:launch:<hash>` thread. T3 Code can give such an
// id to a launched thread too (a launch with a request id), and nothing here tells the two
// apart; it then counts as a delegate, which costs it only its own compactions. Other launched
// threads are `mcp:<uuid>`.
const T3_DELEGATES = ['thread:delegated-task:', 'mcp:launch:']
const T3_LAUNCHED = 'mcp:'
const NOTES_STEP = 50_000 // a delegate's save-your-notes note comes again after this much growth
// The kinds of prompt a person wrote: typed at the terminal, sent from a phone or the web,
// through an SDK host (the desktop app is one), a channel or a ping from Slack, the
// follow-up to their own action in the app (a button), or one the engine could not
// classify (its own unstamped notices are isMeta and do not count).
const PERSON = ['composer', 'bridge', 'sdk', 'channel', 'slack-ping', 'auto-continuation', 'unclassified']
const FIELDS = ['instructions', 'carry', 'resume'] as const
// Keys a tool.call input carries beside the tool's own arguments.
const RESERVED = ['tool', 'consent', 'tool_use_id', 'agentId', 'requestMeta']

type Job = {
  instructions?: string
  carry?: string
  resume?: string
  carried?: boolean // the session.compact hook placed the carried text
  turn?: string     // the turn the request was made in
  noted?: string    // the turn whose prompt last got the "still scheduled" note
  refused: number   // tool calls refused (or reminded) while this request waited
  forced?: boolean  // the plugin is ending the turn itself, so that the compaction can run
  auto?: number     // an own compaction: the context size that started it
  asked?: boolean   // the reply prompt was sent for it (once per request)
}
// A resume prompt after a compaction, until its turn starts or it is dropped.
type Resume = {
  text: string
  calls: number  // main-loop tool calls since the compaction
  turn?: string  // the main-loop turn that started before the prompt was sent
  sent?: boolean // submitted; waiting for its turn
  sentAt?: number // `calls` when it was submitted
}
type Config = {
  alwaysInstructions?: string
  alwaysCarry?: string
  instructionsFile?: string
  remindAt: number
  autoAt: number
  minIntervalMs: number
  burstLimit: number
  burstWindowMs: number
  minContextTokens: number
  blockTools: boolean
  allowAfter: string[]
  resumeSkip: number
  askReply: boolean
  t3Rules: boolean
  notesAt: number
}

let cfg: Config = {
  resumeSkip: 10,
  askReply: true,
  t3Rules: true,
  notesAt: 150_000,
  remindAt: 0,
  autoAt: 0,
  minIntervalMs: 0,
  burstLimit: 0,
  burstWindowMs: 30 * 60_000,
  minContextTokens: 0,
  blockTools: true,
  allowAfter: [],
}
let pending: Job | undefined   // requested, not started: replace and cancel act on it
let running: Job | undefined   // the compaction has started
let scheduled: Job | undefined // a turn.complete callback is working on it
let openTurn: string | undefined // the main loop's running turn (a sub-agent's turn.start is not noted)
let lost: string | undefined   // why the last request did not end in a compaction, until the model is told
let reminded: string | undefined // the turn that got the remindAtTokens note (IDLE until its turn starts)
let remindedAt = 0             // the context size that note named
// This chat's own reminder point as the store holds it (`tokens` undefined: none, the option applies).
let chat: { session: string; tokens?: number } | undefined
let chatSeq = 0                // counted up each time this chat's reminder point is set or removed
let chatWrites: Promise<unknown> = Promise.resolve() // the store writes of chat entries, one after another
let chatChanges: Promise<unknown> = Promise.resolve() // the changes of this chat's point, one after another
let autoUnmeasured = false     // an own compaction ran and its result size is not known yet
let autoHeld = false           // an own compaction left the context above the threshold
let resume: Resume | undefined // the resume prompt of the last compaction, held back or sent
let stale: Resume | undefined  // a sent resume prompt that was dropped before its turn started
// The last prompt a person wrote that started a main-loop turn, and that turn (IDLE until it starts).
let asked: { text: string; turn: string } | undefined
let ask: { text: string; job: Job } | undefined // the reply prompt that was sent, and the request it holds
let resumeAsked: string | undefined // the turn whose request without resume was sent back (T3 launched threads)
let notedAt = 0                // T3 delegate: the context size at the last save-your-notes note (0: none since a compaction)
let brief: { first: string; latest: string } | undefined // T3 delegate: the prompts that gave it work
let startedBy: string | undefined // who sent the last prompt that arrived while no turn was open (for the log)
const warned = new Set<string>() // log lines written once per session
let logTail: Promise<void> = Promise.resolve()

const sameTurnNote = () =>
  'self-compact: the compaction you requested is still scheduled for the end of this turn; ' +
  'this message reached you before the turn ended. The request stands as you wrote it' +
  (cfg.blockTools ? ', and other tool calls stay refused until it has run' : '') +
  '. Call request_compaction again only if this message changes your next step (it replaces ' +
  'the carry and resume), or cancel_compaction if you now have to keep working. Otherwise ' +
  'end your turn.'

const laterTurnNote = () =>
  'self-compact: the compaction you requested with request_compaction has not run yet, ' +
  'because this prompt started a turn first. It runs when this turn ends, with the ' +
  'instructions, carry and resume you wrote before this prompt' +
  (cfg.blockTools ? '; until then your other tool calls are refused' : '') +
  '. So answer this prompt briefly, as text in the chat, and end your turn. If it changes your next step, call ' +
  'request_compaction again first (it replaces the carry and resume, so put what this ' +
  'prompt asks into them); if it cannot wait, call cancel_compaction and handle it.'

// What a refused tool call answers while a request waits. `reply`: the turn may still
// owe the person a reply (their prompt started it and the request has no resume).
const refusal = (tool: string, count: number, reply: boolean) =>
  `Not run (${tool}): you scheduled a compaction with request_compaction, and it can only ` +
  'run once this turn has ended. ' +
  (reply
    ? 'End your turn now: if the chat does not show your reply to the user yet, write it ' +
      'first, in full, as plain text (what you wrote to a file is not shown there), then ' +
      'stop. Your carry brings you back to this work right after the compaction. '
    : 'End your turn now with one short line; your carry and resume ' +
      'bring you back to this work right after the compaction. ') +
  'If only your next step changed, ' +
  'call request_compaction again with the new carry and resume. If this call has to happen ' +
  'first, call cancel_compaction, do the work, then request the compaction again.' +
  (count >= 3 ? ` This is refusal ${count} in a row: stop calling tools and end the turn.` : '')

const FORCED =
  'Not run: you did not end your turn, so the self-compact plugin is ending it now and the ' +
  'compaction you requested runs. Your carry and resume bring you back to this work.'

const REMINDER =
  'self-compact: a compaction you requested is waiting for this turn to end. Finish now: with ' +
  'the reply this turn still owes the user, if any, as plain text, else with one short line. ' +
  'Or call cancel_compaction if you have to keep working: every further call ' +
  'grows the context the compaction was meant to shrink.'

// The plugin's own prompt after a turn that ended with a request and no reply to the
// person's prompt `text`. Its turn is what the compaction then waits for.
const askPrompt = (text: string) => {
  const said = text.trim()
  return (
    'self-compact: your last turn ended with a compaction request, but the chat shows no ' +
    'reply to the message that started it:\n\n' +
    `«${said.slice(0, ASK_QUOTE)}${said.length > ASK_QUOTE ? ' […]' : ''}»\n\n` +
    'Write that reply now, in full, as plain text in the chat: what you wrote to a file or ' +
    'into the carry is not shown to the user. ' +
    (cfg.blockTools ? 'Your other tool calls stay refused, so write it from what you already know. ' : '') +
    'If the chat does show your reply, write only: Already answered. The compaction runs ' +
    'when this turn ends, with the instructions and carry you wrote.'
  )
}

// Whether a submitted prompt is a person's own words (see PERSON), and not a slash
// command or a notice of the engine. A plugin's prompt counts only when it was
// submitted as the person's words.
const fromPerson = (e: { origin?: unknown; isMeta?: boolean; command?: unknown }) => {
  const o = e.origin as { kind?: unknown; asUser?: unknown } | undefined
  return (
    !e.isMeta &&
    e.command === undefined &&
    typeof o?.kind === 'string' &&
    (PERSON.includes(o.kind) || (o.kind === 'plugin' && o.asUser === true))
  )
}

// Who sent a prompt, for the log: its origin kind, and whether it is a notice or a command.
const sender = (e: { origin?: unknown; isMeta?: boolean; command?: unknown }) => {
  const kind = (e.origin as { kind?: unknown } | undefined)?.kind
  return (
    (typeof kind === 'string' ? kind : 'no origin') +
    (e.isMeta ? ', a notice' : '') +
    (e.command !== undefined ? ', a slash command' : '')
  )
}

// Whether `tool` stays allowed while a request waits: the two tools of this
// plugin, and the names in allowAfterRequest (a trailing * matches a prefix).
const allowed = (tool: string) =>
  tool === FULL ||
  tool === CANCEL_FULL ||
  cfg.allowAfter.some(p => (p.endsWith('*') ? tool.startsWith(p.slice(0, -1)) : tool === p))

const lostNote = (why: string) =>
  `self-compact: the compaction you requested did not run (${why}). Your context was not ` +
  'compacted and nothing was carried. Call request_compaction again if you still need it.'

const SUBAGENT_REFUSAL =
  'Refused: only the main agent can use this tool, because it compacts the MAIN conversation ' +
  'and not yours. You are a sub-agent; nothing was scheduled or changed. If your own context ' +
  'is filling up, write your state to your notes file, report to the agent that started you ' +
  'and end your turn.'

const DELEGATE_REFUSAL =
  'Refused: this is a T3 Code delegate thread. A compaction needs your turn to end, and as soon as ' +
  'it ends T3 Code reports your task as finished to the agent that started you and closes this ' +
  'session, so the compaction would never finish. Nothing was scheduled or changed. Do not end ' +
  'your turn for this: write your state to your notes file and keep working until the task is ' +
  'done. If your context fills up, Claude Code compacts it automatically inside the turn and you ' +
  'go on from there.'

const notesNote = (tokens: number) =>
  `self-compact: your context holds ${kilo(tokens)} tokens. Claude Code will compact it automatically ` +
  'at some point, inside this turn, and details that are only in the context can get lost. Update your ' +
  'notes file now (what is done, decisions and why, paths, running jobs, the exact next step), then keep ' +
  'working. If you have no notes file yet, use the one your brief names, else one outside the repository. ' +
  'Do not end your turn for this and do not request a compaction.'

const DELEGATE_KEEP =
  'This is a delegated task that goes on right after the compaction. Keep the path of the notes file, ' +
  'what is done, what is left, running jobs and the exact next step.'

const quoted = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[cut here by self-compact: ${text.length} characters in all]` : text)

// What a T3 Code delegate finds after the summary.
const delegateCarry = () =>
  join(
    'You are a T3 Code delegate and your context was just compacted. Before you go on: read your notes ' +
      'file, if you keep one, and check the state on disk (git status, running jobs) instead of redoing ' +
      'work. If the task is not finished, keep working in this turn: T3 Code reports the task as finished ' +
      'when the turn ends.',
    brief && `Your brief, verbatim:\n\n${quoted(brief.first)}`,
    brief && brief.latest !== brief.first ? `The latest message that gave you work, verbatim:\n\n${quoted(brief.latest)}` : undefined,
  )

const DELEGATE_POINT =
  'This is a T3 Code delegate thread: no compaction reminder comes here, whatever the reminder ' +
  'point, because a compaction would end the turn, and T3 Code would then report the task as ' +
  'finished and close the session.'

const RESUME_WANTED =
  'Not scheduled: another agent launched this T3 Code thread, and you gave no `resume`. After the ' +
  'compaction this thread would stand still, and that agent may take the ended turn for finished ' +
  'work. If work is left, call request_compaction again with `resume` set to the next step. If the ' +
  'work is finished and reported, call it again as it was: it is then accepted.'

// Beside a tool result or a prompt, from the reminder point on (`point`: its size,
// and whether it is this chat's own): once per turn, and `again` in the same turn
// after the context grew by REMIND_STEP.
const remindNote = (tokens: number, again: boolean, point: { tokens: number; own: boolean }) =>
  (again
    ? `self-compact: your context has grown to ${kilo(tokens)} tokens and no compaction is ` +
      `requested (${point.own ? "this chat's " : ''}reminder point ${count(point.tokens)}). Write durable state to files now, then ` +
      'call request_compaction with your carry and next step, and end the turn. If the user ' +
      'is waiting for a reply from this turn, write it in the chat before the call, in full, ' +
      'or give `resume` so that the work and the reply follow the compaction.'
    : `self-compact: your context holds ${kilo(tokens)} tokens, past ${point.own ? "this chat's" : 'the'} reminder point of ` +
      `${count(point.tokens)}. Finish the step in hand. If this turn owes the user a reply, ` +
      'write it first, in full, as text in the chat (a file is not a reply); if the work is ' +
      'not finished, give `resume` so that it goes on after the compaction. Then write ' +
      'durable state to files and call request_compaction as the last action of this turn.') +
  (!cfg.autoAt
    ? ''
    : tokens >= cfg.autoAt
      ? ` It is past ${kilo(cfg.autoAt)} tokens: when this turn ends the plugin compacts by ` +
        'itself, without a carry from you, unless you request the compaction first.'
      : ` From ${kilo(cfg.autoAt)} tokens the plugin compacts by itself at the end of a turn, ` +
        'without a carry from you.')

// Placed after the summary of an own compaction (after alwaysCarry).
const autoNote = (tokens: number) =>
  'The self-compact plugin started this compaction by itself, because the context reached ' +
  `${kilo(tokens)} tokens (autoCompactAtTokens is ${kilo(cfg.autoAt)}). You had not requested ` +
  'it, so no next step was carried. Before acting, re-read your state or notes files to find ' +
  'where the work stands.'

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

const num = (v: unknown, fallback: number) => {
  const n = Number(v ?? fallback)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

const join = (...parts: (string | undefined)[]) =>
  parts.filter(p => p !== undefined && p !== '').join('\n\n') || undefined

const span = (ms: number) => (ms < 90_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.ceil(ms / 60_000)} min`)
const kilo = (n: number) => `${Math.round(n / 1000)}k`
// A size a person set, exactly: 150k, or 1,500 where it is not a round thousand.
const count = (n: number) => (n % 1000 === 0 ? `${n / 1000}k` : String(n).replace(/\B(?=(\d{3})+$)/g, ','))

// What `/compact-reminder <text>` or the tool's `at` asks for: show the reminder point,
// remove this chat's own one, switch it back on after `off`, or set it (0 = no reminder
// in this chat). `small`: a size below MIN_POINT, `bad`: not a size at all.
type Wish = { show: true } | { clear: true } | { on: true } | { tokens: number } | { small: number } | { bad: string }

// "150k", "0.15m", "150000", "150,000" and "150.000" are 150,000 tokens; a bare number
// below 1,000 counts thousands ("150"), since no reminder point is that small. What comes
// out below MIN_POINT is not taken ("1500", "1.5k", "5"): a dropped zero or a mistyped unit.
function parsePoint(given: string | undefined): Wish {
  const text = (given ?? '').trim().toLowerCase().replace(/\s*tokens?$/, '').trim()
  if (!text || text === 'show' || text === 'status') return { show: true }
  if (['default', 'reset', 'clear', 'global', 'unset'].includes(text)) return { clear: true }
  if (text === 'on') return { on: true }
  if (['off', 'none', 'never'].includes(text)) return { tokens: 0 }
  let n: number | undefined
  const unit = /^(\d+(?:[.,]\d+)?)\s*([km])$/.exec(text)
  if (unit) n = Math.round(Number((unit[1] ?? '').replace(',', '.')) * (unit[2] === 'k' ? 1e3 : 1e6))
  else if (/^\d{1,3}(?:[.,_' ]\d{3})+$/.test(text)) n = Number(text.replace(/\D/g, ''))
  else if (/^\d+$/.test(text)) n = Number(text) < 1000 ? Number(text) * 1000 : Number(text)
  if (n === undefined || !Number.isFinite(n) || n > MAX_POINT) return { bad: (given ?? '').trim().slice(0, 40) }
  if (n > 0 && n < MIN_POINT) return { small: n }
  return { tokens: n }
}

const HOW = {
  command:
    'Use /compact-reminder 150k (or 150000) to set the context size from which Claude is ' +
    'reminded to compact, in this chat only; `off` for no reminder in this chat (`on` undoes ' +
    'it); `default` to go back to the remindAtTokens option; no argument to see the value in force.',
  tool:
    'Give `at` as a context size ("150k", "150000"), "off" (no reminder in this chat; "on" ' +
    'undoes it) or "default" (back to the remindAtTokens option), or leave it out to read the ' +
    'value in force.',
} as const

const POINT_SUBAGENT =
  'Refused: only the main agent can use this tool, because the reminder point belongs to the ' +
  'MAIN conversation and not to yours. You are a sub-agent; nothing was changed.'

const carryMessage = (text: string): SessionMessage => ({
  role: 'user',
  text:
    '<self-compact-carry>\nCarried verbatim across the compaction above by the self-compact ' +
    'plugin (not summarized; written before compacting). Where the summary above and this ' +
    'block disagree, this block is right:\n\n' + text + '\n</self-compact-carry>',
  toolUses: [],
})

// Which kind of agent-started T3 Code thread this session runs in, if any.
async function t3Kind($: Engine): Promise<'delegate' | 'launched' | undefined> {
  if (!cfg.t3Rules) return undefined
  const id = str(await $.env.get('T3CODE_THREAD_ID').catch(() => undefined))
  if (!id) return undefined
  if (T3_DELEGATES.some((start) => id.startsWith(start))) return 'delegate'
  return id.startsWith(T3_LAUNCHED) ? 'launched' : undefined
}

async function logPath($: Engine) {
  const home = str(await $.env.get('HOME').catch(() => undefined))
  const configDir = str(await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))
  if (configDir) {
    const dir = configDir.startsWith('~/') && home
      ? `${home.replace(/[\\/]+$/, '')}/${configDir.slice(2)}`
      : configDir
    return `${dir.replace(/[\\/]+$/, '')}/self-compact/mod.log`
  }
  return home ? `${home.replace(/[\\/]+$/, '')}/.claude/self-compact/mod.log` : undefined
}

async function writeLog($: Engine, line: string) {
  const path = await logPath($)
  if (!path) return
  const session = String(await $.session.id()).slice(0, 8)
  const old = (await $.fs.read(path).catch(() => '')).split('\n').filter(Boolean).slice(-LOG_KEEP)
  const stamp = new Date(await $.clock.now()).toISOString()
  await $.fs.write(path, [...old, `${stamp} ${session} ${line}`].join('\n') + '\n')
}

// One line to the debug log (or the transcript) and to the log file. The file is
// rewritten per line (the API has no append), so this session's lines are written
// one after another; lines of two sessions writing at the same moment can still
// be lost.
function log($: Engine, line: string, loud = false) {
  $.ui.log(`self-compact: ${line}`, { to: loud ? 'transcript' : 'debug' })
  logTail = logTail.then(() => writeLog($, line)).catch(() => {})
  return logTail
}

// When this session self-compacted, oldest first (0.3 stored one number per session).
async function history($: Engine): Promise<number[]> {
  const all = ((await $.store.get(LAST_KEY)) ?? {}) as Record<string, number | number[]>
  const mine = all[await $.session.id()]
  return (Array.isArray(mine) ? mine : typeof mine === 'number' ? [mine] : []).sort((a, b) => a - b)
}

async function markDone($: Engine) {
  const now = await $.clock.now()
  const session = await $.session.id()
  const all = ((await $.store.get(LAST_KEY)) ?? {}) as Record<string, number | number[]>
  const kept: Record<string, number[]> = {}
  for (const [id, at] of Object.entries(all)) {
    const recent = (Array.isArray(at) ? at : [at]).filter(t => now - t < DAY_MS)
    if (recent.length) kept[id] = recent
  }
  await $.store.set(LAST_KEY, { ...kept, [session]: [...(kept[session] ?? []), now].slice(-HISTORY_KEEP) })
}

// Why a new request is refused at `now`, or undefined.
function tooSoon(now: number, done: number[]): string | undefined {
  const last = done[done.length - 1]
  if (cfg.minIntervalMs && last !== undefined && now - last < cfg.minIntervalMs) {
    return (
      `the last self-compaction was ${span(now - last)} ago (minIntervalMinutes is ` +
      `${cfg.minIntervalMs / 60_000}); the next one is allowed in ${span(cfg.minIntervalMs - (now - last))}`
    )
  }
  const recent = done.filter(t => now - t < cfg.burstWindowMs)
  const first = recent[recent.length - cfg.burstLimit]
  if (cfg.burstLimit && first !== undefined) {
    return (
      `${recent.length} self-compactions in the last ${cfg.burstWindowMs / 60_000} min (the limit is ` +
      `${cfg.burstLimit}); the next one is allowed in ${span(first + cfg.burstWindowMs - now)}. A context ` +
      'that refills this fast usually means the same files are read again after each compaction: ' +
      'carry the few facts you need instead'
    )
  }
  return undefined
}

// The main conversation's context, where the host reports it (absent right after
// a compaction, until the next response).
async function contextNow($: Engine) {
  try {
    const c = (await $.session.usage()).context
    return typeof c.tokens === 'number' && c.tokens > 0 ? { tokens: c.tokens, window: c.window } : undefined
  } catch {
    return undefined
  }
}

// A line logged once per session (`key` tells two lines apart).
async function logOnce($: Engine, key: string, line: string, loud = false) {
  if (warned.has(key)) return
  warned.add(key)
  await log($, line, loud)
}

// Where instructionsFile lies: absolute, under HOME (~/), or under the project root.
async function filePath($: Engine, given: string) {
  if (given.startsWith('/') || /^[A-Za-z]:[\\/]/.test(given)) return given
  if (given.startsWith('~/')) {
    const home = await $.env.get('HOME').catch(() => undefined)
    if (home) return `${home}/${given.slice(2)}`
    await logOnce($, 'file-home', `instructionsFile ${given}: HOME is not set; compacting without the file`, true)
    return undefined
  }
  const root =
    (await $.session.root().catch(() => undefined)) ??
    (await $.env.get('CLAUDE_PROJECT_DIR').catch(() => undefined))
  if (root) return `${root.replace(/[\\/]+$/, '')}/${given}`
  await logOnce($, 'file-root', `instructionsFile ${given} is relative and the project folder is unknown; compacting without the file`, true)
  return undefined
}

// instructionsFile, read fresh: its path and text, or why it is left out.
async function fileInstructions($: Engine): Promise<{ path: string; text?: string } | undefined> {
  const given = cfg.instructionsFile
  if (!given) return undefined
  const path = await filePath($, given)
  if (!path) return { path: given }
  let text: string | undefined
  try {
    text = str(await $.fs.read(path))
  } catch (err) {
    await logOnce($, `file-read ${path}`, `instructionsFile ${path} is missing or unreadable (${String(err).slice(0, 200)}); compacting without it`, true)
    return { path }
  }
  if (!text) {
    await logOnce($, `file-empty ${path}`, `instructionsFile ${path} is empty; compacting without it`)
    return { path }
  }
  if (text.length > MAX_TEXT) {
    await logOnce($, `file-long ${path}`, `instructionsFile ${path} is ${text.length} characters; only the first ${MAX_TEXT} are used`, true)
  }
  return { path, text: text.slice(0, MAX_TEXT) }
}

// The instructions every compaction gets: alwaysInstructions, then the file.
const fixedInstructions = async ($: Engine) => join(cfg.alwaysInstructions, (await fileInstructions($))?.text)

// When this session last compacted by itself.
async function lastAuto($: Engine) {
  const all = ((await $.store.get(AUTO_KEY)) ?? {}) as Record<string, number>
  return all[await $.session.id()]
}

async function markAuto($: Engine) {
  const now = await $.clock.now()
  const all = ((await $.store.get(AUTO_KEY)) ?? {}) as Record<string, number>
  const kept = Object.fromEntries(Object.entries(all).filter(([, at]) => now - at < DAY_MS))
  await $.store.set(AUTO_KEY, { ...kept, [await $.session.id()]: now })
}

// The save-your-notes note of a T3 Code delegate, or undefined: from t3DelegateNotesAt on,
// and again each time the context has grown by NOTES_STEP. A context below the point was
// compacted (or is young): the next time past it, the note comes again.
async function notesReminder($: Engine): Promise<string | undefined> {
  const context = cfg.notesAt ? await contextNow($) : undefined
  if (!context) return undefined
  if (context.tokens < cfg.notesAt) {
    notedAt = 0
    return undefined
  }
  if (notedAt && context.tokens < notedAt + NOTES_STEP) return undefined
  notedAt = context.tokens
  await log($, `T3 delegate asked to save its notes: context ${context.tokens} tokens, t3DelegateNotesAt ${cfg.notesAt}`)
  return notesNote(context.tokens)
}

// The remindAtTokens note for `turn`, or undefined: once per turn, and again in
// the same turn each time the context has grown by REMIND_STEP since the last note.
async function reminder($: Engine, turn: string): Promise<string | undefined> {
  if ((await t3Kind($)) === 'delegate') return notesReminder($)
  const seq = chatSeq
  const point = await remindPoint($)
  const context = point.tokens ? await contextNow($) : undefined
  // The chat's point was set or removed while this check waited: check against the new one.
  if (seq !== chatSeq) return reminder($, turn)
  if (!context || context.tokens < point.tokens) return undefined
  const again = reminded === turn
  if (again && context.tokens < remindedAt + REMIND_STEP) return undefined
  reminded = turn
  remindedAt = context.tokens
  await log($, `reminded${again ? ' again' : ''}: context ${context.tokens} tokens, ${point.own ? "this chat's reminder point" : 'remindAtTokens'} ${point.tokens} (turn ${turn})`)
  // Or while that line was written: the note would name a point that is no longer in force.
  if (seq !== chatSeq) {
    await log($, `that note is not given: this chat's reminder point changed meanwhile (turn ${turn})`)
    return reminder($, turn)
  }
  return remindNote(context.tokens, again, point)
}

// A stored chat entry, or undefined when the store holds none (or something else).
const chatEntry = (kept: unknown) => {
  const e = kept as { tokens?: unknown; at?: unknown } | null | undefined
  return e && typeof e.tokens === 'number' && Number.isFinite(e.tokens) && e.tokens >= 0
    ? { tokens: e.tokens, at: typeof e.at === 'number' ? e.at : 0 }
    : undefined
}

// This chat's own reminder point: a number of tokens (0 = no reminder here), or
// undefined when the chat has none and the remindAtTokens option applies. Read from
// the store once per session and module load.
async function chatPoint($: Engine): Promise<number | undefined> {
  const session = await $.session.id()
  if (chat?.session === session) return chat.tokens
  let kept: unknown
  let now: number
  try {
    kept = await $.store.get(CHAT_KEY + session)
    now = await $.clock.now()
  } catch {
    return undefined // not noted: the next check reads the store again
  }
  // Set by the command or the tool while the store was read: that value stands. Nothing
  // is awaited from here to the queued write below, so an older value never lands after a new one.
  if (chat?.session === session) return chat.tokens
  const entry = chatEntry(kept)
  chat = { session, tokens: entry?.tokens }
  // A chat in use keeps its entry (see pruneChats).
  if (entry && now - entry.at > DAY_MS) {
    await chatWrite(() => $.store.set(CHAT_KEY + session, { tokens: entry.tokens, at: now })).catch(() => {})
  }
  // A change may have come while that write waited.
  return chat?.session === session ? chat.tokens : entry?.tokens
}

// Writes of chat entries go to the store one after another, in the order they were
// asked for: a `default` that comes while a set is still being written is written last.
function chatWrite<T>(write: () => Promise<T>): Promise<T> {
  const done = chatWrites.then(write)
  chatWrites = done.catch(() => {})
  return done
}

// The reminder point in force: this chat's own, else the remindAtTokens option. 0 = none.
async function remindPoint($: Engine) {
  const own = await chatPoint($).catch(() => undefined)
  return { tokens: own ?? cfg.remindAt, own: own !== undefined }
}

// The entries of chats not used for CHAT_KEEP_MS go, whenever a chat sets its value.
async function pruneChats($: Engine, session: string) {
  const now = await $.clock.now()
  for (const key of await $.store.keys()) {
    if (!key.startsWith(CHAT_KEY) || key === CHAT_KEY + session) continue
    const entry = chatEntry(await $.store.get(key))
    if (!entry || now - entry.at > CHAT_KEEP_MS) await $.store.delete(key)
  }
}

// Sets this chat's own reminder point, removes it (undefined), or removes it only where
// it says "no reminder" ('on'; `changed` is false where it does not). The next tool
// result or prompt is checked against the new point. `unsaved`: why it could not be
// stored, if so; it holds for this session's module all the same. Changes are taken one
// after another, in the order they were asked for: `on` has to read the point before it
// decides, and a size or an `off` asked for after it must come after it. `chat` is set
// before the store is written (see chatPoint), and nothing is awaited between setting it
// and queueing the write, so the store ends with the value that was asked for last.
async function setChatPoint($: Engine, to: number | undefined | 'on'): Promise<{ changed: boolean; unsaved?: string }> {
  const taken = chatChanges.then(async () => {
    const session = await $.session.id()
    if (to === 'on' && (await chatPoint($).catch(() => undefined)) !== 0) return undefined
    const tokens = to === 'on' ? undefined : to
    chat = { session, tokens }
    chatSeq++
    reminded = undefined
    remindedAt = 0
    const written = chatWrite(async () => {
      if (tokens === undefined) await $.store.delete(CHAT_KEY + session)
      else await $.store.set(CHAT_KEY + session, { tokens, at: await $.clock.now() })
    })
    return { session, written }
  })
  chatChanges = taken.catch(() => {})
  const change = await taken
  if (!change) return { changed: false }
  try {
    await change.written
  } catch (err) {
    return { changed: true, unsaved: String(err).slice(0, 200) }
  }
  await pruneChats($, change.session).catch(() => {})
  return { changed: true }
}

// What /compact-reminder and the compaction_reminder tool answer, after doing what
// `given` asks: the reminder point in force, where it comes from, how full the context is.
async function pointAnswer($: Engine, given: string | undefined, by: 'command' | 'tool'): Promise<string> {
  const asked = parsePoint(given)
  if ('bad' in asked) {
    await log($, `reminder point not changed (${by}): "${asked.bad}" is not a size`)
    return `Not changed: "${asked.bad}" is not a context size. ${HOW[by]}`
  }
  if ('small' in asked) {
    await log($, `reminder point not changed (${by}): ${asked.small} tokens is below ${MIN_POINT}`)
    return `Not changed: ${count(asked.small)} tokens is too small for a reminder point (the smallest is ${count(MIN_POINT)} tokens). ${HOW[by]}`
  }
  // `on` undoes `off`: it removes a point of this chat that says "no reminder", so the
  // option applies again. With any other point in force it changes nothing and shows it.
  // Nothing is awaited before setChatPoint, so changes are taken in the order they came.
  const set = 'show' in asked
    ? undefined
    : await setChatPoint($, 'on' in asked ? 'on' : 'clear' in asked ? undefined : asked.tokens)
  const wish: { show: true } | { clear: true } | { tokens: number } =
    !set?.changed ? { show: true } : 'tokens' in asked ? asked : { clear: true }
  const unsaved = set?.unsaved
  const option = cfg.remindAt ? `${count(cfg.remindAt)} tokens` : 'off'
  let head: string
  if ('show' in wish) {
    const point = await remindPoint($)
    head = point.own
      ? point.tokens
        ? `Compaction reminder in this chat: from ${count(point.tokens)} tokens on (set for this chat only; the remindAtTokens option is ${option}).`
        : `No compaction reminder in this chat: it is switched off for this chat only (the remindAtTokens option is ${option}).`
      : point.tokens
        ? `Compaction reminder in this chat: from ${count(point.tokens)} tokens on (the remindAtTokens option; this chat has no value of its own).`
        : 'No compaction reminder in this chat: the remindAtTokens option is off and this chat has no value of its own.'
  } else if ('clear' in wish) {
    head = `This chat's own reminder point is removed; the remindAtTokens option applies again (${cfg.remindAt ? `a reminder from ${option} on` : 'off, so no reminder'}).`
    await log($, `reminder point of this chat removed (${by}); remindAtTokens ${cfg.remindAt} applies`)
  } else {
    head = wish.tokens
      ? `Compaction reminder for this chat set to ${count(wish.tokens)} tokens (this chat only; the remindAtTokens option stays ${option} for other chats).`
      : `Compaction reminder switched off for this chat only (the remindAtTokens option stays ${option} for other chats).`
    await log($, `reminder point of this chat set to ${wish.tokens} tokens (${by}); remindAtTokens is ${cfg.remindAt}`)
  }
  const point = await remindPoint($)
  const context = await contextNow($)
  const changed = !('show' in wish)
  const tail = [
    (await t3Kind($)) === 'delegate' && DELEGATE_POINT,
    unsaved !== undefined &&
      `It could not be written to the plugin's store (${unsaved}), so it holds only until this session restarts or the plugin reloads.`,
    context
      ? `The context now holds ${kilo(context.tokens)} of ${kilo(context.window)} tokens.`
      : point.tokens > 0 && 'The host reports no context size at the moment; the reminder needs it.',
    context && point.tokens > 0 && point.tokens >= context.window &&
      `That point is at or above the context window the host reports (${kilo(context.window)}), so the reminder may never come.`,
    // Said to the person only: Claude's own change gets the reminder beside this very result.
    by === 'command' && changed && context && point.tokens > 0 && context.tokens >= point.tokens && !pending && !running &&
      'The context is already past it: the reminder comes beside the next tool result or prompt.',
    by === 'command' && !changed && 'Change it with /compact-reminder <tokens | off | on | default>.',
  ].filter(Boolean)
  // The command's answer is on screen; a change Claude made is shown to the person too.
  if (changed && by === 'tool') {
    $.ui.toast(`Compaction reminder in this chat: ${'clear' in wish ? 'back to the default' : wish.tokens ? count(wish.tokens) : 'off'}`)
  }
  return [head, ...tail].join(' ')
}

// The answer to a compaction_reminder call of the main agent.
const POINT_FAILED = 'self-compact failed internally; read the reminder point again before relying on it.'
async function pointCall($: Engine, input: { at?: unknown }) {
  try {
    const at = typeof input.at === 'number' ? String(input.at) : str(input.at)
    return { result: await pointAnswer($, at, 'tool') }
  } catch {
    return { result: POINT_FAILED }
  }
}

// What the job carries after the summary: its carry, then its resume text.
const jobCarry = (job: Job) =>
  join(
    job.carry,
    job.resume &&
      (cfg.resumeSkip
        ? 'Next step (your resume prompt; act on it in the next turn, together with whatever ' +
          'message starts that turn. The prompt comes separately only if that turn does no ' +
          'real work):\n'
        : 'Next step (your resume prompt; it is also queued as a prompt, but a message ' +
          'queued during the compaction can start the next turn first, so act on it ' +
          'together with that message and skip it when the prompt arrives later):\n') + job.resume,
  )

// Submits the resume prompt. Not awaited: it resolves only when its turn starts.
function sendResume($: Engine, text: string, r?: Resume) {
  if (r) {
    r.sent = true
    r.sentAt = r.calls
  }
  // The prompt.submit guard knows a prompt by its text only. A dropped prompt with the
  // same text must not take this one with it: rather one prompt too many than none.
  if (stale?.text === text) stale = undefined
  void $.prompt
    .submit({ text: text + RESUME_NOTE })
    .then(res => {
      if (r && resume === r) resume = undefined
      if (r && stale === r) stale = undefined
      return log($, res.drop !== undefined ? `resume prompt did not start: ${res.drop}` : 'resume prompt started its turn')
    })
    .catch(err => log($, `resume prompt failed: ${String(err).slice(0, 300)}`, true))
}

// After SETTLE_MS: send the held prompt, unless a main-loop turn started first
// (then that turn's end decides).
// Nothing is awaited between the check and the send (here and in decideResume): a
// request that drops the prompt, or a second decision, cannot come in between.
async function settleResume($: Engine, r: Resume) {
  if (resume !== r || r.sent) return
  r.turn ??= openTurn
  if (r.turn !== undefined) {
    watchResume($, r)
    await log($, `resume prompt held: turn ${r.turn} started first; deciding when it ends`)
    return
  }
  sendResume($, r.text, r)
  await log($, 'resume prompt queued')
}

// A turn's end may never be reported, and then nothing else would decide a held prompt.
// So it is looked at again every STALL_MS: when the main loop made no tool call in that
// time, it is decided as at a turn's end (so STALL_MS to twice that after the last call).
// If the turn is still running after all (one long tool call), a prompt sent now waits
// behind it; at worst that costs one turn.
function watchResume($: Engine, r: Resume) {
  const calls = r.calls
  $.clock.after(STALL_MS, () => {
    if (resume !== r || r.sent) return
    if (r.calls !== calls) return watchResume($, r)
    void decideResume($, r, `made no tool call for ${STALL_MS / 60_000} min, its end was not reported,`).catch(() => {})
  })
}

// At the end of the main-loop turn the prompt is held for, or from watchResume. Both can
// come for the same prompt, and a request can drop it meanwhile: decided once, and only
// while it is still the held one.
async function decideResume($: Engine, r: Resume, how = 'ended') {
  if (resume !== r || r.sent) return
  if (r.calls >= cfg.resumeSkip) {
    resume = undefined
    await log($, `resume prompt dropped: ${r.calls} tool calls since the compaction`)
    return
  }
  sendResume($, r.text, r)
  await log($, `resume prompt queued: turn ${r.turn} ${how} after ${r.calls} tool calls`)
}

// A new request, a cancel or the session's end drops the resume prompt still held.
async function dropResume($: Engine, why: string) {
  const r = resume
  if (!r) return false
  resume = undefined
  if (r.sent) stale = r
  await log($, `resume prompt dropped: ${why}`)
  return true
}

// After a self-compaction: record it, carry the text if the session.compact hook
// did not (it does not run in every host), and queue or hold back the resume prompt.
async function finish($: Engine, job: Job, how: string) {
  await markDone($)
  await log($, `${how}: done`)
  const carry = job.carried ? undefined : join(cfg.alwaysCarry, jobCarry(job))
  if (carry) {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: carryMessage(carry).text }] } })
    await log($, `carry appended after the compaction (fallback, ${carry.length} chars)`)
  }
  $.ui.toast('Self-compacted')
  if (!job.resume) return
  if (!cfg.resumeSkip) {
    await log($, 'resume prompt queued')
    sendResume($, job.resume)
    return
  }
  const r: Resume = { text: job.resume, calls: 0, turn: openTurn }
  resume = r
  await log($, `resume prompt held for ${SETTLE_MS} ms`)
  $.clock.after(SETTLE_MS, () => settleResume($, r).catch(() => {}))
}

// Whether `job` must not run now: cancelled or replaced, or another turn started
// first (then it stays pending and that turn's turn.complete runs it).
// An own compaction is dropped instead: that turn's end decides again.
async function superseded($: Engine, job: Job) {
  if (job.auto !== undefined) {
    if (openTurn === undefined && pending === undefined) return false
    await log($, `own compaction dropped: ${openTurn !== undefined ? `turn ${openTurn} started first` : 'a request came first'}`)
    return true
  }
  if (pending !== job) return true
  if (openTurn === undefined) return false
  await log($, `deferred: turn ${openTurn} started first; compacting when it ends`)
  return true
}

// Compacts for `job` unless superseded.
async function compact($: Engine, job: Job, turnId: string) {
  const own = job.auto !== undefined ? 'own compaction ' : ''
  await log($, `turn ${turnId} complete; compacting${own ? ' by itself' : ''}`)
  // Read once per compaction: the file's text as it stands now.
  const fixed = await fixedInstructions($)
  let lastErr = ''
  let headless = false
  for (let i = 0; i < RETRIES && !headless; i++) {
    if (await superseded($, job)) return
    running = job
    try {
      // This plugin's own session.compact hook does not see a compaction the
      // plugin starts, so the configured instructions go in here.
      const instructions = join(job.instructions, fixed)
      const res = await $.session.compact(instructions ? { instructions } : {})
      if (pending === job) pending = undefined
      if (res.skip !== undefined) {
        if (!own) lost = `a hook skipped it: ${res.skip}`
        else await markAuto($) // an attempt counts: no new one at every turn's end
        await log($, `${own}skipped by a hook: ${res.skip}`)
        $.ui.toast(`Self-compaction skipped: ${res.skip}`)
        return
      }
      await finish($, job, `${own}session.compact after ${i} retries`)
      if (own) await afterAuto($, res.tokensAfter)
      return
    } catch (err) {
      running = undefined
      const msg = String(err).slice(0, 300)
      // SDK-hosted sessions (Claude Desktop) cannot compact between turns yet:
      // there a /compact command is the way, so stop retrying at once.
      if (msg.includes('headless')) headless = true
      else if (msg !== lastErr) await log($, `session.compact try ${i} rejected: ${msg}`)
      lastErr = msg
      if (!headless) await $.clock.sleep(RETRY_MS)
    }
  }
  if (await superseded($, job)) return
  // Headless (or still busy after the retries): run /compact as if the person
  // typed it ($.prompt.submit refuses text starting with "/"); the engine
  // queues it until the session is idle. The session.compact hook may not see
  // this compaction, so alwaysInstructions goes into the command's text here
  // (the hook skips text that is already there).
  running = job
  if (pending === job) pending = undefined
  try {
    await $.command.run({ command: 'compact', args: join(job.instructions, fixed) ?? '' })
    await finish($, job, `${own}/compact via command.run (${headless ? 'headless host' : 'retries exhausted'})`)
    if (own) await afterAuto($, undefined)
  } catch (err) {
    if (!own) lost = 'the /compact command failed'
    else await markAuto($)
    await log($, `${own}/compact via command.run rejected: ${String(err).slice(0, 300)}`, true)
    const lp = await logPath($).catch(() => undefined)
    $.ui.toast(`Self-compaction failed; see ${lp ?? '~/.claude/self-compact/mod.log'}`)
  }
}

// Runs the compaction for `job` outside the turn.complete hook: the session must
// be idle for it to be accepted (Stop hooks of other plugins may keep it busy
// after turn.complete).
function start($: Engine, job: Job, turnId: string) {
  scheduled = job
  $.clock.after(0, async () => {
    try {
      await compact($, job, turnId)
    } finally {
      if (scheduled === job) scheduled = undefined
      if (running === job) running = undefined
    }
  })
}

// The longest text block the main agent wrote to the chat in the turn that `prompt`
// started: the turn's final text (`answer`), and, when that is short, the assistant
// messages after the prompt (a reply written before the request is not the final text).
// Where the prompt is not found, the turn is taken to begin at the last user message
// that is not a tool result; where the chat cannot be read, the final text decides.
async function longestReply($: Engine, prompt: string, answer: string) {
  let longest = answer.trim().length
  if (longest >= MIN_REPLY) return longest
  let messages: readonly SessionMessage[]
  try {
    messages = await $.session.messages()
  } catch {
    return longest
  }
  const typed = (m: SessionMessage) => m.role === 'user' && !m.toolResults?.length && m.text.trim() !== ''
  const probe = prompt.trim().slice(0, PROBE)
  let from = -1
  for (let i = messages.length - 1; i >= 0 && from < 0; i--) {
    const m = messages[i]
    if (m && probe && typed(m) && m.text.includes(probe)) from = i
  }
  for (let i = messages.length - 1; i >= 0 && from < 0; i--) {
    const m = messages[i]
    if (m && typed(m)) from = i
  }
  for (const m of messages.slice(from + 1)) {
    if (m.role !== 'assistant') continue
    longest = Math.max(longest, m.text.trim().length)
    for (const u of m.toolUses ?? []) {
      if (u.isError) continue
      if (u.tool === T3_SEND_TO_USER && typeof u.input?.message === 'string') {
        longest = Math.max(longest, u.input.message.trim().length)
      } else if (u.tool === T3_SUBMIT_OUTPUT) {
        longest = Math.max(longest, MIN_REPLY)
      }
    }
  }
  return longest
}

// The person's prompt that the main-loop turn `e` still owes a reply, or undefined:
// their prompt started the turn, `job` was requested in it without a resume, the turn
// ended by itself, and no text block of MIN_REPLY characters was written. Once per request.
async function replyOwed($: Engine, job: Job, e: { turnId: string; answer?: string }) {
  const from = asked
  if (!cfg.askReply || job.resume || job.asked || job.forced || job.auto !== undefined) return undefined
  if (job.turn !== e.turnId) return undefined
  // The log says why a turn was not asked: which prompt started it, or how much it wrote.
  if (from?.turn !== e.turnId) {
    await log($, `no reply check for turn ${e.turnId}: no person's message started it (the last prompt to start a turn: ${startedBy ?? 'none seen'})`)
    return undefined
  }
  const longest = await longestReply($, from.text, e.answer ?? '')
  if (longest >= MIN_REPLY) {
    await log($, `turn ${e.turnId} wrote ${longest} characters of text for the person who started it`)
    return undefined
  }
  await log($, `turn ${e.turnId} ends with a request, no resume and at most ${longest} characters of text for the person who started it`)
  return from.text
}

// Asks for the reply the ended turn owes (`text`: the person's prompt) and leaves `job`
// pending: the compaction runs at the end of the turn this prompt starts. Not awaited:
// the prompt resolves only when its turn starts. A prompt that is dropped, fails or
// starts no turn within ASK_WAIT_MS must not keep the request waiting for good.
function askReply($: Engine, job: Job, text: string, turnId: string) {
  job.asked = true
  const mine = { text: askPrompt(text), job }
  ask = mine
  const unasked = (why: string) => {
    if (pending !== job || running || scheduled === job || openTurn !== undefined) return
    void log($, `compacting without the reply: ${why}`)
    start($, job, turnId)
  }
  void log($, `reply asked for before compacting (the request of turn ${turnId} stays pending)`)
  void $.prompt
    .submit({ text: mine.text })
    .then(res => {
      if (ask === mine) ask = undefined
      if (res.drop === undefined) return log($, 'reply prompt started its turn')
      return log($, `reply prompt did not start: ${res.drop}`).then(() => unasked('its prompt was dropped'))
    })
    .catch(err => {
      if (ask === mine) ask = undefined
      return log($, `reply prompt failed: ${String(err).slice(0, 300)}`, true).then(() => unasked('its prompt failed'))
    })
  $.clock.after(ASK_WAIT_MS, () => unasked(`no turn started within ${ASK_WAIT_MS / 1000} s`))
}

// After an own compaction: when its result is still at or above the threshold,
// hold until the context has been below it once (no loop). Where the size after
// it is not reported, the next measurement at a turn's end decides.
async function afterAuto($: Engine, tokensAfter: number | undefined) {
  await markAuto($)
  autoUnmeasured = tokensAfter === undefined
  if (tokensAfter !== undefined && tokensAfter >= cfg.autoAt) await holdAuto($, tokensAfter)
}

async function holdAuto($: Engine, tokens: number) {
  autoHeld = true
  await log($, `own compaction left the context at ${tokens} tokens, at or above autoCompactAtTokens ${cfg.autoAt}; no further own compaction until it has been below`, true)
}

// At the end of a main-loop turn with no request waiting: compact by itself when
// the context is at or above autoCompactAtTokens. Not after a stopped or failed
// turn, at most one per AUTO_GAP_MS, and not while held.
async function autoCompact($: Engine, e: { turnId: string; reason: string; isAborted: boolean }) {
  if (!cfg.autoAt || scheduled) return
  if ((await t3Kind($)) === 'delegate') return
  const context = await contextNow($)
  const unmeasured = autoUnmeasured
  autoUnmeasured = false
  if (!context) {
    await logOnce($, 'auto-size', 'autoCompactAtTokens is set, but the host did not report the context size at the end of a turn; no own compaction then')
    return
  }
  if (context.tokens < cfg.autoAt) {
    if (autoHeld) await log($, `context ${context.tokens} tokens is below autoCompactAtTokens again; own compaction possible again`)
    autoHeld = false
    return
  }
  if (autoHeld) return
  if (unmeasured) return holdAuto($, context.tokens)
  if (e.isAborted || e.reason !== 'answer') {
    await log($, `own compaction not started: context ${context.tokens} tokens, but turn ${e.turnId} ended with ${e.reason}`)
    return
  }
  const now = await $.clock.now()
  const last = await lastAuto($)
  if (last !== undefined && now - last < AUTO_GAP_MS) {
    await log($, `own compaction not started: context ${context.tokens} tokens, but the last one was ${span(now - last)} ago (at most one per ${AUTO_GAP_MS / 60_000} min)`)
    return
  }
  await log($, `context ${context.tokens} tokens, at or above autoCompactAtTokens ${cfg.autoAt}, and no request: compacting by itself`)
  start($, { auto: context.tokens, carry: autoNote(context.tokens), refused: 0 }, e.turnId)
}

export const register: Register = (on, options) => {
  cfg = {
    alwaysInstructions: str(options.alwaysInstructions)?.slice(0, MAX_TEXT),
    alwaysCarry: str(options.alwaysCarry)?.slice(0, MAX_TEXT),
    instructionsFile: str(options.instructionsFile),
    remindAt: num(options.remindAtTokens, 0),
    autoAt: num(options.autoCompactAtTokens, 0),
    minIntervalMs: num(options.minIntervalMinutes, 0) * 60_000,
    burstLimit: Math.floor(num(options.burstLimit, 0)),
    burstWindowMs: num(options.burstWindowMinutes, 30) * 60_000,
    minContextTokens: num(options.minContextTokens, 0),
    blockTools: options.blockToolsAfterRequest !== false && options.blockToolsAfterRequest !== 'false',
    allowAfter: (str(options.allowAfterRequest) ?? '').split(/[\s,]+/).filter(Boolean),
    resumeSkip: Math.floor(num(options.resumeSkipAfterToolCalls, 10)),
    askReply: options.askForReply !== false && options.askForReply !== 'false',
    t3Rules: options.t3ThreadRules !== false && options.t3ThreadRules !== 'false',
    notesAt: num(options.t3DelegateNotesAt, 150_000),
  }
  const limits = [
    cfg.burstLimit && `after ${cfg.burstLimit} self-compactions within ${cfg.burstWindowMs / 60_000} min`,
    cfg.minIntervalMs && `within ${cfg.minIntervalMs / 60_000} min of the last one`,
    cfg.minContextTokens && `while the context is below ${kilo(cfg.minContextTokens)} tokens`,
  ].filter(Boolean).join(', ')

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    for (const name of ['alwaysInstructions', 'alwaysCarry'] as const) {
      const given = str(options[name])?.length ?? 0
      if (given > MAX_TEXT) await log($, `option ${name} is ${given} characters; only the first ${MAX_TEXT} are used`, true)
    }
    const kind = await t3Kind($)
    await $.tool.register({
      name: TOOL,
      description: kind === 'delegate'
        ? 'Not available in this thread: it is a T3 Code delegate, and a compaction would end the ' +
          'turn: T3 Code then reports the task as finished and closes the session before the ' +
          'compaction is done. Every call is refused. Keep your state in ' +
          'a notes file and work on; Claude Code compacts the context automatically inside the turn.'
        : 'Compact your own context (the same as the user typing /compact; the visible chat ' +
        'history is kept). The compaction runs right after your current turn ends, so call ' +
        'this as the last action of a turn. A reply this turn owes the user comes before the ' +
        'call: write it in full as text in the chat (what you wrote to a file is not shown ' +
        'there), or, when the work is not finished, give `resume` and reply after the ' +
        'compaction. After the call, end the turn with one short line; if that reply is ' +
        'still missing then, write it as plain text instead. ' +
        'Before calling, make sure durable state lives in files. `instructions`: what the ' +
        'summary must keep. `carry`: text you need verbatim afterwards (ids, paths, the exact ' +
        'next step); it is placed after the summary unchanged. `resume`: optional prompt that ' +
        'starts your next turn after the compaction (omit to wait for the user)' +
        (cfg.resumeSkip
          ? '; if another message starts that turn first, act on the next step there: the ' +
            `prompt then follows only if that turn made fewer than ${cfg.resumeSkip} tool calls. `
          : '. ') +
        'Each field ' +
        `holds at most ${MAX_TEXT} characters (longer is refused, never cut: keep long state ` +
        'in a file and carry its path). Calling it again in the same turn replaces the ' +
        'request (fields left out are dropped); cancel_compaction cancels it (both work ' +
        'until the compaction starts). ' +
        (cfg.blockTools
          ? 'Make it the only tool call of its message: after it, every other tool call of ' +
            'yours is refused until the compaction has run. '
          : '') +
        'Only the main agent can call it; a sub-agent is refused.' +
        (kind === 'launched'
          ? ' Another agent launched this T3 Code thread: give `resume` unless your work is finished and reported.'
          : '') +
        (cfg.instructionsFile
          ? ` An instructions file is configured (${cfg.instructionsFile}); its text goes into the ` +
            'summary instructions of every compaction, so leave `instructions` out unless this ' +
            'compaction needs more.'
          : '') +
        (limits ? ` Also refused ${limits}; the answer says why and when to retry.` : ''),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          instructions: { type: 'string', description: 'What the summary must keep or stress.' },
          carry: { type: 'string', description: 'Text placed verbatim after the summary.' },
          resume: { type: 'string', description: 'Prompt to start the next turn after compaction.' },
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: CANCEL,
      description: 'Cancel the compaction requested with request_compaction (until it starts). Main agent only.',
      inputSchema: { type: 'object', properties: {} },
    })
    // The reminder point per chat: a tool for Claude and a command for the person. A host
    // that refuses one of them still gets the other, and the tools above.
    try {
      await $.tool.register({
        name: POINT,
        description:
          "Show or set the context size from which this chat's compaction reminder comes (the " +
          'note that asks you to call request_compaction). The value holds for this chat only ' +
          'and comes back when the chat is resumed; the remindAtTokens option stays the default ' +
          'for every other chat. Change it only when the user asks for it in this chat. `at`: a ' +
          'size of 10k tokens or more like "150k" or "150000", "off" (no reminder in this chat; ' +
          '"on" undoes it) or "default" (back to the option); leave it out to read the value in ' +
          'force. Only the main agent can call it.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            at: { type: 'string', description: 'A context size ("150k", "150000"), "off", "on" (undoes "off") or "default". Left out: show the value in force.' },
          },
        },
      })
    } catch (err) {
      await log($, `the compaction_reminder tool is not available here: ${String(err).slice(0, 200)}`, true)
    }
    try {
      await $.command.register({
        name: COMMAND,
        description: "Show or set this chat's compaction reminder point (self-compact)",
        argumentHint: '[tokens | off | on | default]',
        immediate: true,
      })
    } catch (err) {
      await log($, `/compact-reminder is not available here: ${String(err).slice(0, 200)}`, true)
    }
    return started
  })

  // The spec's isDeferred is not always honoured in SDK hosts: pin the tool in front.
  on('tool.describe', { tool: FULL }, async ($, e, next) => ({ ...(await next(e)), isDeferred: false }))
    .catch(($, e, next) => next(e))

  on('tool.call', { tool: FULL }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    // A sub-agent's request would compact the main conversation under the main agent.
    if (typeof input.agentId === 'string') {
      await log($, `refused: request from sub-agent ${input.agentId.slice(0, 12)}`)
      return { result: SUBAGENT_REFUSAL }
    }
    const kind = await t3Kind($)
    if (kind === 'delegate') {
      await log($, 'refused: request in a T3 Code delegate thread')
      return { result: DELEGATE_REFUSAL }
    }
    if (running) return { result: 'Not changed: the compaction is already running.' }
    const replaced = pending !== undefined
    const stays = replaced ? ' The request you made before stays scheduled as it was.' : ''
    // A misspelled field (seen live: resume_prompt) would be dropped without a word.
    // Text only: a key a later engine adds beside the arguments must not refuse every request.
    const unknown = Object.keys(input).filter(
      k => typeof input[k] === 'string' && !(FIELDS as readonly string[]).includes(k) && !RESERVED.includes(k),
    )
    if (unknown.length) {
      await log($, `refused: unknown field ${unknown.join(', ')}`)
      return {
        result:
          `Not scheduled: unknown field ${unknown.join(', ')}. The fields are ` +
          `${FIELDS.join(', ')}; call request_compaction again with those.${stays}`,
      }
    }
    const long = FIELDS.filter(f => (str(input[f])?.length ?? 0) > MAX_TEXT)
    if (long.length) {
      const sizes = long.map(f => `${f} is ${str(input[f])?.length} characters`).join(', ')
      await log($, `refused: ${sizes} (limit ${MAX_TEXT})`)
      return {
        result:
          `Not scheduled: ${sizes}; the limit is ${MAX_TEXT} per field and nothing is cut. Write ` +
          `the long part to a file, put its path into the field, and call request_compaction again.${stays}`,
      }
    }
    const context = await contextNow($)
    if (!replaced) {
      const why = tooSoon(await $.clock.now(), await history($))
      if (why) {
        await log($, `refused: ${why.split(';')[0]}`)
        return { result: `Not scheduled: ${why}.` }
      }
      if (context && context.tokens < cfg.minContextTokens) {
        await log($, `refused: context ${context.tokens} tokens is below minContextTokens ${cfg.minContextTokens}`)
        return {
          result:
            `Not scheduled: your context holds ${kilo(context.tokens)} tokens, below the minimum of ` +
            `${kilo(cfg.minContextTokens)} (minContextTokens). A compaction now would free almost nothing; keep working.`,
        }
      }
    }
    if (kind === 'launched' && !str(input.resume) && resumeAsked !== (openTurn ?? IDLE)) {
      resumeAsked = openTurn ?? IDLE
      await log($, 'sent back once: request without resume in a T3 Code thread that an agent launched')
      return { result: RESUME_WANTED + stays }
    }
    pending = {
      instructions: str(input.instructions),
      carry: str(input.carry),
      resume: str(input.resume),
      turn: openTurn,
      refused: 0,
    }
    lost = undefined
    await dropResume($, 'a new request_compaction')
    const size = context ? `context ${kilo(context.tokens)} of ${kilo(context.window)} tokens` : undefined
    const extras = [pending.carry && 'carry', pending.resume && 'resume'].filter(Boolean).join(', ')
    await log($, `${replaced ? 'replaced' : 'scheduled'} for end of turn${extras ? ` (+ ${extras})` : ''}${size ? `; ${size}` : ''}`)
    // What the summary instructions will be made of (the file as it reads now).
    const file = await fileInstructions($)
    const parts = [
      pending.instructions && `yours (${pending.instructions.length} chars)`,
      cfg.alwaysInstructions && `alwaysInstructions (${cfg.alwaysInstructions.length} chars)`,
      file && (file.text ? `file ${file.path} (${file.text.length} chars)` : `file ${file.path} (missing, empty or unreadable now; left out)`),
    ].filter(Boolean)
    const got = [
      parts.length && `instructions: ${parts.join(' + ')}`,
      pending.carry && `carry ${pending.carry.length} chars`,
      pending.resume ? `resume ${pending.resume.length} chars` : 'no resume: after it the session waits for the user',
      size,
    ].filter(Boolean).join('; ')
    // A person's prompt started this turn and nothing follows the compaction: the reply
    // has to be in the chat before the turn ends.
    const owes = !pending.resume && openTurn !== undefined && asked?.turn === openTurn
    return {
      result:
        `Compaction ${replaced ? 'request replaced' : 'scheduled'} (${got}): it runs when this turn ends. ` +
        (owes
          ? 'A message from the user started this turn and you gave no resume. If your reply ' +
            'to it is not yet written as text in this turn, write it now, in full, as plain ' +
            'text with no tool call (what you wrote to a file is not shown in the chat), then ' +
            'end the turn. If it is written, end your turn now with one short line. Do not ' +
            'start new work in this turn.'
          : 'End your turn now with one short line; do not start new work in this turn.') +
        (cfg.blockTools ? ' Until the compaction has run, your other tool calls are refused.' : ''),
    }
  }).catch(() => ({ result: 'self-compact failed internally; nothing was scheduled.' }))

  // The generated tool types list only the tools connected at the last load.
  on('tool.call', { tool: CANCEL_FULL as typeof FULL }, async ($, e) => {
    const agentId = (e as unknown as Record<string, unknown>).agentId
    if (typeof agentId === 'string') {
      await log($, `refused: cancel from sub-agent ${agentId.slice(0, 12)}`)
      return { result: SUBAGENT_REFUSAL }
    }
    if (running) return { result: 'Too late: the compaction is already running.' }
    const held = await dropResume($, 'cancel_compaction')
    if (!pending) {
      return {
        result: held
          ? 'No compaction is scheduled; the resume prompt of the last one is dropped.'
          : 'Nothing to cancel: no compaction is scheduled.',
      }
    }
    pending = undefined
    await log($, 'cancelled')
    return { result: 'Compaction cancelled.' }
  }).catch(() => ({ result: 'self-compact failed internally; the request may still be scheduled.' }))

  // This chat's reminder point, from the person: /compact-reminder [tokens | off | on | default].
  // It runs at once, mid-turn too, and touches nothing of the turn. Claude's
  // compaction_reminder tool is answered in the tool.call hook below.
  on('command.run', { command: COMMAND }, async ($, e) => ({ text: await pointAnswer($, str(e.args), 'command') }))
    .catch(() => ({ text: 'self-compact failed internally; run /compact-reminder again to see the value in force.' }))

  // While a request waits for the turn to end, the main agent's other tool calls
  // are refused (or, with blockToolsAfterRequest off, answered with a reminder),
  // so that the turn ends and the compaction runs before the context fills up.
  // The plugin's compaction_reminder tool is answered here and not by a hook of its
  // own, which this hook would never see: so it is refused like any other tool while
  // a request waits, and its result gets the reminder note like any other.
  on('tool.call', async ($, e, next) => {
    const input = e as unknown as { tool: string; agentId?: string; at?: unknown }
    const own = input.tool === POINT_FULL
    if (typeof input.agentId === 'string') {
      if (!own) return next(e)
      await log($, `refused: reminder point from sub-agent ${input.agentId.slice(0, 12)}`)
      return { result: POINT_SUBAGENT }
    }
    // The call itself: the plugin's compaction_reminder is answered here, any other tool runs beneath.
    const run = (): ReturnType<typeof next> => (own ? (pointCall($, input) as ReturnType<typeof next>) : next(e))
    // The main loop's work since the compaction decides whether a held resume prompt is still needed.
    if (resume) resume.calls++
    if (input.tool === FULL || input.tool === CANCEL_FULL) return next(e)
    if (!pending || running || allowed(input.tool)) {
      // With no request waiting: the remindAtTokens note, beside the first result of a turn.
      const res = await run()
      if (pending || running || res.deny !== undefined) return res
      const note = await reminder($, openTurn ?? IDLE).catch(() => undefined)
      return note ? { ...res, context: [...(res.context ?? []), note] } : res
    }
    const job = pending
    job.refused++
    if (cfg.blockTools && job.refused >= MAX_REFUSALS) {
      if (!job.forced) {
        job.forced = true
        const turnId = openTurn
        // Outside this hook: it belongs to the turn that is being ended.
        $.clock.after(0, async () => {
          try {
            if (turnId === undefined) throw new Error('no running turn is known')
            await log($, `ending turn ${turnId}: ${job.refused} tool calls refused and the turn went on`, true)
            await $.turn.abort({ turnId })
          } catch (err) {
            job.forced = false
            if (pending === job && !running) {
              pending = undefined
              lost = `you made ${job.refused} more tool calls instead of ending the turn, and the plugin could not end it, so the request was cancelled`
            }
            await log($, `could not end the turn (${String(err).slice(0, 200)}); request cancelled`, true)
          }
        })
      }
      return { deny: FORCED }
    }
    if (cfg.blockTools) {
      await log($, `refused ${input.tool}: the request waits for the turn to end (${job.refused})`)
      const reply = !job.resume && (job.asked === true || (openTurn !== undefined && asked?.turn === openTurn))
      return { deny: refusal(input.tool, job.refused, reply) }
    }
    const res = await run()
    if (res.deny !== undefined) return res
    if (job.refused === 1) await log($, `reminded after ${input.tool}: the request waits for the turn to end`)
    return { ...res, context: [...(res.context ?? []), REMINDER] }
  }).catch(($, e, next) => ((e as unknown as { tool: string }).tool === POINT_FULL ? { result: POINT_FAILED } : next(e)))

  // Every compaction of the main conversation this hook sees: add the configured
  // instructions on the way down (unless the text already holds them: the
  // /compact fallback puts them there itself), the carried text after the summary
  // on the way up. No .catch fallback: it would run the compaction again when the
  // engine refuses it.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)
    const job = running
    const delegate = (await t3Kind($)) === 'delegate'
    const always = join(await fixedInstructions($).catch(() => cfg.alwaysInstructions), delegate ? DELEGATE_KEEP : undefined)
    const instructions = always && !(e.instructions ?? '').includes(always) ? join(e.instructions, always) : e.instructions
    const res = await next(instructions === e.instructions ? e : { ...e, instructions })
    if (res.skip !== undefined) return res
    if (delegate) notedAt = 0
    const carry = join(cfg.alwaysCarry, delegate ? delegateCarry() : undefined, job && jobCarry(job))
    if (job) job.carried = true
    const sizes = res.tokensBefore ? ` ${res.tokensBefore} -> ${res.tokensAfter ?? '?'} tokens` : ''
    await log($, `compacted (${e.trigger}${job ? ', self' : ''}${delegate ? ', T3 delegate' : ''})${sizes}${carry ? `; carried ${carry.length} chars` : ''}`)
      .catch(() => {})
    return carry ? { ...res, messages: [...res.messages, carryMessage(carry)] } : res
  })

  // Beside a prompt, tell the model what it cannot see otherwise: that a request
  // is still waiting (once per turn: a prompt delivered into the turn of the
  // request gets the short note, a prompt that starts a turn before the
  // compaction the long one), or that its last request was dropped.
  on('prompt.submit', async ($, e, next) => {
    // Our own resume prompt, where the host runs this hook only once the session is
    // idle: withhold it if it was dropped, or if the main loop did the work after it was
    // sent. The calls before the send do not count again: with those it was decided to
    // send (a turn of 9 calls, then one call in the next turn, is not the work done).
    for (const r of [stale, resume]) {
      if (!r?.sent || e.origin?.kind !== 'plugin' || e.text !== r.text + RESUME_NOTE) continue
      if (r === stale) {
        stale = undefined
        return { drop: 'self-compact: resume prompt dropped (a newer request or a cancel replaced it)' }
      }
      const since = r.calls - (r.sentAt ?? 0)
      if (cfg.resumeSkip && since >= cfg.resumeSkip) {
        resume = undefined
        await log($, `resume prompt dropped: ${since} tool calls after it was queued`)
        return { drop: `self-compact: resume prompt dropped (${since} tool calls after it was queued)` }
      }
    }
    // Our own reply prompt, in such a host: withheld when its request is gone (it ran, or
    // was replaced or cancelled). Otherwise it gets no "still scheduled" note: its own
    // text says that the compaction waits for this turn.
    const own = ask !== undefined && e.origin?.kind === 'plugin' && e.text === ask.text
    if (own && (pending !== ask?.job || running)) {
      ask = undefined
      await log($, 'reply prompt dropped: its request ran or was withdrawn')
      return { drop: 'self-compact: reply prompt dropped (the compaction it belonged to ran or was withdrawn)' }
    }
    // A person's prompt that starts a turn: that turn owes them a reply (see replyOwed).
    const starts = e.turnId === undefined && openTurn === undefined
    if (starts) startedBy = sender(e)
    const mine = fromPerson(e) && starts ? { text: e.text, turn: IDLE } : undefined
    if (mine) asked = mine
    // A T3 Code delegate's brief, kept for its compactions.
    if (mine && e.text.trim() && (await t3Kind($)) === 'delegate') brief = { first: brief?.first ?? e.text, latest: e.text }
    const notes: string[] = []
    if (lost && !pending && !running) {
      notes.push(lostNote(lost))
      await log($, `told the model: the request did not run (${lost})`)
      lost = undefined
    }
    if (pending && !running && !own) {
      const turn = e.turnId ?? openTurn ?? IDLE
      if (pending.noted !== turn) {
        pending.noted = turn
        const same = turn === pending.turn
        notes.push(same ? sameTurnNote() : laterTurnNote())
        await log($, same
          ? `a prompt arrived in turn ${turn} before it ended; the request stands`
          : 'a prompt started a turn first; the request stays pending')
      }
    }
    // A prompt that starts a turn: the remindAtTokens note (the turn's tool results then skip it).
    if (!pending && !running && e.turnId === undefined && openTurn === undefined) {
      const note = await reminder($, IDLE)
      if (note) notes.push(note)
    }
    const res = await (notes.length ? next({ ...e, context: [...(e.context ?? []), ...notes] }) : next(e))
    // A prompt that did not enter starts no turn.
    if (mine && asked === mine && res.drop !== undefined) asked = undefined
    return res
  }).catch(($, e, next) => next(e))

  on('turn.start', ($, e, next) => {
    // The main loop alone. A sub-agent's turn also starts here, and its end is not the
    // main loop's: noted as the open turn it would defer a compaction for nothing.
    if (e.agentId !== undefined) return next(e)
    openTurn = e.turnId
    // A turn that starts before the held resume prompt was sent decides it when it ends.
    // Main-loop turns do not overlap: if an earlier one is still noted here, its end was
    // never reported, and this turn's end decides (the tool calls of both count).
    if (resume && !resume.sent) resume.turn = e.turnId
    // The prompt that got the note while the session was idle started this turn.
    if (pending?.noted === IDLE) pending.noted = e.turnId
    if (reminded === IDLE) reminded = e.turnId
    // And the person's prompt that was submitted while the session was idle.
    if (asked?.turn === IDLE) asked.turn = e.turnId
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && openTurn === e.turnId) openTurn = undefined
    const done = await next(e)
    // The end of the turn a prompt is held for decides it. The end of an earlier turn
    // that arrives after the next one started does not: that turn is running now and may
    // do the work. (An end that is never reported is what watchResume is for.)
    if (e.agentId === undefined && resume && !resume.sent && resume.turn === e.turnId) {
      await decideResume($, resume).catch(err => log($, `resume decision failed: ${String(err).slice(0, 300)}`, true))
    }
    if (e.agentId !== undefined || running) return done
    if (!pending) {
      await autoCompact($, e).catch(err => log($, `own compaction check failed: ${String(err).slice(0, 300)}`, true))
      return done
    }
    // A turn that ended early drops the request, unless the plugin ended it itself.
    if ((e.isAborted || e.reason !== 'answer') && !pending.forced) {
      pending = undefined
      lost = e.isAborted || e.reason === 'aborted'
        ? 'the turn it was scheduled in was stopped, so the request was dropped'
        : `the turn it was scheduled in ended with ${e.reason}, so the request was dropped`
      await log($, `dropped (turn ended: ${e.reason})`)
      return done
    }
    if (scheduled === pending) return done
    // The reply comes first: a turn a person started that ends without one is asked for
    // it, and the compaction waits for that turn's end.
    const job = pending
    const owed = await replyOwed($, job, e).catch(() => undefined)
    // A new request, a cancel or the compaction itself may have come while the chat was read.
    if (pending !== job || running || scheduled === job) return done
    if (owed !== undefined && openTurn === undefined) {
      askReply($, job, owed, e.turnId)
      return done
    }
    start($, job, e.turnId)
    return done
  })

  on('session.end', async ($, e, next) => {
    await dropResume($, `the session ended (${e.reason})`).catch(() => {})
    return next(e)
  })
}
