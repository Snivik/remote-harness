#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Capability, EffortLevel, PermissionMode, type Command, type ManagerSettings, type ManagerStatus, type PermissionRequest, type PhoneStatus, type ProjectInfo, type SessionSummary, type WorkerInfo } from "./protocol";
import { addProject, HOME, loadConfig, MANAGER_DEFAULTS, paths, readEnv, saveConfig } from "./config";
import { ALL_CAPS, changeLocal, hasApp, localAccess } from "./access";
import { arrive } from "./arrival";
import { assertRepo } from "./git";
import { findReposNow, isRepo, listFolderNow } from "./scan";
import { Manager } from "./manager";
import { attach, request, startServer } from "./server";
import * as service from "./service";
import { WORKER_VERSION } from "./machine";
import { addresses, issueKey, REACH, removeKey } from "./keys";
import { checkAddress, connectionText, finishLogin, setup, signIn, startLogin, useClaudeKey, workerInfo, WORKSPACE, type Reach } from "./setup";
import { ask, bold, choose, dim, done, dontAsk, green, interactive, say, secret, step, warn, yellow, yes } from "./ui";
import { claudePath } from "./session";

/** Where releases are; the installer and `update` get them from here. */
const RELEASES = process.env.REMOTE_HARNESS_URL ?? "https://github.com/Snivik/remote-harness/releases/latest/download";

const USAGE = `remote-harness: runs Claude Code on this machine, and lets your agents use it over MCP

  remote-harness                      how it's doing: address, keys, projects, what's missing
  setup                               set up or change it, step by step
        [--yes] [--name NAME] [--public | --tailnet | --local] [--mode MODE] [--key NAME] [--manager]
  login                               sign Claude in; --code CODE finishes it, --api-key uses a key instead
  key add NAME                        make a key for an agent or person, and show how to connect with it
        [--can see,ask,…] [--folder DIR]… [--json]
  key list | key remove NAME
  tunnel on | tunnel off              the public https address (through Tailscale)
  project add NAME [FOLDER]           a folder chats work in; a git repository gives each chat its own branch
        [--base BRANCH] [--permission-mode MODE]
  project list | project remove NAME
  defaults                            how new chats start: [--mode MODE] [--model MODEL] [--effort LEVEL]
  chats                               list the chats
  chat new PROJECT TEXT… | chat send ID TEXT… | chat stop ID | chat close ID [--delete-branch]
  chat open ID                        carry on with a chat in this terminal, in Claude Code itself
  approve                             what waits for your yes: steps chats ask about, and ones Claude's own
                                      permission check refused
  phone on | phone off | phone        every running chat in the Claude app too (and on claude.ai/code): read, write
                                      and allow steps from your phone. Needs a Claude account, not an API key
  manager on | manager off            a chat that's always on, for the machine itself: installs software, moves
        [MANAGER OPTIONS]             things, stops what's stuck. A watcher restarts it when it stops answering
  manager | manager restart           how it's doing; start it again now
  logs                                the last lines of the service's log
  update                              get the newest version (and the newest Claude Code)
  uninstall                           stop and remove it; your files, chats and keys stay

MANAGER OPTIONS, for \`manager on\`, and for \`setup\` and \`serve\` together with --manager:
  --manager-model MODEL (${MANAGER_DEFAULTS.model}), --manager-effort LEVEL (${MANAGER_DEFAULTS.effort}),
  --manager-folder DIR (your home), --manager-deadline MINUTES of silence before a restart (${MANAGER_DEFAULTS.deadlineMinutes})

MODE: auto, acceptEdits, default, plan. A key can do everything unless --can says otherwise, with any of:
  see (list chats), ask (write to chats), read (their transcripts), start, change, close,
  any_mode (any permission mode, and answering permission prompts), manage (add projects in its folders)

For apps and scripts:
  serve [--name NAME] [--manager]     run in the foreground
  attach                              bridge the service's socket to stdin/stdout
  configure --name NAME               save settings without starting
  service install | uninstall | restart | status | ensure
  doctor                              what this machine has, as JSON
`;

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    name: { type: "string" },
    base: { type: "string" },
    branch: { type: "string" },
    "permission-mode": { type: "string" },
    "delete-branch": { type: "boolean" },
    hidden: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    yes: { type: "boolean", short: "y" },
    public: { type: "boolean" },
    tailnet: { type: "boolean" },
    local: { type: "boolean" },
    mode: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    key: { type: "string" },
    can: { type: "string" },
    folder: { type: "string", multiple: true },
    json: { type: "boolean" },
    code: { type: "string" },
    "api-key": { type: "boolean" },
    manager: { type: "boolean" },
    "manager-model": { type: "string" },
    "manager-effort": { type: "string" },
    "manager-folder": { type: "string" },
    "manager-deadline": { type: "string" },
  },
});

