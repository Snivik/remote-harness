import type { Command, PermissionRequest, ProjectInfo, SessionSummary, WorkerEvent, WorkerInfo } from "@harness/protocol";
import { hostname } from "node:os";
import { addProject, paths, readJson, saveConfig, writeJson, type WorkerConfig } from "./config";
import { assertRepo, createWorktree, defaultBranch, removeWorktree, slugify } from "./git";
import { fetchPr } from "./github";
import { claudeStatus, findRepos, loginFinish, loginStart, updateFromRelay, WORKER_VERSION } from "./machine";
import * as service from "./service";
import { basename, resolve } from "node:path";
import type { ClaudeStatus } from "@harness/protocol";
import { Session } from "./session";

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
  }

  private claude: ClaudeStatus = claudeStatus();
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
    };
  }

  /** Called when what `info()` returns changes (projects, Claude login), so the relay can re-announce us. */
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
      if (prs.length && prs.every((p) => p.state === "merged") && session.summary.state !== "running") {
        patch.phase = "needs_cleanup";
        patch.phaseSource = "inferred";
      }
      session.update(patch);
    }
  }

  private makeSession(summary: SessionSummary) {
    const project = this.project(summary.project);
    return new Session(
      summary,
      { permissionMode: project?.permissionMode ?? "default" },
      this.emit,
      () => this.scheduleSave(),
    );
  }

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
      case "repos.find":
        return { repos: findRepos(command.root, command.depth) };
      case "claude.login.start":
        return await loginStart();
      case "claude.login.finish": {
        this.claude = await loginFinish(command.code);
        this.infoChanged();
        return { claude: this.claude };
      }
      case "worker.update": {
        const token = this.cfg.token ?? process.env.HARNESS_TOKEN;
        if (!this.cfg.relayUrl || !token) throw new Error("This worker has no relay configured.");
        const result = await updateFromRelay(this.cfg.relayUrl, token);
        const restarting = service.underService();
        // Answer first, then restart: the service manager brings the new version up.
        if (restarting) setTimeout(() => service.restart(), 500);
        return { ...result, restarting };
      }
      case "sessions.list": {
        const sessions = [...this.sessions.values()].map((s) => s.summary);
        const permissions: PermissionRequest[] = [...this.sessions.values()].flatMap((s) => s.pendingPermissions());
        return { sessions, permissions };
      }
      case "session.create":
        return { session: await this.create(command) };
      case "session.send":
        this.session(command.sessionId).send(command.text);
        return {};
      case "session.rename":
        this.session(command.sessionId).update({ title: command.title.trim() });
        return {};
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
      case "session.cleanup": {
        const s = this.session(command.sessionId);
        s.stop();
        const project = this.project(s.summary.project);
        if (project) await removeWorktree(project, s.summary.worktreePath, s.summary.branch, command.deleteBranch ?? false);
        this.sessions.delete(command.sessionId);
        this.emit({ type: "session.removed", sessionId: command.sessionId });
        this.scheduleSave();
        return {};
      }
    }
  }

  private async create(cmd: Extract<Command, { type: "session.create" }>): Promise<SessionSummary> {
    const project = this.project(cmd.project);
    if (!project) throw new Error(`unknown project ${cmd.project}`);
    const branch = cmd.branch?.trim() || `harness/${slugify(cmd.prompt, 32)}-${crypto.randomUUID().slice(0, 4)}`;
    const worktreePath = await createWorktree(project, branch, cmd.base);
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
    };
    const session = new Session(
      summary,
      { permissionMode: cmd.permissionMode ?? project.permissionMode, model: cmd.model },
      this.emit,
      () => this.scheduleSave(),
    );
    this.sessions.set(summary.id, session);
    session.send(cmd.prompt);
    return session.summary;
  }

  shutdown() {
    clearInterval(this.prPoll);
    for (const s of this.sessions.values()) if (s.running) s.stop();
    writeJson(paths.sessions, [...this.sessions.values()].map((s) => s.summary));
  }
}
