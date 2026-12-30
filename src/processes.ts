// What runs on this machine and what it takes: the process table, memory, load and disk, and which processes belong
// to which chat. For the manager chat (caretaker.ts), and to stop a chat with everything it started.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statfsSync } from "node:fs";
import { cpus, loadavg, totalmem, uptime } from "node:os";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

export interface Proc {
  pid: number;
  parent: number;
  /** Resident memory, in bytes. */
  memory: number;
  /** Percent of one CPU. */
  cpu: number;
  command: string;
  /** The chat whose Claude Code started it, as its environment says (Linux only): also after its parent has gone. */
  chat?: string;
}

/** Set for a chat's Claude Code and so for everything it starts. */
const CHAT_VARIABLE = "HARNESS_CHAT";

/**
 * How a chat's Claude Code starts, so that chats can't take the machine down with them: at a lower priority than the
 * worker, and first in line when Linux runs out of memory and has to end something. Everything they start inherits
 * both. Without it, one chat too many and the worker (and its MCP) stops answering along with the rest.
 */
const GIVE_WAY = '{ echo 800 > /proc/self/oom_score_adj; } 2>/dev/null; command -v nice >/dev/null 2>&1 && exec nice -n 10 "$@"; exec "$@"';

/** Start a chat's Claude Code; `first` keeps the worker's own priority (the manager has to work when nothing else does). */
export function startClaude(o: SpawnOptions, chat: string, first: boolean): SpawnedProcess & { pid?: number } {
  const [command, args] = first ? [o.command, o.args] : ["/bin/sh", ["-c", GIVE_WAY, "sh", o.command, ...o.args]];
  const child = spawn(command, args, { cwd: o.cwd, env: { ...o.env, [CHAT_VARIABLE]: chat }, stdio: ["pipe", "pipe", "pipe"], signal: o.signal });
  child.stderr.on("data", (line) => process.stderr.write(`[${chat.slice(0, 8)}] ${line}`));
  return child as unknown as SpawnedProcess & { pid?: number };
}

const text = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return ""; // gone meanwhile, or someone else's
  }
};

let page = 0;
const pageSize = () => (page ||= Number(Bun.which("getconf") ? Bun.spawnSync(["getconf", "PAGESIZE"]).stdout.toString() : 0) || 4096);

/** Linux: from /proc, as `ps` differs between distributions. `ticks` is the CPU time used so far. */
function procTable(): (Proc & { ticks: number })[] {
  const list: (Proc & { ticks: number })[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const stat = text(`/proc/${name}/stat`);
    // The name, in brackets, may hold spaces and brackets itself: the fields start after the last one.
    const end = stat.lastIndexOf(")");
    if (end < 0) continue;
    const f = stat.slice(end + 2).split(" ");
    if (f[0] === "Z") continue; // over, only not collected by its parent yet
    const command = text(`/proc/${name}/cmdline`).replace(/\0+$/, "").replaceAll("\0", " ") || `[${stat.slice(stat.indexOf("(") + 1, end)}]`;
    const chat = text(`/proc/${name}/environ`).split("\0").find((v) => v.startsWith(`${CHAT_VARIABLE}=`))?.slice(CHAT_VARIABLE.length + 1);
    list.push({ pid: Number(name), parent: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), memory: Number(f[21]) * pageSize(), cpu: 0, command, ...(chat ? { chat } : {}) });
  }
  return list;
}

/** Every process; on Linux `sample` ms are spent measuring their CPU use (0: not measured). */
export async function processes(sample = 0): Promise<Proc[]> {
  if (process.platform === "linux") {
    const before = sample ? new Map(procTable().map((p) => [p.pid, p.ticks])) : undefined;
    if (before) await Bun.sleep(sample);
    return procTable().map(({ ticks, ...p }) => {
      const was = before?.get(p.pid);
      // A tick is 10 ms on every Linux this runs on.
      return { ...p, cpu: was === undefined ? 0 : Math.round(((ticks - was) * 10 * 100) / sample) };
    });
  }
  const out = await new Response(Bun.spawn(["ps", "-axo", "pid=,ppid=,rss=,pcpu=,args="], { stdout: "pipe", stderr: "ignore" }).stdout).text();
  return out.split("\n").flatMap((line) => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), memory: Number(m[3]) * 1024, cpu: Math.round(Number(m[4])), command: m[5]! }] : [];
  });
}

/** `pid` and everything under it. */
export function tree(all: Proc[], pid: number): Proc[] {
  const children = new Map<number, Proc[]>();
  for (const p of all) children.set(p.parent, [...(children.get(p.parent) ?? []), p]);
  const found = new Map<number, Proc>();
  const visit = (p: Proc | undefined) => {
    if (!p || found.has(p.pid)) return;
    found.set(p.pid, p);
    children.get(p.pid)?.forEach(visit);
  };
  visit(all.find((p) => p.pid === pid));
  return [...found.values()];
}

