import type { Command, Link, ManagerSettings, ManagerStatus, ModelOption, PhoneStatus, PrStatus, PermissionRequest, ProjectInfo, SessionSummary, WorkerEvent, WorkerInfo } from "./protocol";
import { hostname } from "node:os";
import { addProject, MANAGER_DEFAULTS, paths, readJson, saveConfig, writeJson, type WorkerConfig } from "./config";
import { MANAGER_ALLOWED, machineServer, managerBrief, managerPermissions } from "./caretaker";
import { Guard, GUARD_EVERY } from "./guard";
import { byChat, end, linuxMemory, processes } from "./processes";
import { EVERY, Watcher } from "./watcher";
import { assertRepo, createWorktree, currentBranch, defaultBranch, removeWorktree, slugify } from "./git";
import { fetchPr, stackSummary } from "./github";
import { claudeStatus, loginFinish, loginStart, WORKER_VERSION } from "./machine";
import { findRepos, isRepo, listFolder } from "./scan";
import { legacyProjectMemory, memoryPrompt, projectMemory, remember, setProjectMemory, syncMemory, usePreferences, watchMemory } from "./memory";
import { ackUpdates, loadBrief, loadContext, makeRetroDir, pushUpdate, removeRetroDir, retroBrief, retroPrompt, retroServer, saveBrief, saveContext, updates } from "./retro";
import * as service from "./service";
import { mkdirSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ClaudeStatus } from "./protocol";
import { endedSubagents, listModels, machineUsage, projectCommands, Session } from "./session";
import { noteRateLimit, toUsage, usageFromEvents, type RateLimits } from "./usage";
import { chatServers, selfName, startAccess, startAccessServer, syncAccess } from "./access";
import { refreshTunnel, setTunnel, tunnel } from "./tunnel";
import { mcpRespond, Replies } from "./mcp";
import { digest } from "./digest";
import { EventLog } from "./eventlog";

type Listener = (event: WorkerEvent) => void;

export class Manager {
  private sessions = new Map<string, Session>();
  private listeners = new Set<Listener>();
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor(public cfg: WorkerConfig) {
    const saved = readJson<SessionSummary[]>(paths.sessions, []);
    for (const summary of saved) {
      // Nothing survives a worker restart; sessions resume on their next message.
      const restored: SessionSummary = { ...summary, state: "stopped", pendingPermissions: 0, phoneUrl: undefined, subagents: endedSubagents(summary.subagents), workerId: cfg.workerId };
      this.sessions.set(summary.id, this.makeSession(restored));
    }
    // What Claude adds to a project's memory goes to the app with the next hello.
    watchMemory(() => this.infoChanged());
    // The model picker needs the list before any session runs; Claude Code updates can change it, so ask anew.
    void listModels()
      .then(this.setModels)
      .catch((e) => console.error(`couldn't list Claude's models: ${e}`));
  }

  private claude: ClaudeStatus = claudeStatus();
  private models: ModelOption[] = readJson<ModelOption[]>(paths.models, []);
  /** What rate-limit events from any session said about the login's plan windows. */
  private rateLimits: RateLimits = new Map();
  /** The machine's plan usage, asked of a Claude Code started just for that: kept a little, asked once at a time. */
  private machineUsage?: { at: number; result: Promise<Awaited<ReturnType<typeof machineUsage>>> };
  private infoListeners = new Set<() => void>();

  info(): WorkerInfo {
    return {
      id: this.cfg.workerId,
      name: this.cfg.name,
      hostname: hostname(),
      projects: this.cfg.projects,
      version: WORKER_VERSION,
      platform: `${process.platform}-${process.arch}`,
      claude: this.claude,
      service: service.underService(),
      models: this.models,
      updates: updates(),
      ...(this.peers?.address() ? { peer: this.peers.address() } : {}),
      manager: this.managerStatus(),
      phone: this.phone(),
      tunnel: tunnel(),
    };
  }

