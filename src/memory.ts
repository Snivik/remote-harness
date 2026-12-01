// What every session on this machine starts out knowing, beyond the repository itself:
//
// * the developer's instructions: one prompt the person writes in the app (the app keeps it and pushes it to
//   every machine), e.g. "use gh rather than raw git for anything GitHub";
// * a memory per project: facts Claude learned working there (how gcloud auth works, which commands to run),
//   added with the `remember` tool as it goes; a retro can rewrite it.
//
// Both go into each session's system prompt when Claude starts (or resumes). Claude Code's own memory doesn't
// carry across sessions here: every session runs in its own worktree, which Claude Code sees as a new project.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./config";

/** Longest memory or instructions kept, in characters; beyond this Claude is asked to consolidate. */
export const MEMORY_LIMIT = 24_000;

function readText(file: string): string {
  try {
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

function writeText(file: string, text: string) {
  mkdirSync(paths.memory, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

const projectFile = (project: string) => join(paths.memory, `${project.replace(/[^\w.-]/g, "_")}.md`);

export const developerInstructions = () => readText(paths.developer);
export const setDeveloperInstructions = (text: string) => writeText(paths.developer, text.trim() ? `${text.trim()}\n` : "");

export const projectMemory = (project: string) => readText(projectFile(project));

/** Replace a project's memory; the version before is kept next to it (`<project>.md.prev`). */
export function setProjectMemory(project: string, text: string) {
  const file = projectFile(project);
  const before = readText(file);
  if (before) writeText(`${file}.prev`, before);
  writeText(file, text.trim() ? `${text.trim()}\n` : "");
}

/** Add one fact to a project's memory, dated. */
export function remember(project: string, note: string) {
  const line = `- ${note.trim().replace(/\n+/g, " ")} (${new Date().toISOString().slice(0, 10)})`;
  const before = projectMemory(project).trimEnd();
  writeText(projectFile(project), `${before ? `${before}\n` : ""}${line}\n`);
}

// ---------------------------------------------------------------- the prompt

/** The part of a session's system prompt that carries the developer's instructions and the project's memory. */
export function memoryPrompt(project: string): string {
  const developer = developerInstructions().trim();
  const memory = projectMemory(project).trim();
  const parts = [
    `## How Vovka remembers
Every session runs in a fresh worktree, so nothing you learn here carries over unless you save it:
- \`remember\`: save a durable fact about the "${project}" project for future sessions the moment you learn it: which tools and commands to use (e.g. \`gh\` rather than raw git for GitHub), how auth works (gcloud, registries, cloud consoles), test and build commands, conventions, gotchas and their fixes. One fact per call, specific and short. Don't save task progress or anything only this task needs.
Follow the instructions and memory below; where the repository's own CLAUDE.md disagrees, the repository wins for code and the developer's preferences win for how to work.`,
  ];
  if (developer) parts.push(`## The developer's preferences\n${developer}`);
  parts.push(memory ? `## What earlier sessions learned about "${project}"\n${memory}` : `## What earlier sessions learned about "${project}"\nNothing yet.`);
  if (memory.length > MEMORY_LIMIT) parts.push(`(This memory is long: when you next save to it, consolidate it with \`rewrite_project_memory\`.)`);
  return parts.join("\n\n");
}
