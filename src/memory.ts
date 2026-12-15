// What every session on this machine starts out knowing, beyond the repository itself:
//
// * the developer's preferences: one prompt the person writes in the app, e.g. "use gh rather than raw git";
// * a memory per project: facts Claude learned working there (how gcloud auth works, which commands to run),
//   added with the `remember` tool as it goes; a retro can rewrite it.
//
// The app keeps both (a machine may be a throwaway VM) and sends them here when it connects (`memory.sync`);
// this machine holds them in memory only. What Claude adds goes back to the app as an update, the only thing
// kept on disk here until the app has it. Both go into each session's system prompt when Claude starts.
//
// Machines from before kept memory in files (~/.agent-harness/memory/<project>.md); the app takes those over
// once (`memory.get`), and they're no longer written.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./config";
import { pushUpdate } from "./retro";

/** Longest memory or instructions kept, in characters; beyond this Claude is asked to consolidate. */
export const MEMORY_LIMIT = 24_000;

let developer = "";
const projects = new Map<string, string>();
/** Called when a project's memory changes here, so the app hears of it promptly. */
let onChange: () => void = () => {};

export const developerInstructions = () => developer;
export const projectMemory = (project: string) => projects.get(project) ?? "";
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

/** What the memory file for `project` held, from before the app kept memory. */
export function legacyProjectMemory(project: string): string {
  const file = join(paths.memory, `${project.replace(/[^\w.-]/g, "_")}.md`);
  try {
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

/** Replace a project's memory here, and tell the app (which keeps it). */
export function setProjectMemory(project: string, text: string, share?: string) {
  const next = text.trim() ? `${text.trim()}\n` : "";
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

/** The part of a session's system prompt that carries the developer's instructions and the project's memory. */
export function memoryPrompt(project: string): string {
  const developer = developerInstructions().trim();
  const memory = projectMemory(project).trim();
  const parts = [
    `## How Vovka remembers
Every session runs in a fresh worktree, so nothing you learn here carries over unless you save it:
- \`remember\`: save a durable fact about the "${project}" project for future sessions the moment you learn it: which tools and commands to use (e.g. \`gh\` rather than raw git for GitHub), how auth works (gcloud, registries, cloud consoles), test and build commands, conventions, gotchas and their fixes. One fact per call, specific and short. Don't save task progress or anything only this task needs. A fact reaches this project on every machine the developer uses; pass \`everywhere: false\` for one that holds only on this machine (its paths, what's installed or signed in here).
Follow the instructions and memory below; where the repository's own CLAUDE.md disagrees, the repository wins for code and the developer's preferences win for how to work.`,
  ];
  if (developer) parts.push(`## The developer's preferences\n${developer}`);
  parts.push(memory ? `## What earlier sessions learned about "${project}"\n${memory}` : `## What earlier sessions learned about "${project}"\nNothing yet.`);
  if (memory.length > MEMORY_LIMIT) parts.push(`(This memory is long: when you next save to it, consolidate it with \`rewrite_project_memory\`.)`);
  return parts.join("\n\n");
}