const permissionMode = (text: string | undefined): PermissionMode | undefined => {
  if (text === undefined) return undefined;
  const m = PermissionMode.safeParse(text);
  if (!m.success) throw new Error(`No mode “${text}”: use one of ${PermissionMode.options.join(", ")}`);
  return m.data;
};

/** What the --manager… flags say; `manager on` takes the short names too. Undefined when they say nothing. */
function managerFlags(short = false): Partial<ManagerSettings> | undefined {
  const model = values["manager-model"] ?? (short ? values.model : undefined);
  const level = values["manager-effort"] ?? (short ? values.effort : undefined);
  const folder = values["manager-folder"] ?? (short ? values.folder?.[0] : undefined);
  const deadline = values["manager-deadline"];
  const effort = level === undefined ? undefined : EffortLevel.safeParse(level);
  if (effort && !effort.success) throw new Error(`No effort “${level}”: use one of ${EffortLevel.options.join(", ")}`);
  const minutes = deadline === undefined ? undefined : Number(deadline.replace(/m(in(utes)?)?$/, ""));
  if (minutes !== undefined && !(minutes >= 1 && minutes <= 24 * 60)) throw new Error("--manager-deadline is a number of minutes, 1 or more");
  const flags = {
    ...(values.manager ? { on: true } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort: effort.data } : {}),
    ...(folder ? { folder: resolve(folder.replace(/^~(?=$|\/)/, process.env.HOME ?? "~")) } : {}),
    ...(minutes ? { deadlineMinutes: minutes } : {}),
  };
  return Object.keys(flags).length ? flags : undefined;
}

/** Change the manager: through the service when it runs, else for its next start. */
async function setManager(change: Partial<ManagerSettings>): Promise<ManagerStatus> {
  if (await service.answering()) return ((await control({ type: "manager.set", ...change })) as { manager: ManagerStatus }).manager;
  const cfg = loadConfig();
  cfg.manager = { ...MANAGER_DEFAULTS, ...cfg.manager, ...change };
  saveConfig(cfg);
  return { ...cfg.manager, restarts: [] };
}

function printManager(m: ManagerStatus, sessions: SessionSummary[]) {
  if (!m.on) return say("The manager is off. `remote-harness manager on` starts it.");
  const chat = sessions.find((s) => s.id === m.chat);
  say(`The manager is ${chat ? (chat.state === "stopped" ? yellow("starting") : green(chat.state === "running" ? "working" : "on")) : yellow("on, once the service runs")}${chat?.statusLine ? dim(` · ${chat.statusLine}`) : ""}`);
  say(`  ${m.model} at ${m.effort} effort, in ${short(m.folder)}; restarted after ${m.deadlineMinutes} min of silence`);
  if (chat) say(`  Write to it: ${dim(`remote-harness chat send ${chat.id.slice(0, 8)} "…"`)}, or from an agent: send_message with chat "manager"`);
  for (const r of m.restarts.slice(-3)) say(dim(`  restarted ${r.at.slice(0, 16).replace("T", " ")} UTC: ${r.why}`));
}

