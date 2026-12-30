# remote-harness: how it works

One long-running service per machine and user. It owns the machine's chats (Claude Code sessions run through the Agent
SDK) and their git worktrees. Two doors lead in:

* the **MCP**, over HTTP with a key: for agents, wherever they are;
* a **Unix socket**, for the command line and for apps, which reach it over SSH (`attach`). Vovka is one.

```
 agents ── https, a key ──▶ Tailscale Funnel ─┐
 agents on the tailnet ── http, a key ────────┤
 this machine's own chats ── loopback ────────┴─▶ MCP ─┐
                                                       ├─▶ manager ─▶ chat 1: Agent SDK query() in a worktree
 command line ───────────────▶ worker.sock (NDJSON) ───┘             chat 2: … in a plain folder
 an app ── ssh … attach ─────▶                                       event log per chat (seq)
```

`harness-worker` (the program's file, the service) and `~/.agent-harness` are its names from when it was part of
Vovka, kept so machines set up then keep working.

## With and without an app

An app that looks after the machine says so with `access.sync`, kept in `access.json`; from then on `hasApp()` is true.

| | On its own | With an app |
| --- | --- | --- |
| Keys | `remote-harness key`, in `keys.json` | the app's, and those too |
| The key its own chats use | made at first start, in `keys.json` | the app's, one for all its machines |
| Permission prompts | go to the key that waits, `answer_request` | go to the app (a key issued on the machine may still answer) |
| Project memory, instructions | files: `memory/<project>.md`, `instructions.md` | the app's, here only in memory; `instructions.md` still applies |
| What chats are told | nobody watches: answer with `reply` | a person watches a dashboard: report as you go |
| Its MCP server's name | the machine's name | `vovka-<machine>`, or the name set in the app |

The app takes over the memory files once, with `memory.get`.

## Lifetimes

* It runs as a per-user service (launchd agent on macOS; systemd user service with lingering on Linux, or a
  `setsid`-detached process where there's no systemd or lingering isn't allowed). It is never a child of an SSH session.
* **It is a singleton**: `serve` refuses to start when one already answers on the socket.
* **`attach`** bridges the socket to stdin/stdout and exits when either side closes; a dropped connection ends
  `attach` and nothing else.
* **`service ensure`** is the repair: it leaves a healthy service alone, restarts an installed one that stopped or is
  stuck (it accepts connections but doesn't say hello), or installs it.
* It starts with the variables in `env` (`NAME=value`, mode 600): Claude's API key or token, a port other than 47217.

## Setup

`install.sh` (a release's copy has the version and checksum filled in) puts Bun and the program in
`~/.agent-harness/bin`, both checked against SHA-256 sums it carries, adds the `remote-harness` command, and runs
`remote-harness setup` on the terminal itself, as the script may be coming through a pipe. `setup` looks before each
step and does only what's missing, so running it again repairs or changes things. With no terminal, or `--yes`, every
question takes its default or its flag, and what only a person can do is listed at the end. A key is then made only
once there's an address to show with it, since it's shown once.

`update` runs the newest release's `install.sh --update`: the same downloads, then a restart, then `claude update`.

`claude auth login` needs no terminal: the service reads the sign-in URL from its output and writes the code to its
stdin (`claude.login.start`, `claude.login.finish`), so the two halves can be two commands.

## Chats

* A session = one Agent SDK `query()` with **streaming input** (an async queue of user messages),
  running in its own git worktree, with a fixed `sessionId` (we choose the UUID up front). In a project that's a
  plain folder (no `.git`), every chat runs in the folder itself (`inProjectFolder`, `branch` empty). A chat started
  with `inProjectFolder` runs in the project's own folder instead, on whatever is checked out (for
  investigations, updating main, tidying the machine): no branch is made, `branch` follows what's checked out
  after each turn, closing it leaves the folder and branches alone, and its prompt says other chats' worktrees
  share the repository's `.git` (listed in `~/.agent-harness/sessions.json`) and must not be touched.
* It loads the machine's normal settings (`settingSources: ['user','project','local']`), so
  `CLAUDE.md`, skills, hooks and MCP servers behave as in plain Claude Code. Auth is the
  machine's own `claude auth login`.
* If the worker restarts, sessions come back as `stopped`; the next message relaunches the
  query with `resume: sessionId`. The transcript lives in `~/.claude/projects/…` as usual.
* Permissions: `canUseTool` turns every prompt into a `permission.request` event; whoever is attached
  answers with `permission.respond`, or the key that's waiting does with `answer_request`. Claude's
  `AskUserQuestion` comes the same way; an app draws it as a card of options and sends `answers` (question text →
  the chosen labels, comma-separated, or what was typed), which the worker hands back to Claude Code in the tool's
  input. Each project picks a default permission mode; each session keeps its own (`permissionMode` in its summary), and Claude can change it too (leaving plan mode).
* **Turns and the queue.** A message going in starts a turn: the worker records it, flips `state` to running
  and `phase` to `working` and clears the status line, without waiting for Claude. A message sent while a
  turn runs waits in `queued[]` and goes in when the turn's `result` arrives; `session.sendNow` (or
  `session.send` with `now`) puts it first and interrupts the turn. When a turn ends and Claude reported
  nothing, `working` becomes `idle`.
* **Slash commands** come in three kinds and stay apart: Claude Code's own (/compact, /clear, /context…) and
  skills (the user's, the project's, a plugin's or bundled with Claude Code) go to Claude as a message
  "/name args", which is how Claude Code runs them; an app's own never reach here. The worker lists the first two from
  `supportedCommands()`, marking a command a skill when Claude's init message (or, with no Claude running,
  `reloadSkills()` on a Claude Code started just to answer) names it one, and leaving out terminal-only
  commands; `commands_changed` keeps the list current. What a command prints
  (`local_command_output`) shows in the transcript.
* **Attachments.** `session.send` takes `attachments: [{name, mediaType, data}]` (base64; the text may then be
  empty). The worker sends images as image blocks and PDFs as document blocks before the text, text files inline
  in `<attached_file>`, and saves anything else under the system temp folder, telling Claude the path. The
  transcript records images as sent and other files as `{type: file, name, mediaType, size}`. A queued message's
  files wait in the worker's memory beside the queue (the summary lists them by name only), so a worker restart
  loses them. The app shrinks images to 1568 px on the long side and re-encodes GIF and WebP.
* **Usage.** `usage.get` answers from Claude Code's /usage data: the running session's Claude when there is
  one, else one started for the purpose (one at a time, kept 30 s). Extra-usage amounts come in cents. If
  that call fails (it's marked experimental in the SDK), the `rate_limit_event`s seen during turns stand in.
  The chat's cost is the latest result's `total_cost_usd`, kept on the summary as `costUsd`.
* **Mid-session settings.** `session.configure` changes the permission mode (`setPermissionMode`), the model
  (`setModel`) and the effort (`applyFlagSettings({effortLevel})`) of a running query; a stopped session
  gets them on its next start. The models offered come from `supportedModels()`, asked when the worker starts
  (a Claude Code process that's closed after its handshake) and again whenever a session starts, kept in `~/.agent-harness/models.json` and sent in the hello as `models`.
* **Tickets** are picked up without Claude reporting them: from a Linear link in a message or pinned link
  (which also records the project's `linearWorkspace`), from an id like `ENG-7296` in a PR's title, or from
  the branch name; a bare id gets its Linear URL once the workspace is known. `report_ticket` still wins.
* **Context.** `context {used, max}` comes from `getContextUsage()` at init, at every turn end, after
  compaction and after a model change, and follows each reply's token usage in between.
* **Memory and instructions.** Claude Code's own memory doesn't carry across chats here (each worktree looks like a new
  project to it), so a new chat's system prompt gets the standing instructions and the project's memory. Claude adds
  facts with `remember` and consolidates with `rewrite_project_memory`. A resumed chat keeps the prompt it began with.
  With an app, `memory.sync {developer, projects}` brings both, they're held in RAM only, and what Claude adds goes
  back in the hello's `updates` as `{kind: memory, project, text}`, with `share` (the line added) unless the fact is
  only true here, until the app answers `updates.ack {ids}`.
* **Retros** (with an app). `session.retro {sessionId, preferences, notes, cleanup?, model?, effort?, permissionMode?}`
  starts a chat that reviews a finished one, in a scratch folder (`retros/<id>/`), with its own prompt and tools
  (`retro.ts`); what it finds goes to the app the same way, as `note`, `preferences` and `memory` updates.

### What a chat's summary says

| Field | Source |
| --- | --- |
| `state` — idle / running / requires_action / stopped | SDK `session_state_changed` |
| `phase` — working, writing_code, waiting_ci, babysitting_review, idle, blocked, needs_cleanup, done, planning, other | `working` from the worker as each message goes in; then Claude's `report_status` tool; a turn that ends without a report becomes `idle`, or `done` ("Done, ready for retro") when every PR is merged or the turn started from `needs_cleanup`/`done` (an idle report then counts as `done` too); fallback: derived from tool calls (Edit/Write → writing_code, `gh pr checks`/`gh run watch` → waiting_ci, review-comment fetches → babysitting_review) |
| `statusLine` — one short line | `report_status` |
| `ticket` — e.g. `ENG-123`, title, state, url | `report_ticket`; fallback: parsed from the branch name |
| `subagents[]` — description (first line) + short live summary, `kind` agent or command (a command Claude left running in the background) | SDK `task_started` / `task_progress` (`agentProgressSummaries: true`) / `task_updated` / `task_notification` |
| `links[]` — dashboard, plan, slack, doc, pr, stack, web, artifact, other | `post_link`, removed with `unpin_link` or the chip's *Unpin*; PRs opened with `gh pr create` are pinned automatically |
| PR state on PR links — ready, open, pending, blocked, draft, merged, closed | worker runs `gh pr view` when the link appears and every minute; all PRs merged → phase `needs_cleanup` |

### Tools every chat has (in-process MCP server `harness`)

* `report_status(phase, status_line)` — call on every phase change.
* `report_ticket(id, title?, state?, url?)` — the issue being worked on, and its state.
* `post_link(kind, title, url, prs?, icon?, colour?)` — anything the user should be able to open from the sidebar:
  a running dashboard, a plan, a Slack thread, a claude.ai artifact, a PR, a web page… A `stack` lists its PRs
  in `prs` (bottom first); the worker checks each one like a PR pin and sums them up as the stack's state
  (merged, conflicting, blocked, draft, pending, ready, open, closed). Kind `other` picks an `icon` (link, globe,
  doc, plan, chart, terminal, bug, bolt, star, flag, book, key) and optionally a `colour` (grey, blue, green,
  yellow, orange, red, purple, pink, teal). A PR opened with `gh pr create` isn't pinned on its own when a
  stack already has it.
* `unpin_link(url)` — remove a pin that's no longer useful (a PR closed or folded into another, a stopped
  preview). An unknown URL is an error that lists what is pinned.
* `reply(id, message)` — answer a message from a key (`<message from=… reply-id=…>`): the only thing of the
  chat the sender sees. A chat may answer the same message more than once.
* `remember`, `rewrite_project_memory`: see Memory above.

Each chat also gets one MCP server per machine it can reach: this one over loopback, and with an app the others at
their tailnet address, all with the machine key and the chat's id, title, machine and project in headers. The
harness's own tools and all of theirs are pre-approved (`allowedTools`), so no permission mode refuses them.

## The manager

One chat with `SessionSummary.manager`, in no project (`caretaker.ts`). `config.json` has `manager {on, model, effort,
folder, deadline}` (defaults: `claude-opus-5-6`, `xhigh`, the home folder, 10 minutes); `manager.set` changes it,
`manager.restart` starts it again, and `WorkerInfo.manager` says how it is. Closing the chat turns it off.

* **What it may do.** It runs in `auto`, with allow rules for package managers, moving and copying, looking at and ending
  processes (`MANAGER_ALLOWED`), which skip Claude Code's check, and with `autoMode` text that tells the check what the
  session is for. `curl … | sh`, deleting and everything else go through the check. Its MCP server `machine` adds
  `machine_status` and `stop_chat`, which work without the stuck chat's help.
* **Who may write to it.** The machine key (so every chat here), and issued keys with `ask` and `any_mode` that aren't
  limited to some chats; the others don't see it. In the MCP it's also called `manager`. `close_chat` refuses it.
* **The watcher** (`watcher.ts`) ticks every 30 s. Stopped: start it. Running: ask Claude Code something that takes no
  model. No answer to that, or a turn that shows no sign of life, for longer than the deadline: restart it, and go on
  with the interrupted message once; if that hangs too, whoever waits is told it failed. After several starts that lead
  nowhere it gets a new chat. Waiting for a person is not silence.

## Load

* Chats' processes run at nice 10 with `oom_score_adj` 800; the worker and the manager don't. The systemd unit has
  `OOMPolicy=continue`: by default, one process killed for memory ends the whole service. `service restart` adds it to
  units written before.
* **The memory guard** (`guard.ts`, Linux; a Mac swaps in time). Near the end of its memory Linux stops nothing for
  minutes, while every program reads its own code back from disk over and over, this one too. So every half second: below
  10% free (at most 2 GB), idle chats are stopped one by one, longest quiet first. Below 5% (at least 150 MB, at most
  1 GB) with swap used up: all idle chats, or, when one process has more than a fifth of the memory or nothing is idle,
  the biggest process of any chat is killed, with a note in the chat. Programs that aren't a chat's are never touched.
  A container's own limit counts.

## Allowing what was refused

Claude Code's `PermissionDenied` hook reports a step its check refused; it's kept on the summary as `refused[] {id, at,
toolName, input, reason?}`. A refused step counts as the same when the tool and its input are, apart from the
description.

* `refusal.answer {sessionId, refusalId, allow}`: allowed, a `PreToolUse` hook lets exactly that through once, and Claude
  is told to do it again. Dismissed, it's dropped.
* After a person writes to the chat, the refused steps change from "refused" to "ask" for their next attempt: Claude
  Code then prompts, wherever people are (`permission.request`, `approve`, the Claude app). What other agents write never
  does that, and no MCP tool answers refusals. The command line answers only on a terminal, and not from inside a chat.
* **Phone** (`phone.set {on}`, `WorkerInfo.phone {on, problem?}`): turns on Claude Code's Remote Control in each running
  chat, with a request the SDK doesn't document (`enableRemoteControl`). `phoneUrl` on the summary is its address there.
  What's typed there is seen through the `UserPromptSubmit` hook and logged as the person's message. `problem` is what
  Claude Code said when it couldn't.
* `session.lend {sessionId, pid}` stops a chat's Claude Code while a terminal has it (`chat open`); messages wait meanwhile.

## The MCP

The way into a machine's chats for anything but an attached app: agents and people with a key, and the chats
themselves. Streamable HTTP, stateless, `POST /mcp` with `Authorization: Bearer <key>`, on loopback and on the machine's Tailscale addresses (100.64.0.0/10, fd7a:115c:a1e0::/48; checked
again every minute), port 47217 (`HARNESS_PEER_PORT`); `WorkerInfo.peer` says where on the tailnet. Machines never
call each other: a chat that works with another machine's chats is that machine's MCP client.

Tools, each behind a capability of the key: `list_chats(project?)` and `describe_chat(chat)` (see: the machine's
platform and projects; each chat's status, ticket, PRs with their state, branch and last activity; the card links
the ticket and PRs, and lists the other pins only for keys that may read),
`send_message(chat, message, now?, wait_seconds?)` and `get_reply(id, wait_seconds?)` (ask), `read_chat(chat,
last?)` (read), `start_chat(project, message, title?, branch?, base?, in_project_folder?, model?, effort?,
permission_mode?, wait_seconds?)` (start), `update_chat` and `interrupt_chat(chat)` (change), `close_chat(chat,
delete_branch?)` (close), `add_project(name, create?, git?)` (manage),
`answer_request(chat, request?, allow?, answers?, message?, wait_seconds?)` (any_mode, for keys
issued on the machine). Without `any_mode`, chats a key starts or changes run in default, acceptEdits or plan. A key's tool list holds only what it may use.

A key may be limited to some chats (`AccessKey.chats`; absent, it reaches every chat): every tool then sees only
those and the chats granted to it (`SessionSummary.grantedTo`). A key with `manage` and `folders` may start chats
in projects inside those folders (even without `start`), and `add_project` makes a repository there a project,
creating an empty one (`git init`, one empty commit on `main`) with `create`; names are relative to the folders,
never `..`, `/` or `~`. A chat a key starts is granted to that key; a chat started by a chat that a `manage` key
reaches is granted to every such key, so a manager chat's helpers stay its key's. A key's messages to a chat
granted to it carry `owner`, and the chat treats them as its task, not as a colleague's request. Chats started
through the MCP take `access.sync`'s `spawnDefaults` (permission mode, model, effort; Settings; or `remote-harness defaults`) unless the
call names them; the owner's pick for the mode applies even without `any_mode`. A chat is found by id or an unambiguous first 6+ characters.

The machine key (every capability) is what chats use; with it the `x-vovka-chat`, `-title`, `-machine` and
`-project` headers say which chat is calling, and its messages carry that chat as `from`; answers come back as
messages it gets. A key's message instead waits for the chat's `reply`, up to `wait_seconds` (default 120, at
most 600); `get_reply` picks up later answers. Waiting messages are kept in memory for a day.

`tunnel.set {on}` → `{url?}` opens or closes a public tunnel to the MCP with Tailscale Funnel (`tailscale funnel
--bg --set-path=/mcp`; on Linux, `sudo -n` if Tailscale refuses the user), on the first of 443, 8443 and 10000 with
nothing on it or already public: never a port that serves something to the tailnet only, as Funnel would open all
of it. Tailscale keeps the tunnel, so nothing is stored: the worker reads `funnel status` at start and on each
`access.sync`, finds one started by hand too, and says so in `WorkerInfo.tunnel` (`{}` when closed; absent on older
workers). Requests through it (Tailscale's `Tailscale-Funnel-Request`, or any `X-Forwarded-*`) may use issued keys
only, never the machine key. The app copies a tunnel's address and a key as `URL:` and `Token:` lines.

**What a waiting key hears.** `start_chat`, `send_message`, `get_reply` and `answer_request` wait for the chat's
`reply`. They stop waiting early when the turn that message started ends without one: with what went wrong if it
failed (Claude not signed in, the chat stopped), else with Claude's last words for a key that may `read`, or just that
there was no answer. And when the chat asks permission or a question, a key issued on this machine with `any_mode` is
told what for and answers with `answer_request`; it could have let the chat run in any mode anyway. Any other key goes
on waiting, and hears at the end that someone has to allow something.

**Keys** are 256 random bits, kept as SHA-256. Those issued here are in `keys.json`, which the service reads again
whenever it changes, so adding and removing them needs no restart. A key with every capability issued here speaks for
the machine's owner: chats take what it asks as their task.

**With an app.** The app makes the machine key once and issues the other keys (a name, a random key, ticked
capabilities). It sends every machine `access.sync`
when it connects and whenever a key or an address changes; the worker keeps it in `~/.agent-harness/access.json`
(mode 600; issued keys as SHA-256 only), so it all works while the app is closed. A chat closed through the MCP
is archived by the app when it hears `session.removed`: it replays the closed chat's log first, as its
transcript may not be loaded.

## The socket

Newline-delimited JSON on `~/.agent-harness/worker.sock`. Source of truth: `src/protocol.ts`; Vovka
mirrors it in Rust.

* Worker → client: `{type:"hello", worker}` first on every connection and again whenever `WorkerInfo` changes
  (projects, Claude login); `{type:"event", event}`; `{type:"result", requestId, ok, data?|error?}`;
  `{type:"pong"}` for each ping.
* Client → worker: `{type:"command", requestId, command}`, `{type:"ping"}` (on connect, then every 30 s).
* A stuck worker (one whose event loop is blocked still accepts connections) is caught two ways: no hello
  within 20 s of `attach` starting, or no data at all for 75 s from a worker that has answered pings. Any bytes
  count, not only whole frames: a big replay on a slow link can take minutes, and pongs queue behind it. The client
  reports `NotResponding` and runs `service ensure` once, which restarts a worker that doesn't say hello.
* Events: `session.upsert` (full `SessionSummary`), `session.removed`, `session.message`
  (`{sessionId, entry:{seq, at, message}}`, the raw SDK message), `permission.request`, `permission.resolved`.
* Catch-up: `session.replay {sessionId, sinceSeq}`. After every reconnect the client lists sessions again and
  replays each transcript it holds from its last `seq`, so nothing is lost while the laptop was away.
* The event log keeps what the client draws. Claude Code's `commands_changed` (its whole command and skill list,
  tens of KB, re-sent often) isn't logged, and replays skip the ones older workers logged.
* `WorkerInfo` carries `version` (hash of the installed bundle, `dev` from source), `platform`, `claude`
  (installed / logged in / version / subscription), `service` and `projects`.

Commands: `sessions.list`, `projects.list`, `projects.add {name, repoPath, base?, permissionMode?,
plain?}` (`plain`: a folder that isn't a repository is fine, made if missing),
`projects.remove {name}`, `fs.list {path?, hidden?}` → folders with `repo` (has its own `.git`) and branch,
`repos.find {root?, depth?}` → `{repos, skipped, stopped?}`, `claude.login.start` → `{url}`,
`claude.login.finish {code}` → `{claude}`, `session.create {project, prompt, branch?, base?, inProjectFolder?, model?,
permissionMode?}`, `session.send {sessionId, text, now?}` → `{queued?}`, `session.sendNow {sessionId, messageId}`,
`session.unqueue {sessionId, messageId}`, `session.configure {sessionId, permissionMode?, model?, effort?}`
(empty model or effort: back to the default), `session.retro {sessionId, preferences, notes, cleanup?:
{deleteBranch}}` → `{session}`, `updates.ack {ids}`, `memory.get {project?}` → `{developer, project?}`,
`memory.set {scope: developer|project, project?, text}`,
`session.rename {sessionId, title}`, `session.unlink {sessionId, url}` (unpin a link), `session.commands {sessionId}` → `{commands}` (Claude Code's slash
commands in that session, each `{name, description, argumentHint?, aliases?, kind: claude|skill}`), `usage.get
{sessionId?}` → `{usage}` (the login's plan windows, extra-usage credits and the chat's cost), `session.interrupt`,
`session.stop`, `session.cleanup {sessionId, deleteBranch?}`, `session.replay`, `permission.respond
{sessionId, requestId, allow, message?, answers?}`.

`worker.info` → `{worker}` (name, platform, projects, Claude login; for other machines' chats), `session.read
{sessionId, last?}` → `{text}` (the last exchanges as plain text: who wrote, Claude's replies, tools by name),
`access.sync {machineKey, self:{id,name}, peers:[{id, name, address?:{port, addresses}}], keys:[{id, name,
hash, caps}]}`. `session.create` and `session.send` take `from: {chat?, title, machine?, project?, replyId?}`
when the MCP sends them: from another chat (`chat` set), Claude gets the text wrapped in `<message from-chat=…>`
with the server and chat to answer to; from a key (no `chat`, `title` is the key's name), wrapped in `<message
from=… reply-id=…>`, to answer with `reply`. The logged user message and the queued message carry `from`, and a
created chat records it as `startedBy`. `session.replay` also answers for a closed chat while its log is on disk.

Folder reads (`fs.list`, `repos.find`) run in a child process (`harness-worker scan …`) that is killed after
10 s / 20 s, so a slow disk, a dead mount or a macOS permission prompt nobody can answer never stalls the
worker. A search looks through at most 20,000 folders and reports at most 300 repositories, skips build and
package folders, and on macOS doesn't enter the permission-guarded home folders (Desktop, Documents,
Downloads, …) unless it starts inside one.

## Files

State lives in `~/.agent-harness/`: `bin/harness-worker.js`, `config.json`, `sessions.json`,
`events/<sessionId>.jsonl`, `worktrees/<project>/<branch>`, `keys.json`, `env`, `instructions.md`, `memory/`,
`access.json` (from an app), `worker.sock`, `worker.pid`, `worker.log`. Only its user can open the folder.

## Known limits

* Chats started here show up on claude.ai and in the Claude app only while they run and with `phone on`.
* The memory guard doesn't cover macOS, and can't help when something other than a chat takes the memory.
* Messages waiting for an answer are kept in memory: after a restart, `get_reply` doesn't know them. The chat does.
* A chat in a plain folder shares it with the others there: nothing keeps two of them from changing the same file.
* Claude Code won't run in `bypassPermissions` as root; `auto` works.
* macOS machines reached only over SSH (nobody logged in at the screen) run the service in the `user/` launchd domain,
  where Claude may not be able to read its keychain login; an API key or `claude setup-token` avoids that.
