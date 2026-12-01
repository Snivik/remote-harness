// What the app shows beside a chat's context meter: the machine's Claude plan usage (the 5-hour and weekly
// windows, extra-usage credits) and the chat's cost; and the slash commands a session offers.
//
// Plan usage comes from Claude Code's /usage data (an experimental SDK call). When that fails, the rate-limit
// events Claude Code sends during turns still say how full each window is.
import type { SDKControlGetUsageResponse, SDKRateLimitInfo, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import type { CommandInfo, Usage, UsageWindow } from "@harness/protocol";

/**
 * Claude Code's commands, each marked as its own (/compact, /clear, …) or a skill (the developer's, the
 * project's, a plugin's or one bundled with Claude Code), by the skill names it gave. Commands that only work in
 * a terminal are left out.
 */
export function toCommands(commands: SlashCommand[], skills: ReadonlySet<string>, terminalOnly: ReadonlySet<string> = new Set()): CommandInfo[] {
  return commands
    .filter((c) => !terminalOnly.has(c.name) && !c.name.startsWith("__"))
    .map((c) => ({
      name: c.name,
      description: c.description,
      ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
      ...(c.aliases?.length ? { aliases: c.aliases } : {}),
      kind: skills.has(c.name) || !c.builtin ? ("skill" as const) : ("claude" as const),
    }));
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly, Opus",
  seven_day_sonnet: "Weekly, Sonnet",
};

type RawWindow = { utilization: number | null; resets_at: string | null } | null | undefined;

/** Claude Code's /usage data, for the app. Extra-usage credits come in cents. */
export function toUsage(raw: SDKControlGetUsageResponse, chatCost?: number, chatLines?: { added: number; removed: number }): Usage {
  const limits = raw.rate_limits;
  const windows: UsageWindow[] = [];
  if (limits) {
    for (const key of Object.keys(WINDOW_LABELS)) {
      const w = (limits as Record<string, RawWindow>)[key];
      if (w) windows.push({ key, label: WINDOW_LABELS[key]!, used: w.utilization, resetsAt: w.resets_at });
    }
    for (const m of limits.model_scoped ?? []) {
      // Skip a model already shown from its own window above.
      if (windows.some((w) => w.label === `Weekly, ${m.display_name}`)) continue;
      windows.push({ key: `model:${m.display_name}`, label: `Weekly, ${m.display_name}`, used: m.utilization, resetsAt: m.resets_at });
    }
  }
  const extra = limits?.extra_usage;
  const cents = (n: number | null) => (n === null ? null : n / 100);
  return {
    plan: raw.subscription_type,
    limitsAvailable: raw.rate_limits_available && windows.length > 0,
    windows,
    ...(extra
      ? { extra: { enabled: extra.is_enabled, limit: cents(extra.monthly_limit), used: cents(extra.used_credits), currency: extra.currency ?? "USD" } }
      : {}),
    ...(chatCost !== undefined
      ? { chat: { costUsd: chatCost, ...(chatLines ? { linesAdded: chatLines.added, linesRemoved: chatLines.removed } : {}) } }
      : {}),
    source: "usage",
    at: new Date().toISOString(),
  };
}

/** The last rate-limit event Claude Code sent for each window, on this machine. */
export type RateLimits = Map<string, SDKRateLimitInfo>;

export function noteRateLimit(limits: RateLimits, info: SDKRateLimitInfo) {
  if (info.rateLimitType) limits.set(info.rateLimitType, info);
}

/** What the rate-limit events alone say: how full each window is, when it resets. */
export function usageFromEvents(limits: RateLimits, chatCost?: number): Usage {
  const windows: UsageWindow[] = [];
  for (const [key, info] of limits) {
    const label = WINDOW_LABELS[key];
    if (!label) continue;
    windows.push({
      key,
      label,
      // Events give a fraction (0–1), as the API's headers do; windows here are percentages.
      used: info.utilization === undefined ? null : Math.round((info.utilization <= 1 ? info.utilization * 100 : info.utilization) * 10) / 10,
      resetsAt: info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : null,
    });
  }
  return {
    plan: null,
    limitsAvailable: windows.length > 0,
    windows,
    ...(chatCost !== undefined ? { chat: { costUsd: chatCost } } : {}),
    source: "events",
    at: new Date().toISOString(),
  };
}
