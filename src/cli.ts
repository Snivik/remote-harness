#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { Command, PermissionMode, type SessionSummary } from "@harness/protocol";
import { addProject, loadConfig, paths, saveConfig } from "./config";
import { assertRepo } from "./git";
import { Manager } from "./manager";
import { connectRelay } from "./relay";
import * as service from "./service";

const USAGE = `harness-worker — runs Claude Code sessions for agent-harness

  serve [--relay wss://host] [--token T] [--name NAME]   run the worker (flags are saved to config)
  configure --relay wss://host --token T [--name NAME]   save relay settings without starting
  service install | uninstall | restart | status         run the worker as a launchd/systemd service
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
    relay: { type: "string" },
    token: { type: "string" },
    name: { type: "string" },
    base: { type: "string" },
    branch: { type: "string" },
    "permission-mode": { type: "string" },
    "delete-branch": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

/** Send a command to the running worker over its unix socket. */
async function control(command: Command): Promise<any> {
  if (!existsSync(paths.socket)) throw new Error("worker is not running (start it with `harness-worker serve`)");
  const res = await fetch("http://worker/command", {
    method: "POST",
    body: JSON.stringify(command),
    unix: paths.socket,
  } as RequestInit);
  const body = (await res.json()) as { ok: boolean; data?: unknown; error?: string };
  if (!body.ok) throw new Error(body.error);
  return body.data;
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
  const cfg = loadConfig();
  if (values.relay) cfg.relayUrl = values.relay;
  if (values.token) cfg.token = values.token;
  if (values.name) cfg.name = values.name;
  saveConfig(cfg);

  const manager = new Manager(cfg);
  if (existsSync(paths.socket)) rmSync(paths.socket);
  const control = Bun.serve({
    unix: paths.socket,
    async fetch(req) {
      const parsed = Command.safeParse(await req.json().catch(() => undefined));
      if (!parsed.success) return Response.json({ ok: false, error: parsed.error.message });
      try {
        return Response.json({ ok: true, data: await manager.handle(parsed.data) });
      } catch (err) {
        return Response.json({ ok: false, error: String((err as Error).message ?? err) });
      }
    },
  });

  const token = cfg.token ?? process.env.HARNESS_TOKEN;
  const disconnect = cfg.relayUrl && token ? connectRelay(manager, cfg.relayUrl, token) : undefined;
  if (!disconnect) console.warn("no relay configured: local CLI only (pass --relay and --token)");
  console.log(`worker ${cfg.name} (${cfg.workerId}) ready · ${cfg.projects.length} project(s) · control socket ${paths.socket}`);

  const shutdown = () => {
    disconnect?.();
    manager.shutdown();
    control.stop();
    rmSync(paths.socket, { force: true });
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
    case "project add": {
      const [name, repo] = rest;
      if (!name || !repo) throw new Error("usage: project add <name> <repo-path>");
      const repoPath = resolve(repo);
      await assertRepo(repoPath);
      const mode = PermissionMode.parse(values["permission-mode"] ?? "default");
      const p = addProject(loadConfig(), name, repoPath, values.base ?? "main", mode);
      return console.log(`project ${p.name} → ${p.repoPath} (base ${p.base}, ${p.permissionMode})`);
    }
    case "configure": {
      const cfg = loadConfig();
      if (values.relay) cfg.relayUrl = values.relay;
      if (values.token) cfg.token = values.token;
      if (values.name) cfg.name = values.name;
      saveConfig(cfg);
      return console.log(`configured ${cfg.name} → ${cfg.relayUrl ?? "(no relay)"}`);
    }
    case "service install":
      return service.install().forEach((n) => console.log(n));
    case "service uninstall":
      return service.uninstall().forEach((n) => console.log(n));
    case "service restart":
      return service.restart().forEach((n) => console.log(n));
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
          relayUrl: cfg.relayUrl ?? null,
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
