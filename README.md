# remote-harness

Runs Claude Code on a remote machine as a service, and lets your agents use it over MCP.

Put it on a VPS, a spare Mac or a box under the desk. An agent anywhere (Claude Code, or anything that speaks MCP)
can then start Claude Code sessions there, talk to them, answer their questions and read their results. The work
carries on when your laptop is closed.

```
 your agent ── MCP over https, with a key ──▶ remote-harness ── runs ──▶ Claude Code chats
 (anywhere)                                   (a service on the machine)  (files, commands, git there)
```

## Install

There are two ways. Both end with the same thing, and both can be run again later to update it.

| | Run it on | The remote machine needs |
| --- | --- | --- |
| [1. On the remote machine](#1-on-the-remote-machine) | the remote machine | to reach github.com (no account: this repository is public) |
| [2. From your own computer](#2-from-your-own-computer) | your Mac or Linux computer | to accept SSH logins; it needs no access to github.com |

### 1. On the remote machine

Log in as the user the work should run as (root is fine on a VPS of its own), then:

```sh
curl -fsSL https://github.com/Snivik/remote-harness/releases/latest/download/install.sh | sh
```

### 2. From your own computer

For a machine you can `ssh` into. Put its address at the end:

```sh
curl -fsSL https://github.com/Snivik/remote-harness/releases/latest/download/install.sh | sh -s -- root@my-vps
```

This downloads everything to your computer, copies it over with `scp`, and installs it there with `ssh`. The address is
what you'd give to `ssh`: `user@host`, `user@host:port`, or a name from `~/.ssh/config`. The work runs as that user.
`ssh` asks for a password at most once. To update a machine without access to GitHub, run the same command again.

### What happens next

It asks four things, in your terminal, and does the rest:

1. **How much chats may do without asking.** Work on their own, or ask your agent first.
2. **How to sign Claude in.** With a link you open on any device, or an API key.
3. **Where your agents connect from.** Anywhere (a public https address through [Tailscale](https://tailscale.com),
   which it installs), your own Tailscale network, or only this machine.
4. **A name for the first key.**

At the end it shows the command that connects your agent, with the key in it:

```sh
claude mcp add --transport http --scope user my-vps https://my-vps.tail1234.ts.net/mcp --header "Authorization: Bearer rh_…"
```

Any other MCP client needs the same two things: the URL, and `Authorization: Bearer <key>` as a header. As settings:

```json
{ "mcpServers": { "my-vps": { "type": "http", "url": "https://…/mcp", "headers": { "Authorization": "Bearer rh_…" } } } }
```

The remote machine needs Linux (x64 or arm64; Ubuntu, Debian, Fedora, Arch, Alpine…) or macOS, about 1 GB of memory, and
the internet: Claude Code and Tailscale come from their own sites. If something goes wrong, `remote-harness setup` carries on from
where it stopped.

**On a machine that has it already**, either command updates it, and keeps its chats, keys and settings. With the
newest version there, it does nothing. If chats are working, it asks first: an update stops what they're doing, and each
goes on where it was with its next message. A machine that an app such as Vovka looks after is left to that app.

> **A key is as good as a login.** Whoever has it can have Claude run commands on the machine as the user it runs as.
> Give each agent its own, use `--can` to limit what it may do, and `remote-harness key remove NAME` when it's done.

### Installing it without a terminal

For an agent or a script. With no terminal, setup asks nothing, does what it can, and ends with a list of what a person has
to do, usually opening two links. Every step can be repeated.

```sh
# 1. Install. It prints a Tailscale link for a person to open, unless the machine is on Tailscale already.
curl -fsSL https://github.com/Snivik/remote-harness/releases/latest/download/install.sh | sh -s -- root@HOST --yes --public

# 2. Sign Claude in: this prints a link; the page behind it gives a code.
ssh root@HOST remote-harness login
ssh root@HOST remote-harness login --code CODE
#    or, with an API key: … | ssh root@HOST remote-harness login --api-key

# 3. Once the Tailscale link has been opened: the public address, and the key (shown only once).
ssh root@HOST remote-harness setup --yes --public
```

The first time, Tailscale may also want a public address allowed for the account; step 3 then prints a link for that,
and is run again after. `remote-harness` shows what's still missing. `remote-harness key add NAME --json` makes a key
as `{"name", "url", "token", "reach"}`.

## What your agent gets

| Tool | What it does |
| --- | --- |
| `list_chats`, `describe_chat` | The machine's projects, and each chat: what it's doing, its branch, its pull requests |
| `start_chat` | Start a Claude Code session in a project, with a first message, and wait for its answer |
| `send_message`, `get_reply` | Write to a chat and wait for the answer; pick up one that took longer |
| `answer_request` | Allow or refuse what a chat asks permission for, or answer its question |
| `read_chat` | What a chat has been doing, message by message |
| `update_chat`, `interrupt_chat`, `close_chat` | Change its mode, model or effort; stop its turn; close it |
| `add_project` | Make a folder a project, or create a new one |

A chat keeps its context between messages, and comes back after a restart.

## Projects

A project is a folder chats work in. Setup makes one, `~/workspace`.

```sh
remote-harness project add notes                       # a plain folder, ~/workspace/notes
remote-harness project add api ~/code/api --base main  # a git repository
```

In a **git repository** each chat gets its own branch in its own worktree, so many can work at once. In a **plain
folder** chats work right there, together: good for research, documents, data, running the machine.

`~/.agent-harness/instructions.md` is read by every chat, for how you want things done. What Claude learns about a
project goes in `~/.agent-harness/memory/<project>.md`. New chats start with both.

## A manager for the machine

```sh
remote-harness manager on
```

This turns on one more chat, always there and working in your home folder, for the machine itself: installing software,
moving things around, finding out what eats the memory, stopping chats that are stuck. Agents write to it as chat
`manager`; the machine's other chats know to ask it too. Claude's permission rules let it do that kind of work without
asking; anything else goes through Claude's usual check.

A watcher, plain code rather than Claude, looks at it every half minute. When it has stopped, it's started again; when it
has been silent for 10 minutes in the middle of something, or doesn't respond, it's restarted (the chat, not the
machine) and carries on where it was.

```sh
remote-harness manager on --model claude-opus-5-6 --effort xhigh --folder ~ --deadline 10   # the defaults
remote-harness manager                # how it's doing
```

The same options go with `setup` and `serve`, as `--manager --manager-model …`. Only the machine's own chats and keys
that may do everything can write to it.

## When Claude refuses to do something

In `auto` mode a check of Claude's own decides what may run, and it refuses some things even when you want them. A
refused step waits for you, and only you: no agent and no chat can allow it.

- **On the machine**, over SSH: `remote-harness approve` shows what was refused and what chats ask permission for.
  Allowing a step runs exactly that, once.
- **On your phone**: `remote-harness phone on` puts every running chat in the Claude app, under Code, and on
  claude.ai/code. Tell the chat to go ahead; when it tries again, you get Allow and Deny. This needs Claude signed in
  with a Claude account (not an API key), and on Team and Enterprise plans an owner has to allow Remote Control. Whoever
  can use that account can then use these chats.
- **In Claude Code itself**: `remote-harness chat open ID` carries on with a chat in your terminal and hands it back
  when you leave.
- **In Vovka**, on the chat.

## Day to day

```sh
remote-harness                    # how it's doing: address, keys, projects, what's missing
remote-harness chats              # what the chats are doing
remote-harness key add ci-bot --can see,ask
remote-harness tunnel off         # close the public address; the rest carries on
remote-harness defaults --mode acceptEdits --model opus --effort high
remote-harness update             # the newest version, and the newest Claude Code
remote-harness uninstall          # your files, chats and keys stay
```

`remote-harness help` lists everything.

## How it keeps to itself

- It listens on the machine itself and on its Tailscale address only, never on the open network. The public address
  is a [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) to `/mcp` and nothing else.
- Every request needs a key. Keys are 256 random bits, kept only as hashes, and stop working the moment they're removed.
- Claude's own sign-in stays with Claude Code. An API key given to setup is in `~/.agent-harness/env`, readable only
  by that user.
- Chats run at a lower priority than the harness, so it answers when they keep every CPU busy. On Linux, just before
  memory runs out, chats with nothing to do let go of theirs (they carry on with their next message), and if that isn't
  enough, the one process of a chat that takes the most is ended, and the chat is told.
- With a Claude subscription, use follows that subscription's terms. To serve other people, use an API key.

## With Vovka

Vovka is a desktop app that shows and drives the chats of many such
machines over SSH. It includes this program and installs it by itself. The two work together: keys made here keep
working on a machine Vovka looks after.

## Working on it

```sh
bun install
bun run typecheck && bun run test
scripts/build.sh                  # dist/: the program and its installer
```

To try the installer from a build: `REMOTE_HARNESS_URL=file://$PWD/dist sh dist/install.sh root@HOST`. [docs/SPEC.md](docs/SPEC.md)
describes the inside: chats, the MCP, and the socket protocol apps use. A release is a tag: set the version in
`package.json`, add its section to `CHANGELOG.md`, commit, then `git tag v0.1.2 && git push origin main v0.1.2`.