/** What waits for a person's yes, one by one: steps a chat asks about, and ones the permission check refused. */
async function approve() {
  const { sessions, permissions } = (await control({ type: "sessions.list" })) as { sessions: SessionSummary[]; permissions: PermissionRequest[] };
  const waiting = permissions.map((p) => ({ s: sessions.find((s) => s.id === p.sessionId)!, p, r: undefined }));
  const refused = sessions.flatMap((s) => (s.refused ?? []).map((r) => ({ s, p: undefined, r })));
  const all = [...waiting, ...refused];
  if (!all.length) return say("Nothing waits for you.");
  // Not for a chat to run on itself.
  const person = interactive() && !process.env.HARNESS_CHAT && !process.env.CLAUDECODE;
  for (const { s, p, r } of all) {
    const { toolName, input } = (p ?? r)!;
    say(`\n${bold(s.title)} ${dim(`${s.id.slice(0, 8)}${r ? ` · ${r.at.slice(0, 16).replace("T", " ")} UTC` : " · waiting for you"}`)}\n`);
    const questions = p && toolName === "AskUserQuestion" && Array.isArray(input.questions) ? (input.questions as { question: string; options?: { label: string; description?: string }[] }[]) : undefined;
    if (questions) {
      const answers: Record<string, string> = {};
      for (const q of questions) {
        const options = q.options ?? [];
        say(`  ${q.question}`);
        options.forEach((o, i) => say(`    ${i + 1}  ${o.label}${o.description ? dim(`  ${o.description}`) : ""}`));
        if (!person) continue;
        const said = await ask("A number, your own words, or nothing to leave it for later:");
        if (said) answers[q.question] = options[Number(said) - 1]?.label ?? said;
      }
      if (!person || Object.keys(answers).length < questions.length) continue;
      await control({ type: "permission.respond", sessionId: s.id, requestId: p!.requestId, allow: true, answers });
      done("Answered");
      continue;
    }
    say(`  ${(toolName === "Bash" ? String(input.command) : `${toolName} ${JSON.stringify(input, null, 2)}`).split("\n").join("\n  ")}\n`);
    const reason = (p ?? r)!.reason;
    if (reason) say(dim(`${r ? "Refused" : "Asks because"}: ${reason}`));
    if (!person) continue;
    const answer = await choose(
      "Allow it?",
      [
        { value: "allow", label: "Allow it once", about: r ? "exactly this; Claude is told to do it now" : "" },
        { value: "no", label: r ? "No, take it off this list" : "No" },
        { value: "later", label: "Later" },
      ],
      "later",
    );
    if (answer === "later") continue;
    const allow = answer === "allow";
    if (r) await control({ type: "refusal.answer", sessionId: s.id, refusalId: r.id, allow });
    else await control({ type: "permission.respond", sessionId: s.id, requestId: p!.requestId, allow });
    done(allow ? "Allowed" : r ? "Dismissed" : "Denied");
  }
  if (!person) say(dim("\nOnly a person can answer these: run `remote-harness approve` in a terminal of your own."));
}

/** Carry on with a chat in this terminal, in Claude Code itself; the service takes it back afterwards. */
async function openChat(prefix: string) {
  if (!interactive()) throw new Error("This opens Claude Code: run it in a terminal (over SSH: ssh -t)");
  const id = await resolveId(prefix);
  const { sessions } = (await control({ type: "sessions.list" })) as { sessions: SessionSummary[] };
  const s = sessions.find((x) => x.id === id)!;
  if (s.state === "running" && !(await yes(`“${s.title}” is working. Stop its turn and open it?`))) return;
  const claude = claudePath();
  if (!claude) throw new Error("Claude Code isn't installed here");
  await control({ type: "session.lend", sessionId: id, pid: process.pid });
  say(dim(`Opening “${s.title}”. Messages to it wait until you leave (/exit). To go on from your phone, type /remote-control there.`));
  const child = Bun.spawn([claude, "--resume", id, ...(s.permissionMode ? ["--permission-mode", s.permissionMode] : []), ...(s.model ? ["--model", s.model] : []), ...(s.effort ? ["--effort", s.effort] : [])], {
    cwd: s.worktreePath,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, ...readEnv() },
  });
  // Ctrl-C is for Claude Code, not for this.
  process.on("SIGINT", () => {});
  process.exitCode = await child.exited;
}