/**
 * What each running chat (id → its Claude Code's pid) has going, and what it left behind. Never the worker itself nor
 * what it runs under, even when a chat is what started it.
 */
export function byChat(all: Proc[], running: Map<string, number>, self = process.pid): Map<string, Proc[]> {
  const spared = new Set<number>();
  for (let p = all.find((x) => x.pid === self); p && !spared.has(p.pid); p = all.find((x) => x.pid === p!.parent)) spared.add(p.pid);
  const owner = new Map<number, string>();
  for (const [chat, pid] of running) for (const p of tree(all, pid)) if (!spared.has(p.pid)) owner.set(p.pid, chat);
  for (const p of all) if (p.chat && !owner.has(p.pid) && !spared.has(p.pid)) owner.set(p.pid, p.chat);
  const chats = new Map<string, Proc[]>();
  for (const p of all) {
    const chat = owner.get(p.pid);
    if (chat) chats.set(chat, [...(chats.get(chat) ?? []), p]);
  }
  return chats;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** End these processes: ask first, and after `grace` ms end what's still there. Answers how many had to be forced. */
export async function end(pids: number[], grace = 5000): Promise<number> {
  const signal = (list: number[], s: NodeJS.Signals) => {
    for (const pid of list) {
      try {
        process.kill(pid, s);
      } catch {
        // gone already
      }
    }
  };
  signal(pids, "SIGTERM");
  // One that's paused (SIGSTOP) can't hear the request.
  signal(pids, "SIGCONT");
  const until = Date.now() + grace;
  while (Date.now() < until && pids.some(alive)) await Bun.sleep(100);
  const left = pids.filter(alive);
  signal(left, "SIGKILL");
  return left.length;
}

// ---------------------------------------------------------------- the machine

export interface Memory {
  total: number;
  /** What programs can still get: free, or in use for files that can be read again. */
  available: number;
  swap?: { total: number; free: number };
}

/** Linux's memory, or the container's where that has less. */
export function linuxMemory(): Memory {
  const info = text("/proc/meminfo");
  const kb = (name: string) => Number(info.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))?.[1] ?? 0) * 1024;
  const swap = kb("SwapTotal") ? { swap: { total: kb("SwapTotal"), free: kb("SwapFree") } } : {};
  const machine = { total: kb("MemTotal"), available: kb("MemAvailable"), ...swap };
  const limit = Number(text("/sys/fs/cgroup/memory.max"));
  if (!limit || !(limit < machine.total)) return machine;
  const files = text("/sys/fs/cgroup/memory.stat").match(/^inactive_file (\d+)/m)?.[1] ?? 0;
  const available = Math.min(machine.available, Math.max(0, limit - Number(text("/sys/fs/cgroup/memory.current")) + Number(files)));
  return Number(text("/sys/fs/cgroup/memory.swap.max")) > 0 ? { total: limit, available, ...swap } : { total: limit, available };
}

export interface MachineLoad {
  memory: { total: number; available: number };
  swap?: { total: number; free: number };
  /** Average number of processes wanting a CPU over the last minute. */
  load: number;
  cpus: number;
  uptime: number;
  disks: { path: string; total: number; free: number }[];
}

export async function machineLoad(folders: string[]): Promise<MachineLoad> {
  let total = totalmem();
  let available = 0;
  let swap: MachineLoad["swap"];
  if (process.platform === "linux") ({ total, available, swap } = linuxMemory());
  else {
    // What a Mac calls free leaves out everything it would hand over when asked.
    const out = await new Response(Bun.spawn(["memory_pressure", "-Q"], { stdout: "pipe", stderr: "ignore" }).stdout).text().catch(() => "");
    available = (total * Number(out.match(/free percentage:\s*(\d+)/)?.[1] ?? 0)) / 100;
  }
  const disks = new Map<string, MachineLoad["disks"][number]>();
  for (const path of folders) {
    try {
      const s = statfsSync(path);
      // The same disk twice says nothing new.
      disks.set(`${s.blocks}:${s.bfree}`, disks.get(`${s.blocks}:${s.bfree}`) ?? { path, total: s.blocks * s.bsize, free: s.bavail * s.bsize });
    } catch {
      // not there
    }
  }
  return { memory: { total, available }, ...(swap ? { swap } : {}), load: loadavg()[0]!, cpus: cpus().length, uptime: uptime(), disks: [...disks.values()] };
}

/** "512 MB", "3.4 GB". */
export const size = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);
