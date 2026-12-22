# self-compact

A Claude Code plugin that lets Claude **compact its own context**: a real `/compact`, so the
visible chat history stays, triggered by the model itself. It can also hand itself text
**verbatim** across the compaction and **resume** work right after.

Claude Code has no built-in way for the model to start a compaction (see
[anthropics/claude-code#19877](https://github.com/anthropics/claude-code/issues/19877)). The
usual workarounds (`/clear` plus a handoff file) lose the visible history. This plugin uses the
plugin *mods* API (function hooks, early access) to run the same compaction a typed `/compact`
runs.

Works in the terminal, in the **Claude desktop app's Code tab**, and in **T3 Code** (SDK-hosted
sessions).

Its main use is a long-running coordinator of sub-agents: it compacts itself at a planned point
instead of running into the automatic compaction mid-task. Sub-agents do not compact; they
write their state down and hand off. The
[multi-agent playbook](https://github.com/xuio/claude-code-multi-agent-playbook) describes that
way of working (rules R-loop-6 and R-safe-6).

## Install

In a terminal Claude Code session:

```
/plugin install self-compact --marketplace xuio/claude-self-compact
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session,
desktop-app sessions included). From a shell: `claude plugin install self-compact --marketplace
xuio/claude-self-compact`. On a build without `--marketplace`:
`/plugin marketplace add xuio/claude-self-compact`, then
`/plugin install self-compact@claude-self-compact`.

To update an installed copy: `claude plugin marketplace update claude-self-compact`, then
`claude plugin update self-compact@claude-self-compact`, then start a new session.

The same plugin is also shipped in the
[multi-agent playbook](https://github.com/xuio/claude-code-multi-agent-playbook/tree/main/plugins/self-compact)
repository. Install it from one place only: both copies register the same tools.

Requires a Claude Code build with the plugin mods API (function hooks). Version 0.7.0 passes
`claude plugin test` on 2.1.301 and type-checks against the 2.1.325 API. The API is early
access and may change between releases.

## Use

The plugin adds the tool `mcp__self-compact__request_compaction`. Claude calls it as the
last action of a turn; the compaction runs when the turn ends. A reply the turn owes you comes
before the call, in full, as text in the chat (see "The reply comes first"). Calling it again
in the same turn
replaces the request (fields left out are dropped), and `mcp__self-compact__cancel_compaction`
cancels it; both are too late once the compaction has started. After the request, Claude's
other tool calls are refused until the compaction has run, so that the turn really ends (see
"The turn has to end" below). (In the desktop app the tools can still be listed as deferred;
Claude then loads their schema with ToolSearch first.)

| Field | What it does |
| --- | --- |
| `instructions` | What the summary must keep or stress (the text after `/compact`). |
| `carry` | Text placed **verbatim** after the summary, never summarized: ids, paths, branch names, the exact next step. |
| `resume` | A prompt that starts Claude's next turn after the compaction. Omit it to wait for the user. If another message starts that turn first, the prompt follows only when that turn did little work (see "How it works"). |

Each field holds at most 8,000 characters. A longer field, or a field with another name, is
**refused** and nothing is scheduled: nothing is cut or dropped without a word. Long state
belongs in a file; carry its path. The tool's answer lists what was scheduled and, where the
host reports it, how full the context is.

A prompt that makes use of it:

> When your context gets large, write durable state to files, then call
> `request_compaction` with `carry` holding the exact next step and `resume` set to
> "continue from the carried next step".

What you see: a `/compact` row with the instructions, the usual "Compacted" line, then (with
`resume`) "The self-compact plugin sent a message" starting the next turn. The earlier chat
stays visible.

## When a request is refused

| Case | What the tool answers |
| --- | --- |
| A **sub-agent** calls either tool | Refused. The tool compacts the main conversation, so a sub-agent's call would compact (or un-schedule) under the main agent. The answer tells the sub-agent to write its state down and hand off. |
| More than `burstLimit` self-compactions in `burstWindowMinutes` | Refused, with the time until the next one is allowed. Only when `burstLimit` is set. |
| The context holds fewer than `minContextTokens` tokens | Refused: a compaction now would free almost nothing. Only when `minContextTokens` is set; skipped where the host does not report the size. |
| Within `minIntervalMinutes` of the last self-compaction | Refused, with the time left. Only when `minIntervalMinutes` is set. |
| A field is too long or misspelled | Refused, with the lengths or the field names. An earlier request in the same turn stays as it was. |

The three limits (burst, context size, interval) are **off by default**: out of the box no
request is refused for how often or how early it comes. Set them when a session falls into a loop (compact, resume,
compact, ...): `burstLimit: 3` over a 30-minute window stops the loop without blocking a second
compaction that is needed because the context filled up again, and `minContextTokens: 40000`
refuses a compaction that would free almost nothing.

A replacement of a request that is already scheduled is never refused by the three limits.

## The turn has to end

A compaction cannot run while a turn runs. In practice agents often called the tool and then
kept working: a message arrived, or there was one more step to do. The turn went on, the
context kept growing, and the automatic compaction fired first, without the carry and without
the resume.

So while a request waits, the plugin holds the main agent to it:

1. Every other tool call of the main agent is **refused**. The answer says why and names the
   three ways on: end the turn now; call `request_compaction` again if the next step changed
   (it replaces `carry` and `resume`); or call `cancel_compaction`, do the work, and request
   again.
2. This also holds in a turn that a prompt starts before the compaction could run. The note
   beside that prompt says so, and asks Claude to put what the prompt needs into the carry or
   to cancel.
3. If Claude still makes tool calls, the sixth refused call ends the turn for it
   (`$.turn.abort`) and the compaction runs. If the host does not let the plugin end the turn,
   the request is cancelled instead and Claude is told, so that nothing stays blocked.

Sub-agents are never refused: their work goes on while the main agent compacts.

Two options change this. `allowAfterRequest` names tools that stay allowed, for example a
host's end-of-turn tool or a notes tool (`mcp__ccd_turn__*` in Claude Desktop; in T3 Code,
end-of-turn delivery and housekeeping tools such as `mcp__t3-code__send_to_user`,
`mcp__t3-code__t3_submit_output`, `mcp__t3-code__link_pull_request`,
`mcp__t3-code__link_pull_requests`, `mcp__t3-code__watch_pull_request`,
`mcp__t3-code__unwatch_pull_request`, `mcp__t3-code__link_issue`,
`mcp__t3-code__t3_thread_organize`, `mcp__t3-code__preview_close` and
`mcp__t3-code__device_close` — avoid `mcp__t3-code__*`, which would also allow launching new
delegates or threads). `blockToolsAfterRequest: false` switches the refusal
off: the calls run, and Claude only reads a reminder beside each result.

Tell Claude to make `request_compaction` the only tool call of its message. A call issued in
the same message but run after it is refused like any other.

## The reply comes first

A model that is told to compact tends to save its answer to a file, request the compaction and
end the turn with one line such as "Context saved." The person who asked gets no answer, and
the chat waits (seen in use: one chat did this in three of four compactions). A file is not a
reply: the chat does not show it.

Since 0.7.1 the plugin does two things about it.

1. **Every text that asks for a compaction says so.** The reminder note, the tool's
   description, the tool's answer, the refusal of further tool calls and the note beside a
   later prompt all say that the reply to the user is written first, in full, as text in the
   chat. Where the work is not finished, Claude gives `resume` and replies after the
   compaction.
2. **A safety net, `askForReply`, on by default.** When a turn that a person's message
   started ends with a request made in it, no `resume` and no text block of 200 characters or
   more, the compaction does not start yet. The plugin sends one prompt that quotes the first
   500 characters of the person's message and asks for the reply; the compaction runs when
   that turn ends, with the instructions and carry of the request. If the chat does show the
   reply (a true answer can be shorter than 200 characters), Claude writes only "Already
   answered." and the cost is one short extra turn.

The plugin asks once per request. If its prompt is dropped or starts no turn within 60
seconds, the compaction runs without the reply, so that a request never waits for good. It
does not ask when the request has a `resume` (the work and the reply follow the compaction),
when the turn was stopped, when the plugin had to end the turn, when the plugin compacts by
itself (`autoCompactAtTokens`), when T3 Code's `mcp__t3-code__send_to_user` already delivered a
message of 200 characters or more (or `mcp__t3-code__t3_submit_output` submitted a workflow
turn's output), or when something other than a person started the turn: a
task notification, a schedule, another session, a plugin, a slash command.

A person's message is one typed at the terminal, sent from the desktop app or an SDK host,
from the phone or the web, through a channel or a Slack ping, or the follow-up to a button the
person clicked. The plugin reads this from the origin the host gives each prompt. A host that
labels a person's messages in another way gets the wording of point 1 but not the safety net;
the log then names the label: `no reply check for turn …: no person's message started it (the
last prompt to start a turn: <kind>)`. For a turn that was checked and had replied, the log
says `turn … wrote N characters of text for the person who started it`.

## When Claude never asks

The plugin acts when Claude asks. An agent that never asks runs into the host's automatic
compaction in the middle of a task, with nothing carried. Two options cover that case; both
are off by default and both need a host that reports the context size (where it does not,
they do nothing).

- **`remindAtTokens`**: from this size on, Claude reads a firm one-line note once per turn,
  beside a tool result or beside the prompt that starts the turn: the context is past the
  reminder point, finish the step in hand, write the reply the turn owes the user in the chat
  and call `request_compaction` as the last action of the turn. In a long turn the note comes again each time the context has grown by another
  20k tokens, in firmer words: write state to files now, request the compaction and end the
  turn. With `autoCompactAtTokens` set, the note also says from which size the plugin compacts
  by itself, and past that size that it will do so when the turn ends. Sub-agents never get
  it, and nothing is added while a request waits.
- **`autoCompactAtTokens`**: when a turn of the main agent ends normally, no request waits and
  the context is at or above this size, the plugin runs the same compaction a request would
  run. The instructions are `alwaysInstructions` and the instructions file; after the summary
  come `alwaysCarry` and a standard note that the plugin started this compaction by itself at N
  tokens, that no next step was carried, and to re-read the state or notes files before acting.
  There is no resume prompt.

An example pair for a 200k window whose automatic compaction fires near its end:
`remindAtTokens: 130000` and `autoCompactAtTokens: 160000`. Leave room between the two, so that
Claude gets a turn or two to request a compaction with a real carry first.

The own compaction is a **safety net, not a handover**: it carries no next step and no resume,
only what the options and the files hold. Guards keep it from looping. It does not run after a
turn the person stopped or that ended with an error, at most once per 10 minutes per session
(an attempt that failed or that another plugin's hook skipped counts), and not on a sub-agent's
turn. If a turn starts before it could run, it is dropped, and that
turn's end decides again. If it left the context at or above the threshold, it waits until the
context has been below the threshold once, and logs that once. Where the host does not report
the size after a compaction (the `/compact` path), the next turn's size decides. It is
recorded in the history like any self-compaction, but `burstLimit`, `minIntervalMinutes` and
`minContextTokens` never refuse it.

### A reminder point per chat

`remindAtTokens` is one value for every chat. A chat can have its own reminder point, which
replaces the option in that chat only: a long coordinator chat can be reminded earlier, a short
one later or not at all. Type the command in the chat it is meant for:

| You type | What happens |
| --- | --- |
| `/compact-reminder` | Shows the reminder point in force in this chat, whether it is the chat's own or the option, and (where the host reports it) how full the context is. Nothing changes. |
| `/compact-reminder 150k` | Sets this chat's reminder point to 150,000 tokens. `150000`, `150,000` and `0.15m` mean the same. A bare number below 1,000 counts thousands: `150` is 150k. The smallest point is 10k tokens: a size below that (`1500`, `1.5k`) is taken for a typing error and changes nothing. |
| `/compact-reminder off` | No reminder in this chat, whatever the option says. |
| `/compact-reminder default` | Removes the chat's own value. The option applies again. |
| `/compact-reminder on` | Undoes `off`: the option applies again. With any other point in force it changes nothing and shows that point. |

Anything else changes nothing and is answered with the usage. The answer to a change names the
resulting value and the option's value for the other chats. Where the host reports the context
size, the answer names it too, and it says so when the new point is at or above the context
window (the reminder may then never come). The
command is registered to run at once, so it does not wait for a running turn to end, and it
works while a compaction request waits.

You can also ask Claude. It has the tool `mcp__self-compact__compaction_reminder` with one
field, `at`: a size, `off`, `on` or `default`; left out, the tool only reads the value in force. The
tool's description tells Claude to change the value only when you ask for it in that chat, and
a change Claude makes shows up as a toast. Only the main agent can call it: a sub-agent's call
is refused. While a compaction request waits, it is refused like any other tool.

How the value behaves:

- It holds for **one chat**. It is kept in the plugin's store under the chat's session id, so
  it comes back when the chat is resumed, after a restart and after a plugin reload. Another
  chat never sees it, and a chat the host gives a new session id (a fork, for example) starts
  with the option's value.
- It works with the option off: with `remindAtTokens: 0`, one chat can still switch a reminder
  on for itself.
- After a change the next tool result or prompt is checked against the new point. Set it below
  the current context size and the reminder comes right away.
- The entries of chats not used for 180 days are removed, each time some chat sets a value. A
  chat keeps its entry when it is started or resumed, and then used, at least once in that
  time: the first prompt, tool call of the main agent or `/compact-reminder` after the chat is
  started or resumed renews the entry (at most once a day). Opening the chat alone does not
  count.
- Two changes that overlap (you type the command while a change Claude made is still being
  written) are taken and written in the order they came, so the later one is what is kept.
- If the store cannot be written, the value holds until the session restarts or the plugin
  reloads, and the answer says so.

Only the reminder point has a value per chat. `autoCompactAtTokens` and every other option stay
one value for all chats.

## Options

Set with `/config` (or `pluginConfigs` in `settings.json`):

| Option | Default | Meaning |
| --- | --- | --- |
| `alwaysInstructions` | empty | Added to the summarizer's instructions on every self-compaction. |
| `alwaysCarry` | empty | Placed verbatim after the summary on every self-compaction, e.g. `Re-read docs/HANDOFF.md before continuing.` |
| `instructionsFile` | empty | A file whose text is added to the summary instructions, after `alwaysInstructions`. See "The instructions file" below. |
| `remindAtTokens` | 0 | From this context size on, remind the main agent to request a compaction: once per turn, and again after every 20k tokens of growth within a turn. 0 = off. One chat can have its own value: `/compact-reminder` (see "A reminder point per chat"). |
| `autoCompactAtTokens` | 0 | From this context size on, compact by itself at the end of a turn when no request waits. 0 = off. |
| `blockToolsAfterRequest` | true | While a request waits, refuse the main agent's other tool calls. `false`: only remind. |
| `allowAfterRequest` | empty | Tool names, separated by commas, that stay allowed while a request waits. A trailing `*` matches a prefix: `SendMessage, mcp__notes__*`. |
| `askForReply` | true | When a turn that a person's message started ends with a request, no `resume` and no reply of 200 characters or more in the chat, ask for the reply first and compact when that turn ends. `false`: compact at once, as before 0.7.1. See "The reply comes first". |
| `t3ThreadRules` | true | In a T3 Code delegate, refuse requests and give no reminder and no own compaction; in a thread that another agent launched, send a request without `resume` back once. See "T3 Code notes". |
| `t3DelegateNotesAt` | 150000 | In a T3 Code delegate, from this context size on, ask the agent to update its notes and keep working. 0 = off. |
| `burstLimit` | 0 | Most self-compactions per window in one session. 0 = no limit. |
| `burstWindowMinutes` | 30 | The window `burstLimit` counts over. |
| `minContextTokens` | 0 | Smallest context worth compacting. 0 = no check. |
| `minIntervalMinutes` | 0 | Fixed minimum time between two self-compactions. 0 = off. |
| `resumeSkipAfterToolCalls` | 10 | When another message starts the turn after a compaction first, drop the resume prompt if the main agent made at least this many tool calls by the end of that turn; with fewer it is sent then. Keep it above the number of calls your orientation after a compaction takes: a turn that only oriented has not done the next step. 0 = send it at once, as before 0.6.1. |

### The instructions file

`instructionsFile` takes a path that is absolute, starts with `~/`, or is relative to the
session's project folder (`$.session.root()`; where the host gives none, the environment
variable `CLAUDE_PROJECT_DIR`). The plugin reads the file fresh at each compaction, so edits
count from the next one. Its text (the first 8,000 characters; a longer file is logged) goes
into the summary instructions wherever `alwaysInstructions` goes, on requested and on the
plugin's own compactions. The order is: the request's `instructions`, then
`alwaysInstructions`, then the file.

With a file set, Claude can leave `instructions` out of its requests; the tool's description
tells it so, and the tool's answer names what will be used, for example
`instructions: yours (80 chars) + file docs/compact.md (1200 chars)` (the path as resolved).
A missing, empty or unreadable file does not stop the compaction: it goes ahead without the
file, and the log says so once per session.

A relative path is looked up in whichever project the session runs in, so each project
supplies its own file, and a project you do not trust can supply one too. Give an absolute
or `~/` path when the same text should apply everywhere.

### T3 Code notes

- **Delegates do not compact themselves** (`t3ThreadRules`, on by default). A T3 Code delegate
  (`delegate_task`) is a full Claude session of its own, so Claude Code does not mark it as a
  sub-agent. But when its turn ends, T3 Code reports its task as finished to the parent and
  closes the Claude process a moment later, while a compaction only starts once the turn has
  ended: it dies halfway, and its `carry` and `resume` are lost. The plugin reads
  `T3CODE_THREAD_ID`; where it starts with `thread:delegated-task:` (a delegate of this machine)
  or `mcp:launch:` (one started from another machine), `request_compaction` is refused with the
  advice to keep notes and work on, and `remindAtTokens` and `autoCompactAtTokens` do nothing. Claude Code's automatic
  compaction runs inside the turn and is not touched, so leave it on; `alwaysInstructions` and
  `alwaysCarry` apply to it where the plugin's hook runs.
- **Delegates are prepared for the automatic compaction.** From `t3DelegateNotesAt` (150k) on, a
  note beside a tool result asks the delegate to update its notes file and keep working; it comes
  again after every 50k tokens of growth, and anew after a compaction. After the summary the
  delegate finds its brief verbatim (the prompt that began its work and, if another came later,
  the latest one; 8,000 characters each) and the advice to read its notes and go on. `mod.log`
  gets a line `compacted (auto, T3 delegate) <before> -> <after> tokens`. The brief is kept in
  memory, so after a restart of the session only prompts since then are known.
- **Launched threads need a next step.** In a thread that another agent launched
  (`t3_thread_launch`, ids of the form `mcp:<uuid>`), a request without `resume` is sent
  back once per turn; the same call again is accepted, for work that is finished. T3 Code can
  also give a launched thread an `mcp:launch:` id (a launch with a request id). The plugin cannot
  tell it from a delegate and treats it as one: it does not compact itself, and the automatic
  compaction still works.
- **Auto-settle on merge can cut off a compaction.** With this T3 Code setting on, a thread whose
  pull request was just merged is settled when its turn ends, which closes the Claude process in
  the same way, in ordinary threads too. The plugin cannot see this coming. If you let threads
  compact themselves after a merge, switch the setting off.
- **Auto-compact window**: T3 Code's Claude provider setting **Auto-compact after**
  (`autoCompactWindow`) sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and overrides `settings.json`.
  Keep it well above `remindAtTokens` / `autoCompactAtTokens` (or leave it empty to inherit
  Claude's setting); otherwise Claude's built-in auto-compaction fires ~20–30k tokens below it
  before `self-compact` reminds or compacts.
- **Custom config directory**: when T3 Code launches Claude with a custom `homePath`
  (`CLAUDE_CONFIG_DIR`), `mod.log` is written to `$CLAUDE_CONFIG_DIR/self-compact/mod.log`.
- **End-of-turn tools**: add T3 Code's end-of-turn delivery and housekeeping tools to
  `allowAfterRequest` (see "The turn has to end" above).

### Where the two "always" options do not reach

They always apply to a compaction the plugin starts. For a typed `/compact` and for an
auto-compaction they apply only where this plugin's `session.compact` hook runs, and it does
not run everywhere: where an organization manages Claude Code, compaction events pass over the
plugins a person installed (`claude plugin validate` says so, and the engine reports "its
session.compact hook was skipped"). The desktop app's Code tab behaved that way in our use.

If you need a reminder after **every** compaction, whoever started it, use a classic
`SessionStart` hook with the matcher `compact`; the multi-agent playbook ships one in its
[`hooks/`](https://github.com/xuio/claude-code-multi-agent-playbook/blob/main/hooks/README.md)
folder.

## How it works

1. The tool only records the request (a compaction cannot run while a turn runs).
2. On the main loop's `turn.complete` it compacts:
   - `$.session.compact()` where the host allows it between turns (interactive terminal);
   - otherwise (SDK hosts such as the desktop app) `$.command.run({ command: 'compact' })`,
     exactly what typing `/compact` does.
   `alwaysInstructions` and the instructions file are added to the instructions on both paths.
3. The carried text (`alwaysCarry`, `carry`, and the `resume` text) is appended after the
   summary: by the `session.compact` hook where it sees the compaction, otherwise with
   `$.session.append` right after it. Either way it lands once. The block says that where the
   summary and the block disagree, the block is right: Claude wrote the carry itself just
   before the compaction, while the summary is a summarizer's rewrite.
4. A message queued during the compaction (a subagent's message, a task notification) can
   start the next turn before the resume prompt. So the resume text is also placed after the
   summary with the carried text, and Claude acts on it together with whichever message starts
   the next turn. The prompt itself is held back for 1.5 s. If no turn starts, it is sent with
   `$.prompt.submit`. If one does, the plugin counts the main agent's tool calls (sub-agents do
   not count) until that turn ends: at `resumeSkipAfterToolCalls` (default 10) or more the next
   step was done there and the prompt is dropped; with fewer (an answer to a notice, or only
   the orientation after the compaction) it is sent then, so an unattended agent does not sit
   idle. The default is 10 because an orientation routine can take 7 to 9 calls by itself, and
   a wrong drop leaves the agent idle, while a wrong send costs one turn. If the turn's end is
   never reported, the prompt is decided the same way when the plugin finds no tool call of the
   main agent in a 10-minute window, which is 10 to 20 minutes after the last one. A new request, `cancel_compaction` or the
   session ending drops a held prompt. A prompt that was sent can wait behind another turn;
   where the host asks the plugin again before it starts, the plugin withholds it if a request
   or a cancel replaced it meanwhile, or if the main agent made `resumeSkipAfterToolCalls` or
   more tool calls after it was sent. `resumeSkipAfterToolCalls: 0` sends it at once, as
   before 0.6.1.

What Claude is told beside a prompt, each at most once per turn:

- A message reaches Claude in the turn that made the request, before the turn ends: a short
  note that the request stands, and to change it only if the message changes the next step.
- A prompt starts a new turn before the compaction did (the desktop app sends a message typed
  during a turn right after the turn ends): the request stays pending and runs when that turn
  ends; the note says so, because `carry` and `resume` were written before that prompt.
- The request did not run (the user stopped the turn, the turn ended with an error, another
  hook skipped the compaction, or `/compact` failed): a note that nothing was compacted or
  carried.

Every decision is logged to `$CLAUDE_CONFIG_DIR/self-compact/mod.log` (or
`~/.claude/self-compact/mod.log` when `CLAUDE_CONFIG_DIR` is unset; last 400 lines, each with the
first 8 characters of the session id) and to the debug log; only failures show in the
transcript. The plugin API has no append, so the file is rewritten per line: lines of one
session are written in order, but two sessions logging at the same moment can lose a line.
The log is a debugging aid, not a record.

## Changes since 0.3.2

**0.9.1: T3 Code delegates started from another machine are recognized.** Their thread ids start
with `mcp:launch:`, which 0.8.0 and 0.9.0 took for launched threads, so they were still allowed
to compact themselves. T3 Code closed the session about 0.2 s after the turn ended, and the
compaction was lost with its `carry` and `resume`. They now get the same treatment as local
delegates. Launched threads are recognized by `mcp:<uuid>`.

**0.9.0: T3 Code delegates are prepared for the automatic compaction.** A delegate is asked to
save its notes from 150k tokens on (`t3DelegateNotesAt`), finds its brief verbatim after the
compaction, and each compaction of a delegate is logged as such.

**0.8.0: T3 Code delegates keep working.** A delegate that compacted itself ended its turn, and
T3 Code reported the unfinished task as completed to the parent (seen in 13 self-compactions of
12 delegates, with and without `resume`); often the plugin's own reminder had asked for it.
Delegates are now treated like sub-agents: requests are refused, and there is no reminder and no
own compaction. In threads that another agent launched, a request without `resume` is sent back
once. The new option `t3ThreadRules` (on by default) switches both off.

**0.7.2: T3 Code support.** `mod.log` now follows `CLAUDE_CONFIG_DIR` when set (such as T3 Code's
custom Claude `homePath`), falling back to `~/.claude/self-compact/mod.log`. `askForReply`
recognizes replies sent through T3 Code's `mcp__t3-code__send_to_user` and workflow outputs
submitted through `mcp__t3-code__t3_submit_output` (ignoring errored calls), so Claude is not
asked to repeat a reply T3 Code already showed. Documented T3 Code `allowAfterRequest` tools and
`autoCompactWindow` interaction.

**0.7.1: the reply comes before the compaction.** A turn that a person's message started could
end with the answer saved to a file, a compaction request and one line of text: the person got
no answer (seen in use, in two chats). Every text that asks for a compaction now says that the
reply is written first, in the chat. And the new option `askForReply` (on by default) holds a
compaction back when such a turn ends without a reply, and asks for it once (see "The reply
comes first"). Two new log lines say why a turn was not asked.

**0.7.0: a reminder point per chat.** `remindAtTokens` was one value for every chat. A chat
can now have its own: type `/compact-reminder 150k`, `off` or `default`, or ask Claude, which
has the tool `compaction_reminder` for it. The value is kept under the chat's session id and
comes back when the chat is resumed (see "A reminder point per chat"). A chat that sets no
value behaves as before.

**0.6.2: a prompt that was sent is not dropped for earlier tool calls.** A sent prompt can wait
behind another turn. The plugin then counted every tool call since the compaction again: a
turn of 9 calls, then one call in the next turn, dropped a prompt it had just decided to send,
and the agent sat idle (found in review and reproduced in the test engine, not seen in use).
Only the calls made after the prompt was sent count now.

**0.6.1: no extra turn for the resume prompt.** When a queued message started the turn after a
compaction, the agent did the next step there and the resume prompt then cost one more turn
(seen in use). The prompt is now held back and dropped when that turn did the work
(`resumeSkipAfterToolCalls`, default 10 tool calls). The carry block also says that it wins over
the summary. Fixed: a sub-agent's turn that started while a request waited was taken for a
turn of the main agent, and the compaction then waited for the main agent's next turn to end
(seen in the log).

**0.6.0: for an agent that never asks.** Three new options, all off by default:
`remindAtTokens` reminds the main agent to request a compaction, `autoCompactAtTokens` lets the
plugin compact by itself as a safety net, and `instructionsFile` keeps the fixed summary
instructions in a file, so they need not be pasted into every request (see "When Claude never
asks" and "The instructions file").

**0.5.1: no limits by default.** `burstLimit` and `minContextTokens` now default to 0 (off);
0.4.0 and 0.5.0 shipped them as 3 per 30 minutes and 40,000 tokens. Set them in the options if
you want them.

**0.5.0: the turn ends.** After a request the main agent's other tool calls are refused until
the compaction has run, and a turn that still goes on is ended by the plugin (see "The turn
has to end"). Before, the request depended on the agent ending its turn by itself, and it
often did not.

**0.4.0** comes out of a review of 26 hours of the plugin's own log in a multi-agent session
(43 requests, 44 compactions).

- **Rate limit.** The fixed "one self-compaction per 10 minutes" rule refused legitimate
  requests (5 in that log) and did not say when to retry. It is replaced by the burst limit
  and the small-context check above (both optional since 0.5.1); `minIntervalMinutes` stays as
  an option, default 0.
- **`alwaysInstructions` and `alwaysCarry` now work on self-compactions.** Before, they were
  applied only by the `session.compact` hook, which does not see a compaction the plugin
  starts itself, so they were silently lost every time.
- **Sub-agents are refused.** Before, a sub-agent's call compacted the main conversation, and
  a sub-agent could cancel the main agent's request.
- **Fewer, clearer "still pending" notes.** Before, every prompt that arrived while a request
  was pending got a note inviting a new request (67 notes for 43 requests, 25 needless
  replacements). Now there is one note per turn, and it says to leave the request alone
  unless the next step changed.
- **Nothing is cut silently.** Fields over 8,000 characters were truncated; they are refused
  now, with their lengths.
- **A dropped request is reported.** Before, a request made in a turn that was then stopped
  vanished without a word; Claude could believe its context had been compacted.
- **Log lines carry the session id**, and one session's lines no longer overwrite each other.

All of this is covered by the tests in `hooks/register.test.ts` (141 tests), with one gap: the
path where the plugin's own prompt fails with an error has no test (the test engine cannot make
a prompt fail). The reminder at `remindAtTokens` has since run in live sessions. Ending a turn
from the plugin, the plugin's own compaction, the instructions file, the reminder point per
chat and the reply check of 0.7.1 have only run in the test engine.

## Develop

```
claude plugin validate .
claude plugin test .
```

## License

[MIT-0](LICENSE)
