// Run the worker as a per-user service: launchd on macOS, systemd --user on Linux.
// The service runs `bun <this script> serve`, restarts on crash and starts at login/boot.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HOME } from "./config";

const LABEL = "dev.agent-harness.worker";
const UNIT = "harness-worker.service";
export const LOG_FILE = join(HOME, "worker.log");

function sh(cmd: string[]): { ok: boolean; out: string } {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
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

const unitPath = () => join(homedir(), ".config", "systemd", "user", UNIT);

function unit(): string {
  const quote = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  return `[Unit]
Description=agent-harness worker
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
    for (const cmd of [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", UNIT], ["systemctl", "--user", "restart", UNIT]]) {
      const r = sh(cmd);
      if (!r.ok) throw new Error(`${cmd.join(" ")} failed: ${r.out}`);
    }
    notes.push(`Installed systemd user service ${UNIT}`);
    const linger = sh(["loginctl", "enable-linger", process.env.USER ?? ""]);
    notes.push(
      linger.ok
        ? "Lingering is on, so the worker keeps running after you log out and starts at boot."
        : `Couldn't turn on lingering (${linger.out}). Ask an admin to run \`sudo loginctl enable-linger ${process.env.USER}\` so the worker survives logout.`,
    );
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
    const installed = existsSync(unitPath());
    const r = sh(["systemctl", "--user", "is-active", UNIT]);
    return { installed, running: r.out === "active", detail: r.out || "unknown" };
  }
  return { installed: false, running: false, detail: "unsupported platform" };
}
