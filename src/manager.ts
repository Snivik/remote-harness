import type { Command, PermissionRequest, ProjectInfo, SessionSummary, WorkerEvent, WorkerInfo } from "@harness/protocol";
import { hostname } from "node:os";
import { paths, readJson, writeJson, type WorkerConfig } from "./config";
import { createWorktree, removeWorktree, slugify } from "./git";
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

  info(): WorkerInfo {
    return { id: this.cfg.workerId, name: this.cfg.name, hostname: hostname(), projects: this.cfg.projects };
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit = (event: WorkerEvent) => {
    for (const l of this.listeners) l(event);
  };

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
    for (const s of this.sessions.values()) if (s.running) s.stop();
    writeJson(paths.sessions, [...this.sessions.values()].map((s) => s.summary));
  }
}
