# Changelog

## 0.1.1

- Install on another machine from your own computer: give the installer its SSH address. Everything is downloaded to
  your computer and copied over, so the machine doesn't need access to GitHub.
- Installing where it's installed already only updates it: no questions again, and nothing at all when it's the newest
  version. It asks before stopping chats that are working.
- The installer leaves a machine that Vovka looks after to Vovka, rather than replace the version it put there.

## 0.1.0

The first version on its own. It was the part of Vovka, a desktop app for running Claude Code on many machines, that
runs on each machine; Vovka now includes it from here.

New for use without the app:

- One command installs it and walks you through: Claude Code, signing in, how agents reach the machine, and a key.
- `remote-harness key`: keys issued on the machine itself.
- Permission prompts and Claude's questions reach the agent that's waiting, which answers them with `answer_request`.
- A turn that ends without an answer, or fails, says so at once instead of leaving the caller waiting.
- Projects can be plain folders, for work that isn't code.
- `remote-harness manager on`: a chat that's always there for the machine itself, to install software, move things and
  stop what's stuck. A watcher restarts it when it stops answering. Its model, effort, folder and deadline are settings.
- `remote-harness approve`: steps Claude's own permission check refused wait for a person, who can allow each once.
- `remote-harness phone on`: running chats are in the Claude app too, to read, write to and allow steps from.
- `remote-harness chat open`: carry on with a chat in Claude Code in a terminal.
- A machine with too many chats keeps answering: they run at a lower priority, and on Linux the harness frees memory
  before it runs out. One chat using too much no longer takes the service down with it.
- Memory and standing instructions are kept in files on the machine.
