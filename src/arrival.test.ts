// What the installer does on a machine, given what's there.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HARNESS_HOME = mkdtempSync(join(tmpdir(), "harness-arrival-"));
const { nextStep } = await import("./arrival");

const fresh = { app: false, service: false, current: false, keys: 0, working: 0 };
const old = { ...fresh, service: true, keys: 1 };

test("a new machine, or one where setup didn't finish, is set up", () => {
  expect(nextStep(fresh, false)).toBe("setup");
  expect(nextStep({ ...old, keys: 0 }, false)).toBe("setup");
  expect(nextStep({ ...old, keys: 0, current: true }, false)).toBe("setup");
});

test("one that's set up only gets the new version, and nothing when it has that", () => {
  expect(nextStep(old, false)).toBe("update");
  expect(nextStep({ ...old, current: true }, false)).toBe("nothing");
});

test("saying how to set it up sets it up again", () => {
  expect(nextStep(old, true)).toBe("setup");
  expect(nextStep({ ...old, current: true }, true)).toBe("setup");
});

test("one an app looks after is left to the app", () => {
  for (const asked of [false, true]) expect(nextStep({ ...old, app: true }, asked)).toBe("leave to app");
  expect(nextStep({ ...fresh, app: true }, false)).toBe("leave to app");
});
