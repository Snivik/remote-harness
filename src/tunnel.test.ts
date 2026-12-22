import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HARNESS_HOME ??= mkdtempSync(join(tmpdir(), "harness-tunnel-"));
const { MCP_PORT } = await import("./access");
const { refreshTunnel, setTunnel, tunnel, tunnelPort, tunnelsTo } = await import("./tunnel");

const host = "box.tail1.ts.net";
const web = (port: number, mount: string, proxy: string, open = true) => ({
  TCP: { [port]: { HTTPS: true } },
  Web: { [`${host}:${port}`]: { Handlers: { [mount]: { Proxy: proxy } } } },
  ...(open ? { AllowFunnel: { [`${host}:${port}`]: true } } : {}),
});

// A stand-in for Tailscale's command: answers `status` with a file, and logs the rest.
const dir = mkdtempSync(join(tmpdir(), "fake-tailscale-"));
const cli = join(dir, "tailscale");
const [status, after, calls, says] = ["status.json", "after.json", "calls", "says"].map((f) => join(dir, f)) as [string, string, string, string];
writeFileSync(
  cli,
  `#!/bin/sh
if [ "$2" = status ]; then cat "${status}"; exit 0; fi
echo "$@" >> "${calls}"
if [ -f "${says}" ]; then cat "${says}"; exec sleep 30; fi
cp "${after}" "${status}"
`,
);
chmodSync(cli, 0o755);
const before = process.env.HARNESS_TAILSCALE;
process.env.HARNESS_TAILSCALE = cli;
afterAll(() => {
  if (before === undefined) delete process.env.HARNESS_TAILSCALE;
  else process.env.HARNESS_TAILSCALE = before;
  rmSync(dir, { recursive: true, force: true });
});
const now = (config: unknown, then: unknown = {}) => {
  writeFileSync(status, JSON.stringify(config));
  writeFileSync(after, JSON.stringify(then));
};
const called = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
beforeEach(() => {
  for (const f of [calls, says]) rmSync(f, { force: true });
});

test("finds the tunnel to the MCP, however it was opened", () => {
  const url = (c: object) => tunnelsTo(c, 47217).map((t) => t.url);
  expect(url(web(443, "/mcp", "http://127.0.0.1:47217/mcp"))).toEqual([`https://${host}/mcp`]);
  // By hand: `tailscale funnel 47217`, on another port, in a terminal.
  expect(url(web(443, "/", "http://127.0.0.1:47217"))).toEqual([`https://${host}/mcp`]);
  expect(url(web(8443, "/vovka", "http://localhost:47217"))).toEqual([`https://${host}:8443/vovka/mcp`]);
  expect(tunnelsTo({ Foreground: { abc: web(443, "/", "http://127.0.0.1:47217") } }, 47217)[0]!.foreground).toBe(true);
  // Only on the tailnet, or something else.
  expect(url(web(443, "/", "http://127.0.0.1:47217", false))).toEqual([]);
  expect(url(web(443, "/", "http://127.0.0.1:3000"))).toEqual([]);
  expect(url({})).toEqual([]);
});

test("never opens a port that serves something to the tailnet only", () => {
  expect(tunnelPort({})).toBe(443);
  expect(tunnelPort(web(443, "/", "http://127.0.0.1:3000", false))).toBe(8443);
  expect(tunnelPort(web(443, "/", "http://127.0.0.1:3000"))).toBe(443);
  expect(tunnelPort(web(443, "/mcp", "http://127.0.0.1:3000"))).toBe(8443);
  expect(tunnelPort({ TCP: { 443: { TCPForward: "x" }, 8443: {}, 10000: {} } })).toBeUndefined();
});

test("opens and closes the tunnel, only /mcp", async () => {
  const open = web(443, "/mcp", `http://127.0.0.1:${MCP_PORT}/mcp`);
  now({}, open);
  expect(await setTunnel(true)).toEqual({ url: `https://${host}/mcp` });
  expect(called()).toEqual([`funnel --bg --https=443 --set-path=/mcp http://127.0.0.1:${MCP_PORT}/mcp`]);
  // Already open: nothing to do.
  await setTunnel(true);
  expect(called()).toHaveLength(1);
  now(open, {});
  expect(await setTunnel(false)).toEqual({});
  expect(called().at(-1)).toBe("funnel --https=443 --set-path=/mcp off");
  expect(tunnel()).toEqual({});
});

test("notices a tunnel opened by hand, and won't claim to close one in a terminal", async () => {
  now({ Foreground: { abc: web(443, "/", `http://127.0.0.1:${MCP_PORT}`) } });
  expect(await refreshTunnel()).toBe(true);
  expect(await refreshTunnel()).toBe(false);
  expect(tunnel().url).toBe(`https://${host}/mcp`);
  await expect(setTunnel(false)).rejects.toThrow("stop it there");
});

test("passes on Tailscale's link when the tailnet doesn't allow tunnels, without waiting", async () => {
  now({});
  writeFileSync(says, "Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n   https://login.tailscale.com/f/funnel?node=abc\n");
  const started = Date.now();
  const failed = await setTunnel(true).catch((e: Error) => e);
  expect((failed as Error).message).toEndWith("https://login.tailscale.com/f/funnel?node=abc");
  expect(Date.now() - started).toBeLessThan(3000);
});
