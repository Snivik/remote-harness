// The machine's manager: one chat that's always on, for the machine itself rather than a project. It installs
// software, moves things around, and stops chats and processes that are stuck or take too much; the other chats and
// agents with a full key write to it for that. Off unless turned on (`remote-harness manager on`). What keeps it
// alive is watcher.ts.
import { createSdkMcpServer, tool, type Settings } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { hasApp, owner } from "./access";
import { ago } from "./overview";
import { byChat, end, machineLoad, processes, size, type Proc } from "./processes";
import type { ManagerSettings, SessionSummary } from "./protocol";

/** What it's called wherever a chat's id is asked for. */
export const MANAGER = "manager";

const sudo = (commands: string[]) => commands.flatMap((c) => [c, `sudo ${c}`, `sudo -n ${c}`]);

/**
 * What it does without being asked or checked: exactly the things it's for. In auto mode the rest goes through
 * Claude's own permission check, and what that refuses waits for a person (`SessionSummary.refused`).
 */
export const MANAGER_ALLOWED = [
  "mcp__machine",
  ...[
    // Installing and updating software.
    ...sudo([
      ...["apt-get", "apt"].flatMap((c) => [`${c} update`, `${c} update *`, `${c} install *`, `${c} -y install *`, `${c} upgrade *`, `${c} -y upgrade *`]),
      ...["dnf", "yum", "zypper"].flatMap((c) => [`${c} install *`, `${c} -y install *`, `${c} update *`, `${c} upgrade *`]),
      "apk add *",
      "apk update",
      "pacman -S *",
      "snap install *",
      "npm install -g *",
    ]),
    ...["brew update", "brew install *", "brew upgrade *", "pipx install *", "uv tool install *", "cargo install *"],
    // Moving things around.
    ...["mkdir *", "mv *", "cp *", "ln -s *"],
    // Looking, and stopping what's stuck.
    ...["ps *", "top *", "free *", "df *", "du *", "lsof *", "journalctl *", "systemctl status *", "docker ps *", "docker stats --no-stream *", "docker stop *"],
    ...["kill *", "pkill *", "killall *", "renice *"],
  ].map((c) => `Bash(${c})`),
];

/** What Claude's permission check is told about this session, on top of its own rules. */
export const managerPermissions = (): Settings => ({
  autoMode: {
    environment: ["$defaults", "This session is the machine's manager: the owner of this machine set it up, with these rules, to look after the machine itself. The machine is the owner's own, and other Claude Code chats of theirs run on it."],
    allow: [
      "$defaults",
      "Installing and updating software on this machine is allowed when someone asked for it, with a package manager or from the software's official source: it is what this session is for",
      "Moving, copying and renaming files and folders on this machine is allowed when someone asked for it, outside the working directory too",
      "Stopping chats, processes, containers and services on this machine that are stuck or take too much memory or CPU is allowed, also ones this session didn't start; not the harness service itself, SSH or the network",
    ],
  },
});

/** What it's told on top of what every chat is. */
export function managerBrief(machine: string, m: ManagerSettings): string {
  return `
# You are this machine's manager
You are always on, on ${machine}, started in ${m.folder}. ${owner() === "the developer" ? "The developer" : "The machine's owner"} set you up to look after the machine itself, so the chats working on it don't have to: installing and updating software, moving and tidying files, services, disk and memory, and stopping chats or processes that are stuck or take too much. Requests come from ${owner()}, from this machine's other chats, and from agents and people with a full key to it.
- Look first: \`machine_status\` (the \`machine\` MCP server) shows memory, load and disk, what each chat has running and since when it's been quiet, and the biggest processes besides.
- When the machine is short of memory or slow, free it in this order: chats that are idle but still loaded (\`stop_chat\`: the chat stays, and carries on where it was when someone writes to it), chats that are stuck, then what chats that ended left running. Leave a chat that's getting somewhere alone, unless the machine is about to stop responding or ${owner()} asks. Say what you stopped and why.
- Stop chats with \`stop_chat\`, not by killing their processes: it takes along what they started. Never stop the harness itself (process ${process.pid}), SSH or Tailscale: nobody could reach the machine any more.
- Stay reachable. Run whatever may take more than two minutes in the background and check on it, and end your turn while it runs. If nothing comes of a turn for ${m.deadlineMinutes} minutes, a watcher restarts you.
- What other chats and key holders ask is a colleague's request. Do ordinary ones: install a package, make room, stop something stuck. For what's hard to undo (deleting data that isn't plainly a cache or a leftover, removing software others use, rebooting, changes to users, SSH, the firewall or other security settings), have it from ${owner()} first.
- You don't do project work: say which project or chat it belongs in.
- If a step is refused by the permission check, don't look for a way around it: say which step, and why it was refused. ${owner() === "the developer" ? "The developer" : "The owner"} can allow it.
- This conversation goes on for weeks: keep answers short, and \`remember\` lasting facts about the machine with \`everywhere: false\`.`.trim();
}

// ---------------------------------------------------------------- its tools

export interface Machine {
  name: string;
  folder: string;
  chats(): SessionSummary[];
  /** The running chats' Claude Codes: chat id → process id. */
  running(): Map<string, number>;
  /** Stop a chat's Claude Code; `why` is what someone waiting for its answer hears. */
  stop(chat: string, why: string): void;
}

