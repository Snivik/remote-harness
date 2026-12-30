// Guided setup: Claude Code, the service, signing in, how agents reach this machine, and a key for the first one.
// Every step looks first and does only what's missing, so running it again is how to change or repair things. With
// nobody at the terminal it takes the defaults (or the flags), and ends with what's left for a person to do.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeStatus, ManagerSettings, PermissionMode, WorkerInfo } from "./protocol";
import { createServer } from "node:net";
import { changeLocal, localAccess, MCP_PORT } from "./access";
import { loadConfig, paths, readEnv, saveConfig, setEnv } from "./config";
import { addresses, claudeCommand, issueKey, REACH, tryConnection, type Address } from "./keys";
import { claudeStatus, WORKER_VERSION } from "./machine";
import { request } from "./server";
import * as service from "./service";
import { claudePath } from "./session";
import { asRoot, signInHere, signInLink, startDaemon, tailscale, tailscaleStatus } from "./tailscale";
import { ask, bold, choose, cyan, dim, done, heading, interactive, say, secret, step, warn, yes } from "./ui";

export type Reach = "public" | "tailnet" | "local";

export interface SetupOptions {
  name?: string;
  reach?: Reach;
  mode?: PermissionMode;
  /** Name of the key to make; without one, a key is made only when there's none yet. */
  key?: string;
  /** The chat that looks after the machine itself: how to run it. */
  manager?: Partial<ManagerSettings>;
}

/** Where projects go unless said otherwise; agents may add their own there. */
export const WORKSPACE = join(process.env.HOME ?? "~", "workspace");

const control = (command: unknown) => request(paths.socket, command) as Promise<any>;
export const workerInfo = async (): Promise<WorkerInfo> => ((await control({ type: "worker.info" })) as { worker: WorkerInfo }).worker;

async function run(cmd: string[], seconds: number, show = false, cwd?: string): Promise<{ ok: boolean; out: string }> {
  const child = Bun.spawn(cmd, {
    ...(cwd ? { cwd } : {}),
    stdin: show ? "inherit" : "ignore",
    stdout: show ? "inherit" : "pipe",
    stderr: show ? "inherit" : "pipe",
    env: { ...process.env, ...readEnv() },
  });
  const timer = setTimeout(() => child.kill(), seconds * 1000);
  const text = (s: unknown) => (s instanceof ReadableStream ? new Response(s).text() : Promise.resolve(""));
  const [out, err, code] = await Promise.all([text(child.stdout), text(child.stderr), child.exited]);
  clearTimeout(timer);
  return { ok: code === 0, out: `${out}${err}`.trim() };
}

/** Run someone's install script, as their own instructions say to. */
async function runScript(url: string, shell: string, show = false) {
  const get = Bun.which("curl") ? `curl -fsSL ${url}` : `wget -qO- ${url}`;
  const r = await run(["sh", "-c", `${get} | ${shell}`], 900, show);
  if (!r.ok) throw new Error(`The installer from ${url} failed.${r.out ? `\n${r.out.split("\n").slice(-12).join("\n")}` : ""}`);
}

// ---------------------------------------------------------------- Claude Code

async function haveClaude() {
  heading("Claude Code");
  if (!claudePath()) {
    step("Installing it, with Anthropic's installer (claude.ai/install.sh)");
    await runScript("https://claude.ai/install.sh", "bash");
    if (!claudePath()) throw new Error("Claude Code's installer finished, but there's no `claude` in ~/.local/bin. Install it yourself (https://code.claude.com/docs), then run `remote-harness setup` again.");
  }
  done(`Claude Code ${claudeStatus().version ?? ""} is installed`);
}

