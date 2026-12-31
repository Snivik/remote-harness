// What the installer finds on the machine it came to, and what it should do there: set up, only update, or leave things
// alone. It runs from the program just brought, before anything is replaced.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hasApp, localAccess } from "./access";
import { HOME, paths } from "./config";
import { WORKER_VERSION } from "./machine";
import type { SessionSummary } from "./protocol";
import { request } from "./server";
import * as service from "./service";
import { workerInfo } from "./setup";
import { bold, interactive, say, warn, yes } from "./ui";

export interface Found {
  /** An app such as Vovka looks after this machine, and brings the version it works with. */
  app: boolean;
  /** The service is installed. */
  service: boolean;
  /** It answers, and is the very program the installer brought. */
  current: boolean;
  /** Keys made here. Setup makes the first as its last step, so none means it didn't finish. */
  keys: number;
  /** Chats in the middle of a turn, which a restart cuts off. */
  working: number;
}

export type Next = "setup" | "update" | "nothing" | "leave to app";

/** `asked`: the installer was told how to set things up (`--public`, `--name` …), not only to install. */
export function nextStep(found: Found, asked: boolean): Next {
  if (found.app) return "leave to app";
  if (!found.service || !found.keys || asked) return "setup";
  return found.current ? "nothing" : "update";
}

/** How the installer's shell script hears it. */
export const EXIT: Record<Exclude<Next, "leave to app">, number> = { setup: 0, update: 10, nothing: 11 };

async function look(): Promise<{ found: Found; version?: string }> {
  const answers = await service.answering();
  const info = answers ? await workerInfo().catch(() => undefined) : undefined;
  const list = answers ? await (request(paths.socket, { type: "sessions.list" }) as Promise<{ sessions: SessionSummary[] }>).catch(() => undefined) : undefined;
  let same = false;
  try {
    same = readFileSync(join(HOME, "bin", "harness-worker.js")).equals(readFileSync(Bun.main));
  } catch {
    // nothing here yet
  }
  return {
    version: info?.version,
    found: {
      app: hasApp(),
      service: service.status().installed,
      current: same && info?.version === WORKER_VERSION,
      keys: localAccess()?.keys.length ?? 0,
      working: list?.sessions.filter((s) => s.state === "running").length ?? 0,
    },
  };
}

/** Says what's here, asks before cutting off chats at work, and resolves to the exit code for the installer. */
export async function arrive(asked: boolean, sayYes: boolean): Promise<number> {
  const { found, version } = await look();
  const next = nextStep(found, asked);
  if (next === "leave to app") throw new Error("An app such as Vovka looks after this machine already, and keeps it at the version it works with. Nothing was changed: update it, and make keys for agents, from there.");
  if (next === "nothing") {
    say(`remote-harness ${WORKER_VERSION} is here already, and running. Nothing to do; \`remote-harness setup\` changes how it's set up.`);
    return EXIT.nothing;
  }
  if (next === "update") say(`remote-harness ${version ? `${version} ` : ""}is here already: updating it to ${WORKER_VERSION}. Its chats, keys and settings stay.`);
  if (found.working && !found.current && !sayYes) {
    const chats = found.working === 1 ? "1 chat is" : `${found.working} chats are`;
    warn(`${bold(`${chats} working right now.`)} This stops what ${found.working === 1 ? "it's" : "they're"} doing; a chat goes on where it was with its next message.`);
    if (!interactive()) throw new Error("Nothing was changed. Wait until they're done, or add --yes to go ahead now.");
    if (!(await yes("Go ahead?", false))) {
      say("Nothing was changed.");
      return EXIT.nothing;
    }
  }
  return EXIT[next];
}