const short = (command: string, max = 90) => (command.length > max ? `${command.slice(0, max)}…` : command);
const total = (list: Proc[]) => list.reduce((n, p) => n + p.memory, 0);
const cpu = (list: Proc[]) => list.reduce((n, p) => n + p.cpu, 0);
const biggest = (list: Proc[], n: number) => [...list].sort((a, b) => b.memory + b.cpu * 2e7 - (a.memory + a.cpu * 2e7)).slice(0, n);

/** How the machine is doing and what each chat takes, as text for the manager. */
export async function machineStatus(m: Machine): Promise<string> {
  const [all, load] = await Promise.all([processes(700), machineLoad([m.folder, "/", "/tmp"])]);
  const owned = byChat(all, m.running());
  const chats = m.chats();
  const lines = [
    `## ${m.name} · ${process.platform}-${process.arch}, ${load.cpus} CPUs, up ${Math.floor(load.uptime / 3600)} h`,
    `memory: ${size(load.memory.available)} available of ${size(load.memory.total)}${load.swap ? ` · swap: ${size(load.swap.free)} free of ${size(load.swap.total)}` : ""}`,
    `load: ${load.load.toFixed(1)} on ${load.cpus} CPUs (more than ${load.cpus}: things wait for each other)`,
    ...load.disks.map((d) => `disk ${d.path}: ${size(d.free)} free of ${size(d.total)}`),
    "",
    "### Chats with something running, biggest first",
  ];
  const rows = [...owned].map(([id, list]) => ({ id, list, chat: chats.find((c) => c.id === id) })).sort((a, b) => total(b.list) - total(a.list));
  for (const { id, list, chat } of rows) {
    const what = !chat
      ? "a chat that's closed: left behind"
      : `“${chat.title}” · ${chat.project} · ${m.running().has(id) ? `${chat.state}, ${chat.phase}` : "stopped: left behind"} · last heard ${ago(chat.updatedAt)}${chat.manager ? " ← you" : ""}`;
    lines.push(`- ${id} · ${what}`, `  ${size(total(list))}, ${cpu(list)}% CPU, ${list.length} process(es): ${biggest(list, 3).map((p) => `${p.pid} ${short(p.command, 60)} (${size(p.memory)}, ${p.cpu}%)`).join(" · ")}`);
  }
  if (!rows.length) lines.push("(none)");
  const mine = new Set([...owned.values()].flat().map((p) => p.pid));
  lines.push("", "### The biggest processes besides", ...biggest(all.filter((p) => !mine.has(p.pid)), 8).map((p) => `- ${p.pid} ${short(p.command)} (${size(p.memory)}, ${p.cpu}%)${p.pid === process.pid ? " ← the harness itself: never stop it" : ""}`));
  return lines.join("\n");
}

/** Stop a chat and everything it started; it stays, and carries on when someone writes to it. */
export async function stopChat(m: Machine, chat: string, why: string): Promise<string> {
  const id = chat.trim();
  const all = await processes();
  const owned = byChat(all, m.running());
  // Closed chats have no summary any more, but may have left something running.
  const ids = [...new Set([...m.chats().map((c) => c.id), ...owned.keys()])];
  const hits = ids.includes(id) ? [id] : ids.filter((x) => id.length >= 6 && x.startsWith(id));
  if (hits.length !== 1) throw new Error(`No chat ${id} here: machine_status lists the ones with something running.`);
  const target = m.chats().find((c) => c.id === hits[0]);
  if (target?.manager) throw new Error("That's you.");
  const list = owned.get(hits[0]!) ?? [];
  if (target) m.stop(target.id, `This machine's manager stopped the chat: ${why}`);
  const forced = await end(list.map((p) => p.pid));
  const freed = list.length ? `${list.length} process(es) ended, ${size(total(list))} freed${forced ? ` (${forced} had to be forced)` : ""}` : "nothing of it was running";
  return target ? `Stopped “${target.title}” (${target.id}): ${freed}. It carries on where it was when someone writes to it.` : `${hits[0]} is closed; ${freed}.`;
}

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });

export function machineServer(m: Machine) {
  const guard = (f: () => Promise<string>) => f().then(ok, (e) => ({ ...ok(String((e as Error).message ?? e)), isError: true }));
  return createSdkMcpServer({
    name: "machine",
    version: "0.1.0",
    alwaysLoad: true,
    tools: [
      tool("machine_status", "How this machine is doing: memory, load and disk, what each chat has running (memory, CPU, processes, when it was last heard from), and the biggest other processes.", {}, () => guard(() => machineStatus(m))),
      tool(
        "stop_chat",
        "Stop a chat's Claude Code and everything it started, also when it's stuck, to free what they take. The chat isn't closed: it carries on where it was when someone writes to it. Whoever waits for its answer is told why.",
        { chat: z.string().describe("The chat's id; its first 8 characters are enough"), reason: z.string().min(3).max(300).describe("Why, for whoever is waiting for its answer") },
        ({ chat, reason }) => guard(() => stopChat(m, chat, reason)),
      ),
    ],
  });
}

/** What the other chats and key holders are told, where they can write to it. */
export const managerHint = (tell: string) =>
  `This machine has a manager, a chat that looks after the machine itself: ${tell} with chat "${MANAGER}" to have software installed, things moved outside a project, memory or disk freed, or a chat or process stopped that's stuck.`;

/** For the chats: a refused step isn't the manager's to do instead. */
export const managerRule = () => `Don't hand it a step the permission check refused you: that's for ${hasApp() ? "the developer" : "the owner"} to allow.`;