/** Ask Claude for one word: the only sure way to know the sign-in works. */
async function claudeAnswers(): Promise<string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "remote-harness-"));
  try {
    const r = await run([claudePath()!, "-p", "Reply with the single word: ok", "--model", "haiku", "--max-turns", "1"], 90, false, dir);
    return r.ok ? undefined : r.out.split("\n").slice(-3).join("\n") || "it didn't answer in time";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Keep a key for Claude for the service: an API key, or a long-lived token from `claude setup-token`. */
export async function useClaudeKey(key: string) {
  if (!/^sk-ant-\S{20,}$/.test(key)) throw new Error("That doesn't look like an Anthropic API key or a token from `claude setup-token` (they start with sk-ant-)");
  const token = key.startsWith("sk-ant-oat");
  setEnv("CLAUDE_CODE_OAUTH_TOKEN", token ? key : undefined);
  setEnv("ANTHROPIC_API_KEY", token ? undefined : key);
  service.restart();
  await service.ensure();
}

/** The link to sign Claude in with; `finishLogin` takes the code that page gives. */
export const startLogin = async () => ((await control({ type: "claude.login.start" })) as { url: string }).url;
export const finishLogin = async (code: string) => ((await control({ type: "claude.login.finish", code })) as { claude: ClaudeStatus }).claude;

export async function signIn(): Promise<boolean> {
  const how = await choose(
    "Claude isn't signed in here. How should it be?",
    [
      { value: "link", label: "With a Claude account", about: "opens a page in your browser, on any device" },
      { value: "key", label: "With an API key", about: "or a token from `claude setup-token`" },
      { value: "later", label: "Later", about: "chats can't run until then" },
    ],
    "link",
  );
  if (how === "later") return false;
  for (;;) {
    try {
      if (how === "key") await useClaudeKey(await secret("Paste it (it stays hidden), then press Enter:"));
      else {
        say(`\nOpen this page and sign in:\n\n  ${cyan(await startLogin())}\n`);
        await finishLogin(await ask("Paste the code it gives you:"));
      }
      return true;
    } catch (e) {
      warn(String((e as Error).message ?? e));
      if (!(await yes("Try again?"))) return false;
    }
  }
}

// ---------------------------------------------------------------- the service

const free = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

/**
 * The port agents connect to: the usual one, or the next free one when something else has it, such as another
 * user's remote-harness. Kept, so addresses stay the same; this process takes it up when it's run again.
 */
async function settlePort(): Promise<boolean> {
  if (process.env.HARNESS_PEER_PORT) setEnv("HARNESS_PEER_PORT", String(MCP_PORT));
  if (readEnv().HARNESS_PEER_PORT || (await free(MCP_PORT))) return false;
  let port = MCP_PORT + 1;
  while (!(await free(port))) port++;
  setEnv("HARNESS_PEER_PORT", String(port));
  warn(`Something else uses port ${MCP_PORT} here, so this uses ${port}`);
  return true;
}

async function startService(name: string | undefined) {
  heading("Service");
  const cfg = loadConfig();
  if (name) cfg.name = name;
  saveConfig(cfg);
  const running = (await service.answering()) ? await workerInfo().catch(() => undefined) : undefined;
  // The installer just put this program in place: what runs may be the one from before, whatever its version says.
  const fresh = Boolean(process.env.REMOTE_HARNESS_INSTALLING);
  if (running && running.version === WORKER_VERSION && service.status().installed && !name && !fresh) {
    done("It's running already");
    return;
  }
  // Another version, or another name: start this one.
  if (running && service.status().installed) service.restart();
  else for (const note of service.install()) if (!note.startsWith("Logs:") && !note.startsWith("Installed")) warn(note);
  await service.ensure();
  done(`Running in the background as ${bold(cfg.name)}${service.status().detail === "running detached" ? "" : ", and starts again after a reboot"}`);
}

/** Somewhere to work from the start: one plain folder, when there's no project yet. */
async function firstProject() {
  if ((await workerInfo()).projects.length) return;
  await control({ type: "projects.add", name: "workspace", repoPath: WORKSPACE, plain: true });
  done(`Chats work in ${bold(WORKSPACE.replace(process.env.HOME ?? "\0", "~"))} ${dim("(add others with `remote-harness project add`)")}`);
}

const MODES: { value: PermissionMode; label: string; about: string }[] = [
  { value: "auto", label: "Work on their own", about: "Claude checks each step itself and stops at risky ones" },
  { value: "acceptEdits", label: "Edit files, but ask before running commands", about: "your agent gets the questions" },
  { value: "default", label: "Ask before each change or command", about: "your agent gets the questions" },
];

async function chooseMode(mode: PermissionMode | undefined) {
  const now = localAccess()?.spawnDefaults;
  if (!mode && now?.permissionMode) return;
  if (!mode && interactive()) heading("Permissions");
  const picked = mode ?? (await choose("How much may chats do without asking?", MODES, "auto"));
  changeLocal((l) => ({ ...l, spawnDefaults: { ...l.spawnDefaults, permissionMode: picked } }));
}

// ---------------------------------------------------------------- how agents reach it

/** Install Tailscale if need be and sign in. Answers what's left for a person to do, if anything. */
async function haveTailscale(): Promise<string | undefined> {
  if (!tailscale()) {
    if (process.platform !== "linux") return "Install Tailscale (https://tailscale.com/download), sign in, and run `remote-harness setup` again.";
    const sudo = asRoot(interactive());
    if (!sudo) return "Install Tailscale as an admin (`curl -fsSL https://tailscale.com/install.sh | sh`), then run `remote-harness setup` again.";
    if (!(await yes("This needs Tailscale (free for personal use), which isn't here. Install it?"))) return "Install Tailscale (https://tailscale.com/download/linux), then run `remote-harness setup` again.";
    step("Installing Tailscale, with its own installer (tailscale.com/install.sh)");
    // On screen when someone's there: it may ask for their password.
    await runScript("https://tailscale.com/install.sh", "sh", interactive());
  }
  await startDaemon();
  if (tailscaleStatus().up) return undefined;
  if (interactive()) {
    say("\nSign in to Tailscale (or make an account) at the link it shows. It carries on by itself once you have.");
    if (await signInHere()) return undefined;
    return "Sign in to Tailscale (`sudo tailscale up`), then run `remote-harness setup` again.";
  }
  const link = await signInLink();
  return link && `Open this link to add this machine to your Tailscale network: ${link}\n     Then run the same setup command again: remote-harness setup --yes ${process.argv.includes("--public") ? "--public" : "--tailnet"}`;
}

/** Wait for the service to notice the machine's Tailscale address (it looks once a minute; a restart looks now). */
async function noticeTailscale() {
  if ((await workerInfo()).peer) return;
  service.restart();
  await service.ensure();
}

/** Sets up how agents get here; resolves to what was picked, and what a person still has to do for it. */
async function chooseReach(reach: Reach | undefined): Promise<{ want: Reach; left?: string }> {
  const now = await workerInfo();
  const have: Reach = now.tunnel?.url ? "public" : now.peer ? "tailnet" : "local";
  heading("Connection");
  const want =
    reach ??
    (await choose<Reach>(
      "Where will your agents connect from?",
      [
        { value: "public", label: "Anywhere", about: "a public https address through Tailscale; only a key gets in" },
        { value: "tailnet", label: "My Tailscale network", about: "only your own devices can reach it" },
        { value: "local", label: "This machine only", about: "agents running here, or over an SSH tunnel" },
      ],
      interactive() && have === "local" ? "public" : have,
    ));
  if (want === "local") {
    if (now.tunnel?.url) {
      await control({ type: "tunnel.set", on: false });
      done("Closed the public address");
    }
    return { want };
  }
  // Without Tailscale the rest still works: say what's left rather than stop here.
  const left = await haveTailscale().catch((e) => `${String((e as Error).message ?? e)}\n     Then run \`remote-harness setup\` again.`);
  if (left) return { want, left };
  done("Tailscale is connected");
  await noticeTailscale();
  if (want === "tailnet") {
    if (now.tunnel?.url) {
      await control({ type: "tunnel.set", on: false });
      done("Closed the public address");
    }
    return { want };
  }
  for (;;) {
    try {
      const { url } = (await control({ type: "tunnel.set", on: true })) as { url: string };
      done(`Public address: ${bold(url)}`);
      return { want };
    } catch (e) {
      const why = String((e as Error).message ?? e);
      if (!interactive()) return { want, left: `The public address isn't open yet: ${why}\n     Then run the same setup command again.` };
      warn(why);
      if (!(await yes("Try again?"))) return { want, left: "Open the public address when you're ready: `remote-harness tunnel on`. Your key works there too." };
    }
  }
}

// ---------------------------------------------------------------- the key

/** The key and how to use it, as text to copy. */
export function connectionText(machine: string, address: Address, key: string): string {
  return [
    `${bold("Connect Claude Code")} ${dim("(run this where your agent runs)")}`,
    "",
    `  ${claudeCommand(machine, address.url, key)}`,
    "",
    `${bold("Any other agent")} ${dim("(an MCP server over HTTP, with a bearer token)")}`,
    "",
    `  URL:   ${address.url}`,
    `  Token: ${key}`,
    "",
    dim(`This is the only time the key is shown. It lets whoever has it run Claude, and so commands, on this machine.`),
  ].join("\n");
}

/** Ask the MCP for its tools at `address`; a new public address can take a while to be known everywhere. */
export async function checkAddress(address: Address, key: string) {
  const until = Date.now() + (address.reach === "internet" ? 45_000 : 5_000);
  for (;;) {
    try {
      const tools = await tryConnection(address.url, key);
      done(`It answers at ${address.url} (${tools.length} tools)`);
      return;
    } catch (e) {
      if (Date.now() > until) {
        warn(
          address.reach === "internet"
            ? `The public address doesn't answer yet (${(e as Error).message}). A new one can take up to 10 minutes; the details below stay the same.`
            : `It doesn't answer at ${address.url}: ${(e as Error).message}`,
        );
        return;
      }
      await Bun.sleep(2500);
    }
  }
}

export async function setup(options: SetupOptions) {
  if (process.platform !== "linux" && process.platform !== "darwin") throw new Error(`It runs on Linux and macOS, not ${process.platform}`);
  /** What only a person can do, when nobody is there to do it now. */
  const left: string[] = [];

  if (!(await service.answering()) && (await settlePort())) {
    // This process has the old port in hand: carry on in a new one.
    const again = Bun.spawn([process.execPath, Bun.main, ...process.argv.slice(2)], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    process.exitCode = await again.exited;
    return;
  }
  say(bold("Remote harness") + dim(` ${WORKER_VERSION}`));
  say("Runs Claude Code on this machine, and lets your agents use it over MCP.");
  await haveClaude();
  await chooseMode(options.mode);
  await startService(options.name);
  await firstProject();
  if (options.manager) {
    const { manager } = await control({ type: "manager.set", ...options.manager });
    if (manager.on) done(`The manager is on: ${manager.model} at ${manager.effort} effort, in ${manager.folder}`);
  }

  heading("Claude sign-in");
  let claude = (await workerInfo()).claude;
  if (!claude?.loggedIn && interactive() && (await signIn())) claude = (await workerInfo()).claude;
  if (claude?.loggedIn) {
    step("Checking that Claude answers");
    const wrong = await claudeAnswers();
    if (wrong) {
      warn(`Claude is signed in but doesn't answer: ${wrong}`);
      left.push("Sign Claude in again: `remote-harness login`, or with an API key: `remote-harness login --api-key`.");
    } else done("Claude is signed in and answers");
  } else {
    warn("Claude isn't signed in yet");
    left.push("Sign Claude in: `remote-harness login` gives a link to open, then `remote-harness login --code CODE` takes the code from that page.\n     Or with an API key: `remote-harness login --api-key`, with the key typed in or piped to it.");
  }

  const { want, left: reachLeft } = await chooseReach(options.reach);
  if (reachLeft) {
    warn("Agents elsewhere can't reach it yet");
    left.push(reachLeft);
  }

  const worker = await workerInfo();
  const wanted = ({ public: "internet", tailnet: "tailnet", local: "machine" } as const)[want];
  const there = addresses(worker);
  const address = there.find((a) => a.reach === wanted) ?? there[0]!;
  const keys = localAccess()?.keys ?? [];
  // A key is shown once: not before there's an address to go with it, when nobody is at the terminal.
  const ready = interactive() || (!reachLeft && address.reach === wanted);
  const known = keys.some((k) => k.name === options.key);
  if (known) warn(`The key “${options.key}” was made before, and can't be shown again. To replace it: \`remote-harness key remove "${options.key}"\`, then \`remote-harness key add "${options.key}"\`.`);
  let key: string | undefined;
  if ((options.key && !known && ready) || (!options.key && !keys.length && ready) || (!options.key && interactive() && keys.length && (await yes(`There ${keys.length === 1 ? "is a key" : `are ${keys.length} keys`} already (${keys.map((k) => k.name).join(", ")}). Make another?`, false)))) {
    const name = options.key ?? (await ask("\nA name for the key (who or what will use it)?", keys.length ? `agent-${keys.length + 1}` : "agent"));
    key = issueKey({ name, folders: [WORKSPACE] });
    await checkAddress(address, key);
  }

  if (address.reach === "machine" && !options.reach && !interactive()) {
    left.push("To let agents elsewhere connect: `remote-harness setup --yes --public` (a public https address) or `--tailnet` (your Tailscale network only). The key above works there too.");
  }

  heading(left.length ? "Almost there" : "Ready");
  if (key) say(`${connectionText(worker.name, address, key)}\n`);
  else if (keys.length) say(`Your keys: ${keys.map((k) => k.name).join(", ")}. Make another with \`remote-harness key add NAME\`.\n`);
  if (left.length) {
    say(bold("Still to do"));
    left.forEach((l, i) => say(`  ${i + 1}. ${l}`));
    if (!key && !keys.length) say(`  ${left.length + 1}. The key for your agent comes last: that same setup command shows it once the address works.`);
    say();
  }
  say(dim("`remote-harness` shows how it's doing; `remote-harness help` lists the rest."));
}