  private phoneProblem?: string;
  private phone = (): PhoneStatus => ({ on: this.cfg.phone ?? false, ...(this.cfg.phone && this.phoneProblem ? { problem: this.phoneProblem } : {}) });

  /** Every running chat in the Claude app too, or none; ones that start later follow. */
  private async setPhone(on: boolean): Promise<PhoneStatus> {
    this.cfg.phone = on;
    this.phoneProblem = undefined;
    saveConfig(this.cfg);
    await Promise.race([Promise.all([...this.sessions.values()].map((s) => s.setPhone(on))), Bun.sleep(20_000)]);
    this.infoChanged();
    return this.phone();
  }

  // ---------------------------------------------------------------- the machine's manager

  private restarts: ManagerStatus["restarts"] = [];
  private watcher = new Watcher({
    target: () => this.caretaker()?.vitals(),
    restart: (why, failures) => this.restartManager(why, failures),
    deadline: () => (this.cfg.manager?.deadlineMinutes ?? MANAGER_DEFAULTS.deadlineMinutes) * 60_000,
  });
  private watching?: ReturnType<typeof setInterval>;

  /** The manager's chat, while it's on. */
  private caretaker(): Session | undefined {
    return this.cfg.manager?.on ? [...this.sessions.values()].find((s) => s.summary.manager) : undefined;
  }

  private managerStatus(): ManagerStatus {
    const chat = this.caretaker()?.summary.id;
    return { ...MANAGER_DEFAULTS, ...this.cfg.manager, ...(chat ? { chat } : {}), restarts: this.restarts };
  }

  /** Bring the manager up when it's on, and keep it up. Called once the worker serves its MCP. */
  startManager() {
    if (this.cfg.manager?.on) (this.caretaker() ?? this.newManagerChat()).wake();
    // Turned off while the worker wasn't running.
    else for (const s of this.sessions.values()) if (s.summary.manager) void this.removeManagerChat(s);
    this.watcher.reset();
    this.watching ??= setInterval(() => void this.watcher.tick().catch((e) => console.error(`the manager's watcher: ${e}`)), EVERY);
  }

  /** Each running chat's Claude Code: chat id → process id. */
  private claudes = () => new Map([...this.sessions.values()].flatMap((s) => (s.pid ? [[s.summary.id, s.pid] as const] : [])));

  private guarding?: ReturnType<typeof setInterval>;
  /** Keep the chats from using up the machine's memory (guard.ts). A Mac swaps in time by itself. */
  startGuard() {
    if (process.platform !== "linux") return;
    const minute = 60_000;
    const guard = new Guard({
      memory: linuxMemory,
      idle: () =>
        [...this.sessions.values()]
          .map((s) => ({ id: s.summary.id, since: s.idleSince() }))
          .filter((s) => s.since !== undefined && Date.now() - s.since > minute / 2)
          .sort((a, b) => a.since! - b.since!)
          .map((s) => s.id),
      release: (chat) => {
        console.error(`${new Date().toISOString()} memory is low: stopping the idle chat ${chat}`);
        this.session(chat).stop();
      },
      chats: async () => byChat(await processes(), this.claudes()),
      kill: (chat, p, why) => {
        const what = p.command.length > 120 ? `${p.command.slice(0, 120)}…` : p.command;
        console.error(`${new Date().toISOString()} ending process ${p.pid} of chat ${chat} (${what}): ${why}`);
        try {
          process.kill(p.pid, "SIGKILL");
        } catch {
          return; // it just ended
        }
        const s = this.sessions.get(chat);
        if (s?.pid === p.pid) s.stop(`The chat was stopped: ${why}.`);
        else s?.note(`The harness ended \`${what}\`: ${why}.`);
      },
    });
    this.guarding ??= setInterval(() => void guard.tick().catch((e) => console.error(`the memory guard: ${e}`)), GUARD_EVERY);
  }

