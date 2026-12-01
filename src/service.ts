// Run the worker as a per-user service: launchd on macOS, systemd --user on Linux.
// The service runs `bun <this script> serve`, restarts on crash and starts at login/boot.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HOME, paths } from "./config";

const LABEL = "dev.agent-harness.worker";
const UNIT = "harness-worker.service";
export const LOG_FILE = join(HOME, "worker.log");
export const PID_FILE = join(HOME, "worker.pid");
/** Present when the worker runs detached instead of under systemd (Linux without lingering). */
const DETACHED_MARKER = join(HOME, "detached");

function sh(cmd: string[]): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    return { ok: r.exitCode === 0, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
  } catch (e) {
    return { ok: false, out: `${cmd[0]}: ${(e as Error).message}` }; // not installed (e.g. no loginctl)
  }
}

/** The command the service runs: this bun binary and this script (works for the bundled single file too). */
function program(): string[] {
  const script = Bun.main;
  return [process.execPath, script, "serve"];
}

/** PATH for the service: services start with a bare PATH, but sessions need git, gh, claude and friends. */
function servicePath(): string {
  const home = homedir();
  const extra = [`${home}/.local/bin`, `${home}/.bun/bin`, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const current = (process.env.PATH ?? "").split(":").filter(Boolean);
  return [...new Set([...current, ...extra])].join(":");
}

// ---------------------------------------------------------------- macOS

const plistPath = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const uid = () => sh(["id", "-u"]).out;

function plist(): string {
  const args = program().map((a) => `    <string>${escapeXml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${escapeXml(servicePath())}</string>
    <key>HARNESS_HOME</key><string>${escapeXml(HOME)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${escapeXml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${escapeXml(LOG_FILE)}</string>
</dict>
</plist>
`;
}

function escapeXml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** gui/<uid> when someone is logged in at the screen (keychain unlocked), else user/<uid> (e.g. SSH only). */
function launchdDomain(): string {
  const gui = `gui/${uid()}`;
  return sh(["launchctl", "print", gui]).ok ? gui : `user/${uid()}`;
}

// ---------------------------------------------------------------- Linux

function lingering(): boolean {
  return sh(["loginctl", "show-user", process.env.USER ?? "", "-p", "Linger", "--value"]).out === "yes";
}

function startDetached() {
  stopDetached();
  const [bin, ...args] = program();
  const log = openSync(LOG_FILE, "a");
  // detached: its own session (setsid), so nothing that happens to the SSH login reaches it.
  const child = spawn(bin!, args, {
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, PATH: servicePath(), HARNESS_HOME: HOME },
  });
  child.unref();
}

function stopDetached() {
  const pid = readPid();
  if (pid) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}

const unitPath = () => join(homedir(), ".config", "systemd", "user", UNIT);

function unit(): string {
  const quote = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  return `[Unit]
Description=Vovka worker
After=network-online.target

[Service]
ExecStart=${program().map(quote).join(" ")}
Environment=PATH=${servicePath()}
Environment=HARNESS_HOME=${HOME}
Restart=always
RestartSec=5
StandardOutput=append:${LOG_FILE}
StandardError=append:${LOG_FILE}

[Install]
WantedBy=default.target
`;
}

/** True when launchd or systemd started this process (they set XPC_SERVICE_NAME / INVOCATION_ID). */
export function underService(): boolean {
  return process.env.XPC_SERVICE_NAME === LABEL || Boolean(process.env.INVOCATION_ID && process.platform === "linux");
}

// ---------------------------------------------------------------- commands

export function install(): string[] {
  mkdirSync(HOME, { recursive: true });
  const notes: string[] = [];
  if (process.platform === "darwin") {
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    const domain = launchdDomain();
    sh(["launchctl", "bootout", `${domain}/${LABEL}`]);
    writeFileSync(plistPath(), plist());
    const r = sh(["launchctl", "bootstrap", domain, plistPath()]);
    if (!r.ok) throw new Error(`launchctl bootstrap failed: ${r.out}`);
    notes.push(`Installed launchd agent ${LABEL} in ${domain}`);
    if (domain.startsWith("user/")) {
      notes.push("Nobody is logged in at this Mac's screen, so the worker runs outside the login session. If Claude can't read its login from the keychain, log in at the screen once or run `claude setup-token`.");
    }
  } else if (process.platform === "linux") {
    mkdirSync(join(homedir(), ".config", "systemd", "user"), { recursive: true });
    writeFileSync(unitPath(), unit());
    sh(["loginctl", "enable-linger", process.env.USER ?? ""]);
    if (lingering()) {
      rmSync(DETACHED_MARKER, { force: true });
      for (const cmd of [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", UNIT], ["systemctl", "--user", "restart", UNIT]]) {
        const r = sh(cmd);
        if (!r.ok) throw new Error(`${cmd.join(" ")} failed: ${r.out}`);
      }
      notes.push(`Installed systemd user service ${UNIT}; it keeps running after you disconnect and starts at boot.`);
    } else {
      // Without lingering systemd stops user services when the last login ends, i.e. when SSH disconnects.
      // Run detached from any session instead; the app restarts it over SSH if it ever stops.
      writeFileSync(DETACHED_MARKER, "");
      startDetached();
      notes.push(
        `Lingering isn't allowed for ${process.env.USER}, so the worker runs detached instead of under systemd. It keeps running after you disconnect but won't start by itself after a reboot; Vovka restarts it when it connects. An admin can fix that with \`sudo loginctl enable-linger ${process.env.USER}\`.`,
      );
    }
  } else {
    throw new Error(`Running as a service isn't supported on ${process.platform}; run \`harness-worker serve\` yourself.`);
  }
  notes.push(`Logs: ${LOG_FILE}`);
  return notes;
}

export function uninstall(): string[] {
  if (process.platform === "darwin") {
    sh(["launchctl", "bootout", `${launchdDomain()}/${LABEL}`]);
    rmSync(plistPath(), { force: true });
    return [`Removed launchd agent ${LABEL}`];
  }
  if (process.platform === "linux") {
    stopDetached();
    rmSync(DETACHED_MARKER, { force: true });
    sh(["systemctl", "--user", "disable", "--now", UNIT]);
    rmSync(unitPath(), { force: true });
    sh(["systemctl", "--user", "daemon-reload"]);
    return [`Removed systemd user service ${UNIT}`];
  }
  return ["Nothing to remove"];
}

export function restart(): string[] {
  if (process.platform === "darwin") {
    const r = sh(["launchctl", "kickstart", "-k", `${launchdDomain()}/${LABEL}`]);
    if (!r.ok) throw new Error(`launchctl kickstart failed: ${r.out}`);
    return ["Restarted"];
  }
  if (process.platform === "linux") {
    if (existsSync(DETACHED_MARKER)) {
      startDetached();
      return ["Restarted (detached)"];
    }
    const r = sh(["systemctl", "--user", "restart", UNIT]);
    if (!r.ok) throw new Error(`systemctl restart failed: ${r.out}`);
    return ["Restarted"];
  }
  throw new Error("No service to restart");
}

export function status(): { installed: boolean; running: boolean; detail: string } {
  if (process.platform === "darwin") {
    const installed = existsSync(plistPath());
    const r = sh(["launchctl", "print", `${launchdDomain()}/${LABEL}`]);
    return { installed, running: r.ok && /state = running/.test(r.out), detail: installed ? (r.ok ? "loaded" : "not loaded") : "not installed" };
  }
  if (process.platform === "linux") {
    if (existsSync(DETACHED_MARKER)) return { installed: true, running: pidAlive(), detail: pidAlive() ? "running detached" : "stopped" };
    const installed = existsSync(unitPath());
    const r = sh(["systemctl", "--user", "is-active", UNIT]);
    return { installed, running: r.out === "active", detail: r.out || "unknown" };
  }
  return { installed: false, running: false, detail: "unsupported platform" };
}

// ---------------------------------------------------------------- singleton and repair

export function readPid(): number | undefined {
  try {
    const pid = Number(readFileSync(PID_FILE, "utf8").trim());
    return Number.isFinite(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function pidAlive(): boolean {
  const pid = readPid();
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether something accepts connections on the worker's socket (even a worker that's stuck). */
export async function listening(timeoutMs = 1500): Promise<boolean> {
  if (!existsSync(paths.socket)) return false;
  const attempt = Bun.connect({ unix: paths.socket, socket: { data() {}, open(s) { s.end(); } } })
    .then(() => true)
    .catch(() => false);
  return Promise.race([attempt, Bun.sleep(timeoutMs).then(() => false)]);
}

/** Whether a worker answers on the socket right now: it sends its hello. A stuck worker accepts but never does. */
export async function answering(timeoutMs = 2000): Promise<boolean> {
  if (!existsSync(paths.socket)) return false;
  return new Promise<boolean>((done) => {
    const timer = setTimeout(() => done(false), timeoutMs);
    Bun.connect({
      unix: paths.socket,
      socket: {
        data(s) {
          clearTimeout(timer);
          s.end();
          done(true);
        },
        error() {
          clearTimeout(timer);
          done(false);
        },
      },
    }).catch(() => {
      clearTimeout(timer);
      done(false);
    });
  });
}

/**
 * The app's repair step: leave a healthy worker alone, restart an installed one that stopped,
 * install one that's missing. Then wait for it to answer.
 */
export async function ensure(): Promise<string[]> {
  // A worker that was just (re)started needs a moment before it answers; don't restart it again.
  // One that is running but stays silent is stuck, and gets restarted.
  for (let i = 0; i < 6; i++) {
    if (await answering()) return ["The worker is running."];
    if (!status().running) break;
    await Bun.sleep(250);
  }
  const notes = status().installed ? restart() : install();
  for (let i = 0; i < 40; i++) {
    if (await answering()) return [...notes, "The worker is running."];
    await Bun.sleep(250);
  }
  throw new Error(`The worker didn't come up. Last lines of ${LOG_FILE}:\n${tail(LOG_FILE)}`);
}

function tail(file: string, lines = 15): string {
  try {
    return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log yet)";
  }
}
