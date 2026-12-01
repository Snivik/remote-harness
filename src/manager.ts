import type { Command, ModelOption, PermissionRequest, ProjectInfo, SessionSummary, WorkerEvent, WorkerInfo } from "@harness/protocol";
import { hostname } from "node:os";
import { addProject, paths, readJson, saveConfig, writeJson, type WorkerConfig } from "./config";
import { assertRepo, createWorktree, defaultBranch, removeWorktree, slugify } from "./git";
import { fetchPr } from "./github";
import { claudeStatus, loginFinish, loginStart, WORKER_VERSION } from "./machine";
import { findRepos, isRepo, listFolder } from "./scan";
import { legacyProjectMemory, memoryPrompt, projectMemory, remember, setProjectMemory, syncMemory, usePreferences, watchMemory } from "./memory";
import { ackUpdates, loadBrief, loadContext, makeRetroDir, pushUpdate, removeRetroDir, retroBrief, retroPrompt, retroServer, saveBrief, saveContext, updates } from "./retro";
import * as service from "./service";
import { basename, resolve } from "node:path";
import type { ClaudeStatus } from "@harness/protocol";
import { listModels, machineUsage, Session } from "./session";
import { noteRateLimit, toUsage, usageFromEvents, type RateLimits } from "./usage";

type Listener = (event: WorkerEvent) => void;

export class Manager {
  private sessions = new Map<string, Session>();
  private listeners = new Set<Listener>();
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor(public cfg: WorkerConfig) {
    const saved = readJson<SessionSummary[]>(paths.sessions, []);
    for (const summary of saved) {
      // Nothing survives a worker restart; sessions resume on their next message.
      const restored: SessionSummary = { ...summary, state: "stopped", pendingPermissions: 0, workerId: cfg.workerId };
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
    };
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
    // A PR link we haven't checked yet: check it now rather than waiting for the next poll.
    if (event.type === "session.upsert" && event.session.links.some((l) => l.kind === "pr" && !l.pr && !this.prMisses.has(l.url))) {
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
      const prLinks = session.summary.links.filter((l) => l.kind === "pr" && !this.prInFlight.has(l.url));
      // Merged and closed PRs don't change; skip them after the first check.
      const due = prLinks.filter((l) => !l.pr || (l.pr.state !== "merged" && l.pr.state !== "closed"));
      if (!due.length) continue;
      due.forEach((l) => this.prInFlight.add(l.url));
      const results = await Promise.all(due.map(async (l) => [l.url, await fetchPr(l.url)] as const));
      due.forEach((l) => this.prInFlight.delete(l.url));

      const fresh = new Map(results);
      let changed = false;
      const links = session.summary.links.map((l) => {
        if (!fresh.has(l.url)) return l;
        const pr = fresh.get(l.url);
        if (!pr) {
          this.prMisses.add(l.url);
          return l;
        }
        this.prMisses.delete(l.url);
        if (JSON.stringify({ ...l.pr, checkedAt: "" }) !== JSON.stringify({ ...pr, checkedAt: "" })) changed = true;
        return { ...l, pr, title: l.title || `PR #${pr.number}` };
      });
      if (!changed) continue;
      const patch: Partial<SessionSummary> = { links };
      // Every PR merged and Claude isn't working: the session is done and its worktree can go.
      const prs = links.filter((l) => l.pr).map((l) => l.pr!);
      if (prs.length && prs.every((p) => p.state === "merged") && session.summary.state !== "running" && session.summary.phase !== "done") {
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
    return new Session(summary, {
      emit: this.emit,
      changed: () => this.scheduleSave(),
      models: this.setModels,
      rateLimit: (info) => noteRateLimit(this.rateLimits, info),
      memoryPrompt: () => memoryPrompt(project),
      remember: (note) => remember(project, note),
      rewriteMemory: (memory) => setProjectMemory(project, memory),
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
      case "projects.add": {
        const repoPath = resolve(command.repoPath.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
        // Sessions branch off into worktrees, so a project must be a repository's top level, not a folder inside one.
        if (!isRepo(repoPath)) throw new Error(`${repoPath} isn't the top of a git repository (there's no .git in it)`);
        await assertRepo(repoPath);
        const name = command.name.trim() || basename(repoPath);
        const base = command.base ?? (await defaultBranch(repoPath));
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
        return { session: await this.create(command) };
      case "session.send":
        if (!command.text.trim() && !command.attachments?.length) throw new Error("Nothing to send");
        return { queued: await this.session(command.sessionId).send(command.text, command.now ?? false, undefined, command.attachments) };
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
        await this.session(sessionId).configure(change);
        return {};
      }
      case "session.rename":
        this.session(command.sessionId).update({ title: command.title.trim() });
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
      case "session.replay":
        return { sessionId: command.sessionId, entries: this.session(command.sessionId).log.since(command.sinceSeq) };
      case "permission.respond":
        this.session(command.sessionId).respond(command.requestId, command.allow, command.message);
        return {};
      case "session.cleanup":
        await this.cleanup(command.sessionId, command.deleteBranch ?? false);
        return {};
    }
  }

  private async cleanup(sessionId: string, deleteBranch: boolean) {
    const s = this.session(sessionId);
    s.stop();
    const project = this.project(s.summary.project);
    // A retro has a scratch folder rather than a worktree.
    if (s.summary.retro) removeRetroDir(sessionId);
    else if (project) await removeWorktree(project, s.summary.worktreePath, s.summary.branch, deleteBranch);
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
      permissionMode: "default",
      model: finished.model,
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
    const branch = cmd.branch?.trim() || `harness/${slugify(cmd.prompt.trim().split("\n")[0]!, 32)}-${crypto.randomUUID().slice(0, 4)}`;
    const { dir: worktreePath, note } = await createWorktree(project, branch, cmd.base);
    const now = new Date().toISOString();
    const summary: SessionSummary = {
      id: crypto.randomUUID(),
      workerId: this.cfg.workerId,
      project: project.name,
      title: cmd.prompt.split("\n")[0]!.slice(0, 80),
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
    };
    const session = this.makeSession(summary);
    this.sessions.set(summary.id, session);
    await session.send(cmd.prompt);
    return session.summary;
  }

  shutdown() {
    clearInterval(this.prPoll);
    for (const s of this.sessions.values()) if (s.running) s.stop();
    writeJson(paths.sessions, [...this.sessions.values()].map((s) => s.summary));
  }
}