  private newManagerChat(): Session {
    const m = this.cfg.manager!;
    const now = new Date().toISOString();
    const summary: SessionSummary = {
      id: crypto.randomUUID(),
      workerId: this.cfg.workerId,
      project: "manager",
      title: "Manager",
      branch: "",
      worktreePath: m.folder,
      state: "idle",
      phase: "idle",
      phaseSource: "inferred",
      subagents: [],
      links: [],
      pendingPermissions: 0,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      permissionMode: "auto",
      model: m.model,
      effort: m.effort,
      inProjectFolder: true,
      manager: true,
    };
    const session = this.makeSession(summary);
    this.sessions.set(summary.id, session);
    session.update({});
    return session;
  }

  /** Take a manager chat away; its log stays on disk. */
  private async removeManagerChat(s: Session) {
    this.sessions.delete(s.summary.id);
    const started = await this.startedBy(s);
    s.stop("The manager was turned off.");
    await end(started);
    this.emit({ type: "session.removed", sessionId: s.summary.id });
    this.scheduleSave();
  }

  /** A chat's Claude Code and everything it started, by process id. */
  private async startedBy(s: Session): Promise<number[]> {
    if (!s.pid) return [];
    return (byChat(await processes(), new Map([[s.summary.id, s.pid]])).get(s.summary.id) ?? []).map((p) => p.pid);
  }

  private async restartManager(why: string, failures: number) {
    const s = this.caretaker();
    if (!s) return;
    console.error(`${new Date().toISOString()} restarting the manager: ${why}`);
    this.restarts = [...this.restarts, { at: new Date().toISOString(), why }].slice(-10);
    // Its conversation may be what's broken (it can't be opened any more): after a few tries, begin a new one.
    if (failures === 4) {
      await this.removeManagerChat(s);
      this.newManagerChat().wake();
    } else {
      const started = await this.startedBy(s);
      await s.revive(`The manager was restarted: ${why}.`, async () => void (await end(started)));
    }
    this.infoChanged();
  }

