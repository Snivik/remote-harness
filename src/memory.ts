// What every session on this machine starts out knowing, beyond the repository itself: standing instructions, and
// a memory per project, the facts Claude saved there with the `remember` tool (how to sign in to a service, which
// commands to run).
//
// On its own, this machine keeps both as files: ~/.agent-harness/instructions.md, written by hand, and
// ~/.agent-harness/memory/<project>.md.
//
// Where an app such as Vovka looks after the machine, the app keeps both (the machine may be a throwaway VM; the
// instructions file, if there is one, still applies) and sends them when it connects (`memory.sync`); they're held here in memory only, and what Claude adds goes back to
// the app as an update. Memory files from before the app are taken over by it once (`memory.get`).
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hasApp, owner } from "./access";
import { paths, writeText } from "./config";
import { pushUpdate } from "./retro";

/** Longest memory or instructions kept, in characters; beyond this Claude is asked to consolidate. */
export const MEMORY_LIMIT = 24_000;

let developer = "";
const projects = new Map<string, string>();
/** Called when a project's memory changes here, so the app hears of it promptly. */
let onChange: () => void = () => {};

const read = (file: string) => {
  try {
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
};
const memoryFile = (project: string) => join(paths.memory, `${project.replace(/[^\w.-]/g, "_")}.md`);

/** What applies to every chat here: the app's preferences where there's an app, and this machine's own file. */
export const instructions = () => [hasApp() ? developer : "", read(paths.instructions)].filter((t) => t.trim()).join("\n\n");
export const projectMemory = (project: string) => (hasApp() ? (projects.get(project) ?? "") : read(memoryFile(project)));
export const watchMemory = (listener: () => void) => (onChange = listener);

/** The app's copy: replaces what this machine holds. */
export function syncMemory(next: { developer: string; projects: Record<string, string> }) {
  developer = next.developer;
  projects.clear();
  for (const [name, text] of Object.entries(next.projects)) projects.set(name, text);
}

/** New preferences a retro agreed with the developer: in use here at once (the app keeps them). */
export const usePreferences = (text: string) => {
  developer = text;
};

/** What the memory file for `project` holds, for the app to take over. */
export const legacyProjectMemory = (project: string): string => read(memoryFile(project));

/** Replace a project's memory: in its file, or with an app, here and in the app (which keeps it). */
export function setProjectMemory(project: string, text: string, share?: string) {
  const next = text.trim() ? `${text.trim()}\n` : "";
  if (!hasApp()) {
    if (next) writeText(memoryFile(project), next);
    else rmSync(memoryFile(project), { force: true });
    return;
  }
  projects.set(project, next);
  pushUpdate({ kind: "memory", project, text: next, ...(share ? { share } : {}) });
  onChange();
}

/** Add one fact to a project's memory, dated; `everywhere`, the app adds it on its other machines with this project too. */
export function remember(project: string, note: string, everywhere = true) {
  const line = `- ${note.trim().replace(/\n+/g, " ")} (${new Date().toISOString().slice(0, 10)})`;
  const before = projectMemory(project).trimEnd();
  setProjectMemory(project, `${before ? `${before}\n` : ""}${line}`, everywhere ? line : undefined);
}

// ---------------------------------------------------------------- the prompt

/** The part of a session's system prompt that carries the standing instructions and the project's memory. */
export function memoryPrompt(project: string): string {
  const standing = instructions().trim();
  const memory = projectMemory(project).trim();
  const who = owner();
  const shared = hasApp()
    ? ` A fact reaches this project on every machine ${who} uses; pass \`everywhere: false\` for one that holds only on this machine (its paths, what's installed or signed in here).`
    : "";
  const parts = [
    `## What carries over between sessions
Nothing you learn here reaches the next session unless you save it:
- \`remember\`: save a durable fact about the "${project}" project for future sessions the moment you learn it: which tools and commands to use (e.g. \`gh\` rather than raw git for GitHub), how auth works (gcloud, registries, cloud consoles), test and build commands, conventions, gotchas and their fixes. One fact per call, specific and short. Don't save task progress, anything only this task needs, or secrets.${shared}
Follow the instructions and memory below; where the repository's own CLAUDE.md disagrees, the repository wins for code and ${who}'s preferences win for how to work.`,
  ];
  if (standing) parts.push(`## ${who === "the owner" ? "The owner" : "The developer"}'s preferences\n${standing}`);
  parts.push(memory ? `## What earlier sessions learned about "${project}"\n${memory}` : `## What earlier sessions learned about "${project}"\nNothing yet.`);
  if (memory.length > MEMORY_LIMIT) parts.push(`(This memory is long: when you next save to it, consolidate it with \`rewrite_project_memory\`.)`);
  return parts.join("\n\n");
}