/** Send a command to the running worker over its socket. */
async function control(command: Command): Promise<any> {
  return request(paths.socket, command);
}

function printSessions(sessions: SessionSummary[]) {
  if (!sessions.length) return console.log("no chats");
  for (const s of sessions) {
    const ticket = s.ticket ? ` [${s.ticket.id}${s.ticket.state ? ` · ${s.ticket.state}` : ""}]` : "";
    console.log(`${s.id.slice(0, 8)}  ${s.state.padEnd(15)} ${s.phase.padEnd(18)} ${s.project}${s.branch ? `/${s.branch}` : ""}${ticket}`);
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
    console.log("It's already running on this machine; not starting another.");
    return;
  }
  // What setup kept for the service, such as an API key for Claude.
  Object.assign(process.env, readEnv());
  const cfg = loadConfig();
  const flags = managerFlags();
  if (values.name) cfg.name = values.name;
  if (flags) cfg.manager = { ...MANAGER_DEFAULTS, ...cfg.manager, ...flags };
  if (values.name || flags) saveConfig(cfg);
  const manager = new Manager(cfg);
  const server = startServer(manager, paths.socket);
  manager.listenForPeers();
  manager.startGuard();
  manager.startManager();
  writeFileSync(service.PID_FILE, String(process.pid));
  console.log(`worker ${cfg.name} (${cfg.workerId}) ready · ${cfg.projects.length} project(s) · ${paths.socket}`);
  const peer = manager.info().peer;
  console.log(peer ? `MCP at ${peer.addresses.map((a) => `http://${a.includes(":") ? `[${a}]` : a}:${peer.port}/mcp`).join(", ")}` : "no Tailscale address yet: the MCP answers on this machine only");

  const shutdown = () => {
    manager.shutdown();
    server.stop();
    rmSync(service.PID_FILE, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const short = (path: string) => path.replace(process.env.HOME ?? "\0", "~");
const placeOf = (p: ProjectInfo) => `${short(p.repoPath)} ${dim(p.base ? `(git, from ${p.base})` : "(plain folder)")}`;

/** How it's doing, and what to do about what's missing. */
async function overview() {
  const cfg = loadConfig();
  say(`${bold("Remote harness")} on ${bold(cfg.name)} ${dim(WORKER_VERSION)}`);
  if (!(await service.answering())) {
    if (!service.status().installed) return say("\nIt isn't set up yet. Run `remote-harness setup`.");
    warn("The service isn't answering. `remote-harness service ensure` starts it, `remote-harness logs` says what happened.");
    process.exitCode = 1;
    return;
  }
  const w: WorkerInfo = await workerInfo();
  const { sessions } = (await control({ type: "sessions.list" })) as { sessions: SessionSummary[] };
  const row = (name: string, value: string) => say(`  ${name.padEnd(10)}${value}`);
  say();
  row("Service", `${green("running")}${w.version && w.version !== WORKER_VERSION ? yellow(` (version ${w.version}; restart it: remote-harness service restart)`) : ""}`);
  row("Claude", w.claude?.loggedIn ? `${green("signed in")} ${dim(`Claude Code ${w.claude.version ?? ""}`)}` : yellow(w.claude?.installed ? "not signed in: remote-harness login" : "not installed: remote-harness setup"));
  addresses(w).forEach((a, i) => row(i ? "" : "Address", `${a.url} ${dim(REACH[a.reach])}`));
  const keys = localAccess()?.keys ?? [];
  row("Keys", keys.length ? keys.map((k) => k.name).join(", ") : yellow("none: remote-harness key add NAME"));
  w.projects.forEach((p, i) => row(i ? "" : "Projects", `${p.name} ${dim(short(p.repoPath))}`));
  if (!w.projects.length) row("Projects", yellow("none: remote-harness project add NAME FOLDER"));
  const running = sessions.filter((s) => s.state === "running").length;
  row("Chats", `${sessions.length}${running ? `, ${running} working` : ""}`);
  if (w.manager?.on) row("Manager", w.manager.chat ? `${green("on")} ${dim(`${w.manager.model} at ${w.manager.effort} effort, in ${short(w.manager.folder)}`)}` : yellow("not running: remote-harness manager restart"));
  const waiting = sessions.reduce((n, s) => n + s.pendingPermissions + (s.refused?.length ?? 0), 0);
  if (waiting) row("For you", yellow(`${waiting} step(s) wait for your yes: remote-harness approve`));
  if (w.phone?.on) row("Phone", w.phone.problem ? yellow(w.phone.problem) : `${green("on")} ${dim("running chats are in the Claude app too")}`);
  if (hasApp()) row("App", "an app looks after this machine too; it has keys of its own");
}

/** Make a key and show how to use it. */
async function addKey(name: string | undefined) {
  if (!name) throw new Error("usage: remote-harness key add NAME [--can see,ask,…] [--folder DIR]…");
  const caps = values.can === undefined || values.can === "all" ? ALL_CAPS : values.can.split(",").map((c) => {
    const cap = Capability.safeParse(c.trim());
    if (!cap.success) throw new Error(`A key can't “${c.trim()}”: use any of ${ALL_CAPS.join(", ")}`);
    return cap.data;
  });
  const folders = caps.includes("manage") ? (values.folder ?? [WORKSPACE]).map((f) => resolve(f)) : [];
  if (values.folder && !folders.length) throw new Error("--folder is where a key may add projects: it needs `manage` in --can");
  const running = await service.answering();
  const worker = running ? await workerInfo() : undefined;
  const address = addresses(worker ?? {})[0]!;
  const key = issueKey({ name, caps, folders });
  if (values.json) return console.log(JSON.stringify({ name, url: address.url, token: key, reach: address.reach }));
  if (running) await checkAddress(address, key);
  else warn("The service isn't running: `remote-harness setup` starts it.");
  say(`\n${connectionText(worker?.name ?? loadConfig().name, address, key)}`);
}

async function login() {
  if (values["api-key"]) {
    await useClaudeKey(await secret("Paste the key (it stays hidden), then press Enter:"));
    return done("Saved for the service. Chats use it from now on.");
  }
  if (values.code) {
    const claude = await finishLogin(values.code);
    return done(`Claude is signed in${claude.subscription ? ` (${claude.subscription})` : ""}.`);
  }
  if (interactive()) {
    if (await signIn()) done("Claude is signed in.");
    return;
  }
  say(`Open this page and sign in:\n\n  ${await startLogin()}\n\nThen give the code it shows to: remote-harness login --code CODE`);
}

async function update() {
  if (hasApp()) throw new Error("An app looks after this machine, and keeps it at the version it works with: update it from there.");
  step(`Getting the newest version from ${RELEASES}`);
  const r = await fetch(`${RELEASES}/install.sh`);
  if (!r.ok) throw new Error(`Couldn't get ${RELEASES}/install.sh: it answered ${r.status}`);
  const file = join(tmpdir(), `remote-harness-install-${process.pid}.sh`);
  writeFileSync(file, await r.text(), { mode: 0o700 });
  try {
    const run = (cmd: string[]) => Bun.spawn(cmd, { stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exited;
    if (await run(["sh", file, "--update"])) throw new Error("The update failed; what was there is still running.");
    step("Updating Claude Code");
    if (await run(["claude", "update"]).catch(() => 1)) warn("Claude Code didn't update; going on with the one that's here.");
  } finally {
    rmSync(file, { force: true });
  }
}

async function uninstall() {
  if (await service.answering()) {
    const w = await workerInfo();
    if (w.tunnel?.url) {
      await control({ type: "tunnel.set", on: false });
      done("Closed the public address");
    }
  }
  service.uninstall();
  done("Stopped and removed the service");
  // The `remote-harness` command; the program itself stays with the data, as the running copy of it is this one.
  const wrapper = process.env.REMOTE_HARNESS_COMMAND;
  if (wrapper && existsSync(wrapper)) rmSync(wrapper);
  say(`Your projects are untouched. Chats, keys, branches in progress and the program are still in ${short(HOME)}: delete that folder if you don't want them.`);
}

async function main() {
  const [cmd, sub, ...rest] = positionals;
  if (values.version) return console.log(WORKER_VERSION);
  if (values.help || cmd === "help") return console.log(USAGE);
  if (values.yes) dontAsk();
  // What chats were called before.
  if (cmd === "session") return command("chat", sub, rest);
  if (cmd === "sessions") return command("chats", sub, rest);
  return command(cmd, sub, rest);
}

async function command(cmd: string | undefined, sub: string | undefined, rest: string[]) {
  switch (`${cmd ?? ""} ${sub ?? ""}`.trim()) {
    case "":
    case "status":
      return overview();
    case "setup": {
      const reach: Reach | undefined = values.public ? "public" : values.tailnet ? "tailnet" : values.local ? "local" : undefined;
      return setup({ name: values.name, reach, mode: permissionMode(values.mode), key: values.key, manager: managerFlags() });
    }
    // Internal: what the installer should do on this machine, as its exit code.
    case "arrive": {
      const { yes: sayYes, ...asked } = values;
      process.exitCode = await arrive(Object.keys(asked).length > 0, Boolean(sayYes));
      return;
    }
    case "login":
      return login();
    case "key add":
      return addKey(rest[0] ?? values.name);
    case "key list": {
      const keys = localAccess()?.keys ?? [];
      if (!keys.length) say("No keys yet: `remote-harness key add NAME` makes one.");
      for (const k of keys) say(`${bold(k.name)}  ${dim(`${k.caps.length === ALL_CAPS.length ? "everything" : k.caps.join(", ")}${k.folders ? ` · adds projects in ${k.folders.map(short).join(", ")}` : ""}`)}`);
      if (hasApp()) say(dim("The app that looks after this machine has keys of its own, not listed here."));
      return;
    }
    case "key remove":
      return done(`Removed “${removeKey(rest[0] ?? "")}”. It stopped working.`);
    case "manager":
    case "manager on":
    case "manager off":
    case "manager restart": {
      const change = { ...managerFlags(true), ...(sub === "on" ? { on: true } : sub === "off" ? { on: false } : {}) };
      const running = await service.answering();
      let m: ManagerStatus;
      if (sub === "restart") m = ((await control({ type: "manager.restart" })) as { manager: ManagerStatus }).manager;
      else if (Object.keys(change).length) m = await setManager(change);
      else m = running ? ((await workerInfo()).manager ?? { ...MANAGER_DEFAULTS, restarts: [] }) : { ...MANAGER_DEFAULTS, ...loadConfig().manager, restarts: [] };
      const { sessions } = running ? ((await control({ type: "sessions.list" })) as { sessions: SessionSummary[] }) : { sessions: [] };
      return printManager(m, sessions);
    }
    case "phone":
    case "phone on":
    case "phone off": {
      const status = sub ? ((await control({ type: "phone.set", on: sub === "on" })) as { phone: PhoneStatus }).phone : (await workerInfo()).phone;
      if (!status?.on) return say("The chats aren't in the Claude app. `remote-harness phone on` puts them there.");
      const { sessions } = (await control({ type: "sessions.list" })) as { sessions: SessionSummary[] };
      const there = sessions.filter((s) => s.phoneUrl);
      if (status.problem) say(yellow(`It's on, but Claude Code can't put the chats there: ${status.problem}`));
      else say(`${green("On")}: every running chat is in the Claude app, under Code, and on claude.ai/code.`);
      for (const s of there) say(`  ${s.title} ${dim(s.phoneUrl!)}`);
      return;
    }
    case "approve":
      return approve();
    case "chat open":
      return openChat(rest[0] ?? "");
    case "tunnel on": {
      const { url } = await control({ type: "tunnel.set", on: true });
      return done(`Public address: ${url}`);
    }
    case "tunnel off":
      await control({ type: "tunnel.set", on: false });
      return done("Closed the public address");
    case "defaults": {
      const mode = permissionMode(values.mode ?? values["permission-mode"]);
      const effort = values.effort ? EffortLevel.parse(values.effort) : undefined;
      const now = changeLocal((l) => {
        const next = { ...l.spawnDefaults, ...(mode ? { permissionMode: mode } : {}), ...(values.model !== undefined ? { model: values.model || undefined } : {}), ...(values.effort !== undefined ? { effort } : {}) };
        return { ...l, spawnDefaults: next };
      }).spawnDefaults;
      say(`New chats: mode ${bold(now?.permissionMode ?? "default")} · model ${bold(now?.model ?? "Claude Code's default")} · effort ${bold(now?.effort ?? "the model's default")}`);
      if (hasApp()) say(dim("The app that looks after this machine has its own setting, which wins."));
      return;
    }
    case "logs":
      return console.log(existsSync(service.LOG_FILE) ? readFileSync(service.LOG_FILE, "utf8").trimEnd().split("\n").slice(-60).join("\n") : "(no log yet)");
    case "update":
      return update();
    case "uninstall":
      return uninstall();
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
      const [name, folder] = rest;
      if (!name) throw new Error("usage: remote-harness project add NAME [FOLDER]");
      const repoPath = folder ? resolve(folder) : join(WORKSPACE, name);
      const mode = permissionMode(values["permission-mode"]) ?? "default";
      // Through the service when it runs, so it sees the change; else straight into the config.
      if (await service.answering()) {
        const { project } = (await control({ type: "projects.add", name, repoPath, base: values.base, permissionMode: mode, plain: true })) as { project: ProjectInfo };
        return done(`${bold(project.name)}: ${placeOf(project)}`);
      }
      if (!isRepo(repoPath)) throw new Error("The service isn't running: `remote-harness service ensure` starts it.");
      await assertRepo(repoPath);
      return done(`${bold(name)}: ${placeOf(addProject(loadConfig(), name, repoPath, values.base ?? "main", mode))}`);
    }
    case "project remove": {
      const name = rest[0] ?? "";
      if (!loadConfig().projects.some((p) => p.name === name)) throw new Error(`No project “${name}”`);
      await control({ type: "projects.remove", name });
      return done(`${name} isn't a project any more. Its folder is as it was.`);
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
      for (const p of loadConfig().projects) say(`${bold(p.name)}  ${placeOf(p)}`);
      return;
    case "chats": {
      const { sessions } = await control({ type: "sessions.list" });
      return printSessions(sessions);
    }
    case "chat new": {
      const [project, ...words] = rest;
      if (!project || !words.length) throw new Error("usage: remote-harness chat new PROJECT TEXT…");
      const { session } = await control({ type: "session.create", project, prompt: words.join(" "), branch: values.branch });
      return printSessions([session]);
    }
    case "chat send": {
      const [id, ...words] = rest;
      await control({ type: "session.send", sessionId: await resolveId(id ?? ""), text: words.join(" ") });
      return;
    }
    case "chat stop":
      await control({ type: "session.stop", sessionId: await resolveId(rest[0] ?? "") });
      return;
    case "chat close":
    case "chat cleanup":
      await control({ type: "session.cleanup", sessionId: await resolveId(rest[0] ?? ""), deleteBranch: values["delete-branch"] });
      return;
    default:
      console.error(`No such command: ${[cmd, sub].filter(Boolean).join(" ")}\n`);
      console.log(USAGE);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`${process.stderr.isTTY ? "\n" : ""}error: ${(err as Error).message ?? err}`);
  process.exit(1);
});