  private async setManager(change: Partial<ManagerSettings>): Promise<ManagerStatus> {
    const was = { ...MANAGER_DEFAULTS, ...this.cfg.manager };
    const next = { ...was, ...change };
    next.folder = resolve(next.folder.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
    if (!statSync(next.folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There's no folder ${next.folder}`);
    const now = this.caretaker();
    this.cfg.manager = next;
    saveConfig(this.cfg);
    if (now && (!next.on || next.folder !== was.folder)) await this.removeManagerChat(now);
    if (next.on) {
      const chat = this.caretaker() ?? this.newManagerChat();
      if (chat === now && (next.model !== was.model || next.effort !== was.effort)) await chat.configure({ model: next.model, effort: next.effort });
      chat.wake();
    }
    this.watcher.reset();
    this.infoChanged();
    return this.managerStatus();
  }

  private peers?: ReturnType<typeof startAccessServer>;
  /** Messages from keys waiting for their chat's `reply`. */
  private replies = new Replies();

  /** Serve this machine's MCP: on loopback for its own chats, on its tailnet addresses for the rest. */
  listenForPeers() {
    startAccess(this.cfg.name);
    this.peers = startAccessServer(
      (req, caller) =>
        mcpRespond(req, caller, {
          handle: (command) => this.handle(command),
          machineName: () => selfName(this.cfg.name),
          replies: this.replies,
        }),
      () => this.infoChanged(),
    );
    this.lookForTunnel();
  }

  /** Someone may have opened or closed the tunnel with Tailscale itself: look, without holding anything up. */
  private lookForTunnel() {
    void refreshTunnel().then((changed) => changed && this.infoChanged());
  }

  /** Called when what `info()` returns changes (projects, Claude login), so connected clients get a fresh hello. */
  onInfoChanged(listener: () => void) {
    this.infoListeners.add(listener);
  }
  private infoChanged() {
    for (const l of this.infoListeners) l();
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit = (event: WorkerEvent) => {
    for (const l of this.listeners) l(event);
    // Whoever waits for this chat's answer may be the one to ask.
    if (event.type === "permission.request") this.replies.nudge(event.request.sessionId);
    // A PR link we haven't checked yet: check it now rather than waiting for the next poll.
    const unchecked = (l: Link) =>
      (l.kind === "pr" && !l.pr && !this.prMisses.has(l.url)) || !!l.stack?.prs.some((p) => !p.pr && !this.prMisses.has(p.url));
    if (event.type === "session.upsert" && event.session.links.some(unchecked)) {
      const session = this.sessions.get(event.session.id);
      if (session) void this.refreshPrs([session]);
    }
  };

  // ---------------------------------------------------------------- PR status

  private prPoll = setInterval(() => void this.refreshPrs([...this.sessions.values()]), 60_000);
  private prInFlight = new Set<string>();
  /** URLs gh couldn't read (no gh, no access); retried only by the regular poll. */
  private prMisses = new Set<string>();

  private async refreshPrs(sessions: Session[]) {
    for (const session of sessions) {
      // Every PR pinned, on its own or in a stack, with what's known of it.
      const known = new Map<string, PrStatus | undefined>();
      for (const l of session.summary.links) {
        if (l.kind === "pr") known.set(l.url, known.get(l.url) ?? l.pr);
        for (const p of l.stack?.prs ?? []) known.set(p.url, known.get(p.url) ?? p.pr);
      }
      // Merged and closed PRs don't change; skip them after the first check.
      const due = [...known].filter(([url, pr]) => !this.prInFlight.has(url) && (!pr || (pr.state !== "merged" && pr.state !== "closed"))).map(([url]) => url);
      if (!due.length) continue;
      due.forEach((url) => this.prInFlight.add(url));
      const results = await Promise.all(due.map(async (url) => [url, await fetchPr(url)] as const));
      due.forEach((url) => this.prInFlight.delete(url));

      const fresh = new Map<string, PrStatus>();
      for (const [url, pr] of results) {
        if (pr) {
          fresh.set(url, pr);
          this.prMisses.delete(url);
        } else this.prMisses.add(url);
      }
      if (!fresh.size) continue;
      const same = (a?: PrStatus, b?: PrStatus) => JSON.stringify({ ...a, checkedAt: "" }) === JSON.stringify({ ...b, checkedAt: "" });
      let changed = false;
      const links = session.summary.links.map((l): Link => {
        if (l.kind === "pr" && fresh.has(l.url)) {
          const pr = fresh.get(l.url)!;
          if (!same(l.pr, pr)) changed = true;
          return { ...l, pr, title: l.title || `PR #${pr.number}` };
        }
        if (l.stack) {
          const prs = l.stack.prs.map((p) => (fresh.has(p.url) ? { url: p.url, pr: fresh.get(p.url) } : p));
          if (prs.some((p, i) => !same(p.pr, l.stack!.prs[i]!.pr))) changed = true;
          return { ...l, stack: { prs, summary: stackSummary(prs.map((p) => p.pr)) } };
        }
        return l;
      });
      if (!changed) continue;
      const patch: Partial<SessionSummary> = { links };
      // Every PR merged and Claude isn't working: the session is done and its worktree can go.
      const prs = links.flatMap((l) => (l.pr ? [l.pr] : (l.stack?.prs ?? []).flatMap((p) => (p.pr ? [p.pr] : []))));
      const all = links.flatMap((l) => (l.kind === "pr" ? [l.url] : (l.stack?.prs ?? []).map((p) => p.url)));
      if (prs.length && prs.length === all.length && prs.every((p) => p.state === "merged") && session.summary.state !== "running" && session.summary.phase !== "done") {
        patch.phase = "needs_cleanup";
        patch.phaseSource = "inferred";
      }
      session.update(patch);
      for (const pr of prs) if (pr.title) session.noticeTicket(pr.title, true);
    }
  }

  private makeSession(summary: SessionSummary) {
    // Sessions from before per-session modes follow their project's.
    summary.permissionMode ??= this.project(summary.project)?.permissionMode ?? "default";
    const project = summary.project;
    const machine = () => ({
      name: selfName(this.cfg.name),
      folder: summary.worktreePath,
      chats: () => [...this.sessions.values()].map((s) => s.summary),
      running: this.claudes,
      stop: (chat: string, why: string) => this.session(chat).stop(why),
    });
    return new Session(summary, {
      emit: this.emit,
      changed: () => this.scheduleSave(),
      models: this.setModels,
      rateLimit: (info) => noteRateLimit(this.rateLimits, info),
      memoryPrompt: () => memoryPrompt(project),
      remember: (note, everywhere) => remember(project, note, everywhere),
      rewriteMemory: (memory) => setProjectMemory(project, memory),
      mcp: chatServers,
      reply: (chat, id, message) => this.replies.answer(chat, id, message),
      turnEnded: (id, end) => this.replies.ended(id, end),
      retro: summary.retro && {
        brief: () => loadBrief(summary.id),
        server: () =>
          retroServer({
            note: (issue, detail, repeats) => {
              const note = { id: crypto.randomUUID().slice(0, 8), at: new Date().toISOString(), project, chat: summary.retro!.title, issue, detail, repeats };
              pushUpdate({ kind: "note", note });
              this.infoChanged();
              return note.id;
            },
            preferences: (text, addressed) => {
              usePreferences(text);
              pushUpdate({ kind: "preferences", text, addressed });
              this.infoChanged();
            },
            context: () => loadContext(summary.id),
            here: { remote: loadContext(summary.id).here, project },
            projectMemory: (remote, target, text) => {
              const context = loadContext(summary.id);
              const entry = context.memories.find((m) => m.remote === (remote ?? context.here) && m.project === target);
              if (entry) entry.text = text;
              else context.memories.push({ remote: remote ?? context.here ?? "", remoteName: context.remotes.find((r) => r.id === remote)?.name ?? "", project: target, text });
              saveContext(summary.id, context);
              if (!remote || remote === context.here) setProjectMemory(target, text);
              else {
                pushUpdate({ kind: "memory", remote, project: target, text });
                this.infoChanged();
              }
            },
          }),
      },
      ...(summary.manager
        ? {
            manager: {
              brief: () => managerBrief(selfName(this.cfg.name), { ...MANAGER_DEFAULTS, ...this.cfg.manager }),
              server: () => machineServer(machine()),
              allowed: MANAGER_ALLOWED,
              settings: managerPermissions,
            },
          }
        : {}),
      phone: {
        on: () => this.cfg.phone ?? false,
        failed: (why) => {
          if (why === this.phoneProblem) return;
          this.phoneProblem = why;
          this.infoChanged();
        },
      },
      linear: {
        workspace: () => this.project(project)?.linearWorkspace,
        learn: (workspace) => {
          const p = this.project(project);
          if (!p || p.linearWorkspace === workspace) return;
          p.linearWorkspace = workspace;
          saveConfig(this.cfg);
          this.infoChanged();
        },
      },
    });
  }

  /**
   * The login's plan usage and, for a session, its cost. A running session answers from its own Claude; else a
   * Claude Code started for the purpose does (one at a time, the answer kept for 30 s). If neither can, the
   * rate-limit events seen during turns stand in.
   */
  private async usage(sessionId?: string) {
    const s = sessionId ? this.session(sessionId) : undefined;
    const cost = s?.summary.costUsd;
    const own = await s?.planUsage().catch(() => undefined);
    if (own) return toUsage(own, own.session.total_cost_usd || cost, { added: own.session.total_lines_added, removed: own.session.total_lines_removed });
    if (!this.machineUsage || Date.now() - this.machineUsage.at > 30_000) {
      this.machineUsage = { at: Date.now(), result: machineUsage() };
    }
    try {
      return toUsage(await this.machineUsage.result, cost);
    } catch (e) {
      this.machineUsage = undefined;
      console.error(`couldn't read Claude's usage: ${e}`);
      return usageFromEvents(this.rateLimits, cost);
    }
  }

  /** Claude Code listed its models: keep them (across restarts too) for the app's model picker. */
  private setModels = (models: ModelOption[]) => {
    if (!models.length || JSON.stringify(models) === JSON.stringify(this.models)) return;
    this.models = models;
    writeJson(paths.models, models);
    this.infoChanged();
  };

  private scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => writeJson(paths.sessions, [...this.sessions.values()].map((s) => s.summary)), 250);
  }

  private project(name: string): ProjectInfo | undefined {
    return this.cfg.projects.find((p) => p.name === name);
  }

  private session(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`unknown session ${id}`);
    return s;
  }

  async handle(command: Command): Promise<unknown> {
    switch (command.type) {
      case "projects.list":
        return { projects: this.cfg.projects };
      case "worker.info": {
        const { updates: _, ...worker } = this.info();
        return { worker: { ...worker, name: selfName(worker.name) } };
      }
      case "access.sync":
        syncAccess({ machineKey: command.machineKey, self: command.self, peers: command.peers, keys: command.keys, ...(command.spawnDefaults ? { spawnDefaults: command.spawnDefaults } : {}) });
        // The app just connected (or changed the keys).
        this.lookForTunnel();
        return {};
      case "tunnel.set":
        try {
          return await setTunnel(command.on);
        } finally {
          this.infoChanged();
        }
      case "phone.set":
        return { phone: await this.setPhone(command.on) };
      case "session.read": {
        const s = this.session(command.sessionId);
        return { text: digest(s.log.since(0), command.last ?? 5) };
      }
      case "projects.add": {
        const repoPath = resolve(command.repoPath.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
        const name = command.name.trim() || basename(repoPath);
        // Sessions branch off into worktrees from a repository's top level, not a folder inside one; in a plain
        // folder they work right there.
        let base = "";
        if (isRepo(repoPath)) {
          await assertRepo(repoPath);
          base = command.base ?? (await defaultBranch(repoPath));
        } else if (command.plain) mkdirSync(repoPath, { recursive: true });
        else throw new Error(`${repoPath} isn't the top of a git repository (there's no .git in it)`);
        const project = addProject(this.cfg, name, repoPath, base, command.permissionMode ?? "default");
        this.infoChanged();
        return { project };
      }
      case "projects.remove":
        this.cfg.projects = this.cfg.projects.filter((p) => p.name !== command.name);
        saveConfig(this.cfg);
        this.infoChanged();
        return {};
      case "fs.list":
        return await listFolder(command.path, command.hidden);
      case "repos.find":
        return await findRepos(command.root, command.depth);
      case "claude.login.start":
        return await loginStart();
      case "claude.login.finish": {
        this.claude = await loginFinish(command.code);
        this.infoChanged();
        return { claude: this.claude };
      }
      case "sessions.list": {
        const sessions = [...this.sessions.values()].map((s) => s.summary);
        const permissions: PermissionRequest[] = [...this.sessions.values()].flatMap((s) => s.pendingPermissions());
        return { sessions, permissions };
      }
      case "session.create":
        if (!command.prompt.trim() && !command.attachments?.length) throw new Error("Write what Claude should do, or attach something");
        return { session: await this.create(command) };
      case "project.commands": {
        const project = this.project(command.project);
        if (!project) throw new Error(`unknown project ${command.project}`);
        return { commands: await projectCommands(project.repoPath) };
      }
      case "session.send":
        if (!command.text.trim() && !command.attachments?.length) throw new Error("Nothing to send");
        return { queued: await this.session(command.sessionId).send(command.text, command.now ?? false, undefined, command.attachments, command.from) };
      case "session.retro":
        return { session: await this.retro(command) };
      case "updates.ack":
        ackUpdates(command.ids);
        return {};
      case "memory.get":
        return { project: command.project ? legacyProjectMemory(command.project) : undefined };
      case "memory.sync":
        syncMemory(command);
        return {};
      case "session.sendNow":
        await this.session(command.sessionId).sendNow(command.messageId);
        return {};
      case "session.unqueue":
        this.session(command.sessionId).unqueue(command.messageId);
        return {};
      case "session.configure": {
        const { sessionId, type: _, ...change } = command;
        const s = this.session(sessionId);
        await s.configure(change);
        // The manager's own settings follow, so a new start doesn't undo the change.
        if (s === this.caretaker() && (change.model || change.effort)) {
          this.cfg.manager = { ...this.cfg.manager!, ...(change.model ? { model: change.model } : {}), ...(change.effort ? { effort: change.effort } : {}) };
          saveConfig(this.cfg);
          this.infoChanged();
        }
        return {};
      }
      case "session.rename":
        this.session(command.sessionId).update({ title: command.title.trim() });
        return {};
      case "session.unlink":
        this.session(command.sessionId).removeLink(command.url);
        return {};
      case "session.commands":
        return { commands: await this.session(command.sessionId).commandList() };
      case "usage.get":
        return { usage: await this.usage(command.sessionId) };
      case "session.interrupt":
        await this.session(command.sessionId).interrupt();
        return {};
      case "session.stop":
        this.session(command.sessionId).stop();
        return {};
      case "session.replay": {
        // A chat closed by another chat: its log stays on disk, so the app can still keep a copy in its archive.
        const log = this.sessions.get(command.sessionId)?.log ?? (EventLog.exists(command.sessionId) ? new EventLog(command.sessionId) : undefined);
        if (!log) throw new Error(`unknown session ${command.sessionId}`);
        return { sessionId: command.sessionId, entries: log.since(command.sinceSeq) };
      }
      case "permission.respond":
        this.session(command.sessionId).respond(command.requestId, command.allow, command.message, command.answers);
        return {};
      case "refusal.answer":
        await this.session(command.sessionId).answerRefusal(command.refusalId, command.allow);
        return {};
      case "session.lend": {
        const s = this.session(command.sessionId);
        s.lend(command.pid);
        return { session: s.summary };
      }
      case "manager.set": {
        const { type: _, ...change } = command;
        return { manager: await this.setManager(change) };
      }
      case "manager.restart":
        if (!this.caretaker()) throw new Error("The manager is off");
        await this.restartManager("someone asked for it", 1);
        this.watcher.reset();
        return { manager: this.managerStatus() };
      case "session.cleanup":
        // Closing the manager turns it off: otherwise it would be back in half a minute.
        if (this.session(command.sessionId) === this.caretaker()) await this.setManager({ on: false });
        else await this.cleanup(command.sessionId, command.deleteBranch ?? false);
        return {};
    }
  }

  private async cleanup(sessionId: string, deleteBranch: boolean) {
    const s = this.session(sessionId);
    s.stop();
    const project = this.project(s.summary.project);
    // A retro has a scratch folder rather than a worktree; a chat in the project folder leaves it as it is.
    if (s.summary.retro) removeRetroDir(sessionId);
    else if (s.summary.inProjectFolder) {
      // Nothing on disk is the chat's own.
    } else if (project) await removeWorktree(project, s.summary.worktreePath, s.summary.branch, deleteBranch);
    this.sessions.delete(sessionId);
    this.emit({ type: "session.removed", sessionId });
    this.scheduleSave();
  }

  /** A new chat that reviews a finished one; optionally removes the finished one once the retro has its transcript. */
  private async retro(cmd: Extract<Command, { type: "session.retro" }>): Promise<SessionSummary> {
    const finished = this.session(cmd.sessionId).summary;
    if (finished.retro) throw new Error("That chat is a retro itself");
    const id = crypto.randomUUID();
    const dir = makeRetroDir(id);
    saveBrief(id, retroBrief({ project: finished.project, preferences: cmd.preferences, notes: cmd.notes, projectMemory: projectMemory(finished.project) }));
    saveContext(id, { remotes: cmd.remotes ?? [], memories: cmd.memories ?? [], here: cmd.remote });
    const prompt = retroPrompt(finished);
    const now = new Date().toISOString();
    const summary: SessionSummary = {
      id,
      workerId: this.cfg.workerId,
      project: finished.project,
      title: `Retro: ${finished.title}`.slice(0, 80),
      branch: "",
      worktreePath: dir,
      state: "idle",
      phase: "other",
      phaseSource: "inferred",
      subagents: [],
      links: [],
      pendingPermissions: 0,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      permissionMode: cmd.permissionMode ?? "default",
      model: cmd.model || finished.model,
      ...(cmd.effort ? { effort: cmd.effort } : {}),
      retro: { of: finished.id, title: finished.title },
    };
    const session = this.makeSession(summary);
    this.sessions.set(id, session);
    await session.send(`Run a retro on “${finished.title}”`, false, prompt);
    if (cmd.cleanup) await this.cleanup(finished.id, cmd.cleanup.deleteBranch);
    return session.summary;
  }

  private async create(cmd: Extract<Command, { type: "session.create" }>): Promise<SessionSummary> {
    const project = this.project(cmd.project);
    if (!project) throw new Error(`unknown project ${cmd.project}`);
    // Named for the first line, or for the first file when the message is only files.
    const firstLine = cmd.prompt.trim().split("\n")[0] || cmd.attachments?.[0]?.name || "new chat";
    let branch: string;
    let worktreePath: string;
    let note: string | undefined;
    // Without a repository there's nothing to branch from: the chat works in the folder itself.
    const inProjectFolder = cmd.inProjectFolder || !isRepo(project.repoPath);
    if (inProjectFolder) {
      worktreePath = project.repoPath;
      branch = await currentBranch(worktreePath);
    } else {
      branch = cmd.branch?.trim() || `harness/${slugify(firstLine, 32)}-${crypto.randomUUID().slice(0, 4)}`;
      // A plain folder that has become a repository since has no base yet.
      ({ dir: worktreePath, note } = await createWorktree(project, branch, cmd.base ?? (project.base || (await defaultBranch(project.repoPath)))));
    }
    const now = new Date().toISOString();
    const summary: SessionSummary = {
      id: crypto.randomUUID(),
      workerId: this.cfg.workerId,
      project: project.name,
      title: firstLine.slice(0, 80),
      branch,
      worktreePath,
      state: "idle",
      phase: "planning",
      phaseSource: "inferred",
      subagents: [],
      links: [],
      pendingPermissions: 0,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      // Until Claude reports its own status, say if the branch isn't from a fresh fetch.
      statusLine: note,
      permissionMode: cmd.permissionMode ?? project.permissionMode,
      model: cmd.model,
      ...(inProjectFolder ? { inProjectFolder: true } : {}),
      ...(cmd.effort ? { effort: cmd.effort } : {}),
      ...(cmd.from ? { startedBy: cmd.from } : {}),
      ...(cmd.grantedTo?.length ? { grantedTo: cmd.grantedTo } : {}),
    };
    const session = this.makeSession(summary);
    this.sessions.set(summary.id, session);
    await session.send(cmd.prompt, false, undefined, cmd.attachments ?? [], cmd.from);
    return session.summary;
  }

  shutdown() {
    clearInterval(this.prPoll);
    clearInterval(this.watching);
    clearInterval(this.guarding);
    this.peers?.stop();
    for (const s of this.sessions.values()) if (s.running) s.stop();
    writeJson(paths.sessions, [...this.sessions.values()].map((s) => s.summary));
  }
}
