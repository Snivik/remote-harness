#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Command, PermissionMode, type SessionSummary } from "@harness/protocol";
import { addProject, loadConfig, paths, saveConfig } from "./config";
import { assertRepo } from "./git";
import { Manager } from "./manager";
import { attach, request, startServer } from "./server";
import * as service from "./service";
import { WORKER_VERSION } from "./machine";
import { findReposNow, listFolderNow } from "./scan";

const USAGE = `harness-worker — runs Claude Code sessions for Vovka

  serve [--name NAME]                                    run the worker in the foreground
  attach                                                 bridge the worker's socket to stdin/stdout (the app uses this over SSH)
  configure [--name NAME]                                save settings without starting
  service install | uninstall | restart | status         run the worker as a launchd/systemd service
  service ensure                                         start or repair it only if it isn't answering
  doctor                                                 report what this machine has (JSON)
  project add <name> <repo-path> [--base main] [--permission-mode default|acceptEdits|auto|plan]
  project list
  sessions                                               list sessions (needs a running worker)
  session new <project> [--branch B] <prompt...>         start a session in a new worktree
  session send <id> <text...>
  session stop <id>
  session cleanup <id> [--delete-branch]                 remove the worktree (and branch)
`;

const argv = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    name: { type: "string" },
    base: { type: "string" },
    branch: { type: "string" },
    "permission-mode": { type: "string" },
    "delete-branch": { type: "boolean" },
    hidden: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

/** Send a command to the running worker over its socket. */
async function control(command: Command): Promise<any> {
  return request(paths.socket, command);
}

function printSessions(sessions: SessionSummary[]) {
  if (!sessions.length) return console.log("no sessions");
  for (const s of sessions) {
    const ticket = s.ticket ? ` [${s.ticket.id}${s.ticket.state ? ` · ${s.ticket.state}` : ""}]` : "";
    console.log(`${s.id.slice(0, 8)}  ${s.state.padEnd(15)} ${s.phase.padEnd(18)} ${s.project}/${s.branch}${ticket}`);
    if (s.statusLine) console.log(`          ${s.statusLine}`);
    for (const a of s.subagents.filter((a) => a.status === "running")) console.log(`          ↳ ${a.summary ?? a.description}`);
    for (const l of s.links) console.log(`          ${l.kind}: ${l.title} ${l.url}`);
  }
}

async function resolveId(prefix: string): Promise<string> {
  const { sessions } = (await control({ type: "sessions.list" })) as { sessions: SessionSummary[] };
  const hits = sessions.filter((s) => s.id.startsWith(prefix));
  if (hits.length !== 1) throw new Error(hits.length ? `ambiguous id ${prefix}` : `no session ${prefix}`);
  return hits[0]!.id;
}

async function serve() {
  // The worker orchestrates every session on this machine, so there is only ever one.
  if (await service.listening()) {
    console.log("A worker is already running on this machine; not starting another.");
    return;
  }
  const cfg = loadConfig();
  if (values.name) {
    cfg.name = values.name;
    saveConfig(cfg);
  }
  const manager = new Manager(cfg);
  const server = startServer(manager, paths.socket);
  manager.listenForPeers();
  writeFileSync(service.PID_FILE, String(process.pid));
  console.log(`worker ${cfg.name} (${cfg.workerId}) ready · ${cfg.projects.length} project(s) · ${paths.socket}`);
  const peer = manager.info().peer;
  console.log(peer ? `MCP for other machines and keys at ${peer.addresses.map((a) => `http://${a.includes(":") ? `[${a}]` : a}:${peer.port}/mcp`).join(", ")}` : "no tailnet address yet: only this machine's chats reach its MCP");

  const shutdown = () => {
    manager.shutdown();
    server.stop();
    rmSync(service.PID_FILE, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  const [cmd, sub, ...rest] = positionals;
  if (values.help || !cmd) return console.log(USAGE);
  switch (`${cmd} ${sub ?? ""}`.trim()) {
    case "serve":
      return serve();
    case "attach":
      return attach(paths.socket);
    // Internal: folder reads for the Projects browser, run by the worker as a child it can time out.
    case "scan list":
      try {
        return console.log(JSON.stringify(listFolderNow(rest[0] ?? "~", values.hidden === true)));
      } catch (e) {
        return console.log(JSON.stringify({ error: String((e as Error).message ?? e) }));
      }
    case "scan repos":
      return findReposNow(rest[0] ?? "~", Number(rest[1] ?? 3), (line) => console.log(line));
    case "project add": {
      const [name, repo] = rest;
      if (!name || !repo) throw new Error("usage: project add <name> <repo-path>");
      const repoPath = resolve(repo);
      await assertRepo(repoPath);
      const mode = PermissionMode.parse(values["permission-mode"] ?? "default");
      // Through the running worker when there is one, so it sees the change; else straight into the config.
      const added = await control({ type: "projects.add", name, repoPath, base: values.base, permissionMode: mode }).catch(() =>
        ({ project: addProject(loadConfig(), name, repoPath, values.base ?? "main", mode) }),
      );
      const p = added.project;
      return console.log(`project ${p.name} → ${p.repoPath} (base ${p.base}, ${p.permissionMode})`);
    }
    case "configure": {
      const cfg = loadConfig();
      if (values.name) cfg.name = values.name;
      saveConfig(cfg);
      return console.log(`configured ${cfg.name}`);
    }
    case "service install":
      return service.install().forEach((n) => console.log(n));
    case "service uninstall":
      return service.uninstall().forEach((n) => console.log(n));
    case "service restart":
      return service.restart().forEach((n) => console.log(n));
    case "service ensure":
      return (await service.ensure()).forEach((n) => console.log(n));
    case "service status":
      return console.log(JSON.stringify(service.status()));
    case "doctor": {
      const cfg = loadConfig();
      return console.log(
        JSON.stringify({
          platform: process.platform,
          arch: process.arch,
          workerId: cfg.workerId,
          name: cfg.name,
          version: WORKER_VERSION,
          projects: cfg.projects.map((p) => p.name),
          service: service.status(),
        }),
      );
    }
    case "project list":
      for (const p of loadConfig().projects) console.log(`${p.name}\t${p.repoPath}\tbase=${p.base}\t${p.permissionMode}`);
      return;
    case "sessions": {
      const { sessions } = await control({ type: "sessions.list" });
      return printSessions(sessions);
    }
    case "session new": {
      const [project, ...words] = rest;
      if (!project || !words.length) throw new Error("usage: session new <project> <prompt...>");
      const { session } = await control({ type: "session.create", project, prompt: words.join(" "), branch: values.branch });
      return printSessions([session]);
    }
    case "session send": {
      const [id, ...words] = rest;
      await control({ type: "session.send", sessionId: await resolveId(id ?? ""), text: words.join(" ") });
      return;
    }
    case "session stop":
      await control({ type: "session.stop", sessionId: await resolveId(rest[0] ?? "") });
      return;
    case "session cleanup":
      await control({ type: "session.cleanup", sessionId: await resolveId(rest[0] ?? ""), deleteBranch: values["delete-branch"] });
      return;
    default:
      console.log(USAGE);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`error: ${(err as Error).message ?? err}`);
  process.exit(1);
});
