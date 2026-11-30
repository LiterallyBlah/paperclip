import { describe, expect, it } from "vitest";
import type { AiConnectionRouterRequest } from "@paperclipai/plugin-sdk";
import { BASE_COOLDOWN_MS, DEFAULT_RETRY_MS, MAX_COOLDOWN_MS, accountKey, isQuotaFailure, limitApplies, namedReset, nextCooldown, providerResetFromText, routeAiConnection, type Cooldown } from "../src/policy.js";

type Candidate = AiConnectionRouterRequest["candidates"][number];
type Limit = NonNullable<Candidate["usage"]>["limits"][number];

const NOW = "2026-01-01T00:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
const ids = ["member-a", "member-b", "member-c"];

function limit(usedPercent: number | null, extra: Partial<Limit> = {}): Limit {
  return { id: "window", label: "Window", scope: null, windowDurationSeconds: 18_000, resetsAt: null, usedPercent, remainingPercent: null, used: null, limit: null, remaining: null, unit: null, limitReached: null, allowed: null, ...extra };
}
function candidate(id: string, limits?: Limit[], model = "claude-sonnet-5", runtimeModel?: string): Candidate {
  const binding = { mode: "delegated" as const, provider: "anthropic" as const, method: "subscription" as const, connectionId: `conn-${id}`, grantId: `grant-${id}` };
  return {
    member: { id, binding, profile: { provider: "acpx", acpxAgent: "claude", model } } as Candidate["member"],
    runtimeConfig: runtimeModel ? { model: runtimeModel } : {}, notes: [],
    ...(limits ? { usage: { connectionId: binding.connectionId, grantId: binding.grantId, provider: "anthropic", method: "subscription", status: "ok", checkedAt: NOW, source: null, planType: null, limits, overage: null } } : {}),
  };
}
function request(candidates: Candidate[], extra: Partial<AiConnectionRouterRequest> = {}, mode: "round_robin" | "usage_aware" = "usage_aware"): AiConnectionRouterRequest {
  return {
    companyId: "company", agentId: "agent", taskKey: "task", lastMemberId: null, cursorVersion: 0, memberOrder: ids, now: NOW,
    pool: { id: "pool", companyId: "company", pluginKey: "router", revision: 1, name: "Pool", enabled: true, mode, thresholdPercent: 90, members: candidates.map(c => c.member) },
    candidates, ...extra,
  };
}
const cooling = (id: string, minutes: number): [string, Cooldown] => [accountKey(candidate(id).member.binding), { until: at(minutes), strikes: 1 }];

describe("routeAiConnection", () => {
  const all = () => ids.map(id => candidate(id));
  it.each([
    { name: "starts at the first member without a cursor", last: null, expected: "member-a" },
    { name: "rotates after lastMemberId", last: "member-a", expected: "member-b" },
    { name: "wraps around memberOrder", last: "member-c", expected: "member-a" },
    { name: "restarts when lastMemberId was removed", last: "removed", expected: "member-a" },
  ])("round robin $name", ({ last, expected }) => {
    expect(routeAiConnection(request(all(), { lastMemberId: last }, "round_robin"), new Map())).toEqual({ kind: "selected", memberId: expected });
  });

  it.each([
    { name: "skips a member at the threshold", usage: [[limit(90)], [limit(10)]], expected: "member-b", skip: "Usage at or above 90%" },
    { name: "skips a member reporting limitReached", usage: [[limit(5, { limitReached: true })], [limit(10)]], expected: "member-b", skip: "At a provider usage limit" },
    { name: "skips a member reporting allowed: false", usage: [[limit(5, { allowed: false })], [limit(10)]], expected: "member-b", skip: "At a provider usage limit" },
    { name: "skips a same-model limit", usage: [[limit(10), limit(100, { scope: "model:sonnet" })], [limit(10)]], expected: "member-b", skip: "At a provider usage limit" },
    { name: "ignores another model's limit", usage: [[limit(10), limit(100, { scope: "model:opus" })], [limit(10)]], expected: "member-a", skip: undefined },
    { name: "ignores a feature-scoped limit", usage: [[limit(10), limit(100, { scope: "surface:chat" })], [limit(10)]], expected: "member-a", skip: undefined },
    { name: "derives usage from remainingPercent", usage: [[limit(null, { remainingPercent: 5 })], [limit(10)]], expected: "member-b", skip: "Usage at or above 90%" },
  ])("usage_aware $name", ({ usage, expected, skip }) => {
    const result = routeAiConnection(request([candidate("member-a", usage[0]), candidate("member-b", usage[1])], { memberOrder: ids.slice(0, 2) }), new Map());
    expect(result).toMatchObject({ kind: "selected", memberId: expected });
    expect(result.skipped?.["member-a"]).toBe(skip);
  });

  it("orders unknown usage after known headroom but never treats it as exhausted or as 0 %", () => {
    const unknownFirst = [candidate("member-a"), candidate("member-b", [limit(50)])];
    expect(routeAiConnection(request(unknownFirst, { memberOrder: ids.slice(0, 2) }), new Map())).toEqual({ kind: "selected", memberId: "member-b" });
    const failedProbe = { ...candidate("member-a", []), usage: { ...candidate("member-a", [])!.usage!, status: "error" as const } };
    expect(routeAiConnection(request([failedProbe, candidate("member-b", [limit(95)])], { memberOrder: ids.slice(0, 2) }), new Map())).toMatchObject({ kind: "selected", memberId: "member-a" });
  });

  // BLA-6714: Paperclip's usage read for a Claude account can come back `rate_limited`, so the router sees no usage at all.
  describe("blind usage checks", () => {
    // The host's failed-check shapes: rate limited, backed off, other errors, unavailable; a timed-out probe leaves no usage.
    const shapes = {
      rate_limited: { status: "error", errorCode: "rate_limited" },
      backed_off: { status: "error", errorCode: "rate_limited", retryAt: "2026-01-01T00:10:00.000Z" },
      error: { status: "error", errorCode: "provider_unavailable" },
      unavailable: { status: "unavailable", errorCode: "connection_unavailable" },
      timed_out: null,
    } as const;
    const blind = (id: string, shape: keyof typeof shapes = "rate_limited") => {
      const base = candidate(id, []);
      const failure = shapes[shape];
      return (failure ? { ...base, usage: { ...base.usage!, ...failure } } : candidate(id)) as Candidate;
    };
    const pair = ["acf2aa34", "cdba2d1e"];

    it("(a) skips a blind member with a quota cool-down and selects the other blind member", () => {
      const cooldowns = new Map([[accountKey(blind("acf2aa34").member.binding), { until: "2026-12-04T06:00:00.000Z", strikes: 1 }]]);
      for (const lastMemberId of [null, "acf2aa34", "cdba2d1e"]) {
        const result = routeAiConnection(request([blind("acf2aa34"), blind("cdba2d1e")], { memberOrder: pair, lastMemberId }), cooldowns);
        expect(result).toMatchObject({ kind: "selected", memberId: "cdba2d1e", skipped: { acf2aa34: expect.stringContaining("2026-12-04T06:00:00.000Z") } });
      }
    });

    it.each(["rate_limited", "backed_off", "error", "unavailable", "timed_out"] as const)("(b) prefers a member with known headroom over a %s check, whatever the rotation", (status) => {
      for (const lastMemberId of [null, "cdba2d1e"]) {
        expect(routeAiConnection(request([blind("acf2aa34", status), candidate("cdba2d1e", [limit(40)])], { memberOrder: pair, lastMemberId }), new Map()))
          .toEqual({ kind: "selected", memberId: "cdba2d1e" });
      }
      // Also in round robin, where a readable check has no threshold to apply.
      expect(routeAiConnection(request([blind("acf2aa34", status), candidate("cdba2d1e", [limit(40)])], { memberOrder: pair }, "round_robin"), new Map()))
        .toEqual({ kind: "selected", memberId: "cdba2d1e" });
    });

    it("prefers a readable check without percentages over a blind one", () => {
      expect(routeAiConnection(request([blind("acf2aa34"), candidate("cdba2d1e", [])], { memberOrder: pair }), new Map())).toEqual({ kind: "selected", memberId: "cdba2d1e" });
    });

    it("keeps a pool of only blind members working, in rotation", () => {
      expect(routeAiConnection(request([blind("acf2aa34"), blind("cdba2d1e")], { memberOrder: pair }), new Map())).toEqual({ kind: "selected", memberId: "acf2aa34" });
      expect(routeAiConnection(request([blind("acf2aa34"), blind("cdba2d1e")], { memberOrder: pair, lastMemberId: "acf2aa34" }), new Map())).toEqual({ kind: "selected", memberId: "cdba2d1e" });
    });

    it("returns exhausted at the earliest cool-down end when every blind member is cooling", () => {
      const cooldowns = new Map([cooling("member-a", 120), cooling("member-b", 45)]);
      const result = routeAiConnection(request([blind("member-a"), blind("member-b")], { memberOrder: ids.slice(0, 2) }), cooldowns);
      expect(result).toMatchObject({ kind: "exhausted", retryAt: at(45) });
    });

    it("(e) releases a cooling blind pin (exhausted) so the host can move the task; the same member unpinned routes elsewhere", () => {
      const cooldowns = new Map([[accountKey(blind("acf2aa34").member.binding), { until: "2026-12-04T06:00:00.000Z", strikes: 1 }]]);
      const now = "2026-11-30T09:00:00.000Z";
      expect(routeAiConnection(request([blind("acf2aa34")], { memberOrder: pair, pinnedMemberId: "acf2aa34", now }), cooldowns))
        .toMatchObject({ kind: "exhausted", retryAt: "2026-12-04T06:00:00.000Z" });
      // The host's failover routes the other members with no pin (server test: ai-connection-router-reference-plugin).
      expect(routeAiConnection(request([blind("cdba2d1e")], { memberOrder: pair, now }), cooldowns)).toMatchObject({ kind: "selected", memberId: "cdba2d1e" });
    });
  });

  it("applies hard limits in round_robin mode but not the threshold", () => {
    const result = routeAiConnection(request([candidate("member-a", [limit(100)]), candidate("member-b", [limit(95)])], { memberOrder: ids.slice(0, 2) }, "round_robin"), new Map());
    expect(result).toEqual({ kind: "selected", memberId: "member-b", skipped: { "member-a": "At a provider usage limit" } });
  });

  it("skips a member during its learned cool-down and selects it once the cool-down has passed", () => {
    expect(routeAiConnection(request(all()), new Map([cooling("member-a", 30)]))).toMatchObject({ kind: "selected", memberId: "member-b" });
    expect(routeAiConnection(request(all()), new Map([cooling("member-a", -1)]))).toEqual({ kind: "selected", memberId: "member-a" });
  });

  it("names members the host did not offer and returns unavailable when none is offered", () => {
    expect(routeAiConnection(request([candidate("member-b")]), new Map())).toEqual({ kind: "selected", memberId: "member-b", skipped: { "member-a": "Not available for this agent", "member-c": "Not available for this agent" } });
    expect(routeAiConnection(request([]), new Map())).toMatchObject({ kind: "unavailable" });
  });

  it("returns exhausted with the earliest known reset when every member is blocked", () => {
    const result = routeAiConnection(request([
      candidate("member-a", [limit(100, { resetsAt: at(90) })]),
      candidate("member-b", [limit(95, { resetsAt: at(45) })]),
      candidate("member-c"),
    ]), new Map([cooling("member-c", 60)]));
    expect(result).toMatchObject({ kind: "exhausted", retryAt: at(45) });
    expect(Object.keys(result.kind === "exhausted" ? result.skipped : {})).toEqual(ids);
  });

  it("waits until both the usage reset and the cool-down have passed, or 15 minutes when no reset is known", () => {
    const both = routeAiConnection(request([candidate("member-a", [limit(100, { resetsAt: at(20) })])], { memberOrder: ["member-a"] }), new Map([cooling("member-a", 50)]));
    expect(both).toMatchObject({ kind: "exhausted", retryAt: at(50) });
    const unknownReset = routeAiConnection(request([candidate("member-a", [limit(100)]), candidate("member-b", [limit(99)])], { memberOrder: ids.slice(0, 2) }), new Map());
    expect(unknownReset).toMatchObject({ kind: "exhausted", retryAt: at(DEFAULT_RETRY_MS / 60_000) });
  });

  it("retries a member with no known reset after 15 minutes even when another member has a later known reset", () => {
    const mixed = routeAiConnection(request([candidate("member-a", [limit(100)]), candidate("member-b")], { memberOrder: ids.slice(0, 2) }), new Map([cooling("member-b", 7 * 24 * 60)]));
    expect(mixed).toMatchObject({ kind: "exhausted", retryAt: at(DEFAULT_RETRY_MS / 60_000) });
    const expired = routeAiConnection(request([candidate("member-a", [limit(100, { resetsAt: at(-5) })]), candidate("member-b")], { memberOrder: ids.slice(0, 2) }), new Map([cooling("member-b", 60)]));
    expect(expired).toMatchObject({ kind: "exhausted", retryAt: at(DEFAULT_RETRY_MS / 60_000) });
  });

  it("keeps a later known cool-down on the same member whose usage reset is unknown", () => {
    const result = routeAiConnection(request([candidate("member-a", [limit(100)])], { memberOrder: ["member-a"] }), new Map([cooling("member-a", 120)]));
    expect(result).toMatchObject({ kind: "exhausted", retryAt: at(120) });
    const pin = routeAiConnection(request([candidate("member-a", [limit(100)])], { memberOrder: ["member-a"], pinnedMemberId: "member-a" }), new Map([cooling("member-a", 120)]));
    expect(pin).toMatchObject({ kind: "exhausted", retryAt: at(120) });
  });

  // Shaped as the host's usage read emits legacy per-model windows: the limit ID is the scope.
  const legacy = (id: string, usedPercent: number) => limit(usedPercent, { id, label: id, scope: id, windowDurationSeconds: 604_800, resetsAt: at(60), unit: "percent" });
  it.each([
    { name: "a Sonnet weekly hard limit skips a Sonnet member", scope: "seven_day_sonnet", model: "claude-sonnet-5", used: 100, pinned: false, expected: { kind: "selected", memberId: "member-b", skipped: { "member-a": "At a provider usage limit" } } },
    { name: "an Opus weekly hard limit skips an Opus member", scope: "seven_day_opus", model: "claude-opus-5", used: 100, pinned: false, expected: { kind: "selected", memberId: "member-b", skipped: { "member-a": "At a provider usage limit" } } },
    { name: "a Sonnet weekly threshold skips a Sonnet member", scope: "seven_day_sonnet", model: "claude-sonnet-5", used: 95, pinned: false, expected: { kind: "selected", memberId: "member-b", skipped: { "member-a": "Usage at or above 90%" } } },
    { name: "an Opus weekly hard limit does not skip a Sonnet member", scope: "seven_day_opus", model: "claude-sonnet-5", used: 100, pinned: false, expected: { kind: "selected", memberId: "member-a" } },
    { name: "a Sonnet weekly hard limit does not skip an Opus member", scope: "seven_day_sonnet", model: "claude-opus-5", used: 100, pinned: false, expected: { kind: "selected", memberId: "member-a" } },
    { name: "a pin waits at a Sonnet weekly hard limit", scope: "seven_day_sonnet", model: "claude-sonnet-5", used: 100, pinned: true, expected: { kind: "exhausted", retryAt: at(60), skipped: { "member-a": "At a provider usage limit" } } },
    { name: "a pin waits at an Opus weekly hard limit", scope: "seven_day_opus", model: "claude-opus-5", used: 100, pinned: true, expected: { kind: "exhausted", retryAt: at(60), skipped: { "member-a": "At a provider usage limit" } } },
    { name: "a pin is kept above a Sonnet weekly threshold", scope: "seven_day_sonnet", model: "claude-sonnet-5", used: 95, pinned: true, expected: { kind: "selected", memberId: "member-a" } },
    { name: "a pin is kept at another model's weekly hard limit", scope: "seven_day_opus", model: "claude-sonnet-5", used: 100, pinned: true, expected: { kind: "selected", memberId: "member-a" } },
  ])("legacy model windows: $name", ({ scope, model, used, pinned, expected }) => {
    const candidates = [candidate("member-a", [limit(10, { resetsAt: at(300) }), legacy(scope, used)], model), candidate("member-b", [limit(10)], model)];
    const result = routeAiConnection(request(candidates, { memberOrder: ids.slice(0, 2), ...(pinned ? { pinnedMemberId: "member-a" } : {}) }), new Map());
    expect(result).toEqual(expected);
  });

  it.each([
    { name: "keeps a pin above the threshold", limits: [limit(95)], cooldown: false, expected: { kind: "selected", memberId: "member-a" } },
    { name: "keeps a pin with unknown usage", limits: undefined, cooldown: false, expected: { kind: "selected", memberId: "member-a" } },
    { name: "waits on a pin at a hard limit", limits: [limit(100, { resetsAt: at(30) })], cooldown: false, expected: { kind: "exhausted", retryAt: at(30), skipped: { "member-a": "At a provider usage limit" } } },
    { name: "waits on a pin during its cool-down", limits: undefined, cooldown: true, expected: { kind: "exhausted", retryAt: at(40) } },
  ])("pinned task $name and never moves the pin", ({ limits, cooldown, expected }) => {
    const result = routeAiConnection(request([candidate("member-a", limits)], { pinnedMemberId: "member-a" }), new Map(cooldown ? [cooling("member-a", 40)] : []));
    expect(result).toMatchObject(expected);
  });

  const opusLimit = (used: number) => [limit(used, { scope: "model:opus", resetsAt: at(30) })];
  it.each([
    { name: "a Sonnet profile overridden to Opus meets an Opus hard limit", profile: "claude-sonnet-5", runtime: "claude-opus-5-5", used: 100, pinned: false, expected: { kind: "exhausted", retryAt: at(30) } },
    { name: "an Opus profile overridden to Sonnet ignores an Opus hard limit", profile: "claude-opus-5-5", runtime: "claude-sonnet-5", used: 100, pinned: false, expected: { kind: "selected", memberId: "member-a" } },
    { name: "a Sonnet profile overridden to Opus meets an Opus threshold", profile: "claude-sonnet-5", runtime: "claude-opus-5-5", used: 95, pinned: false, expected: { kind: "exhausted", retryAt: at(30) } },
    { name: "an Opus profile overridden to Sonnet ignores an Opus threshold", profile: "claude-opus-5-5", runtime: "claude-sonnet-5", used: 95, pinned: false, expected: { kind: "selected", memberId: "member-a" } },
    { name: "a pin overridden to Opus waits at an Opus hard limit", profile: "claude-sonnet-5", runtime: "claude-opus-5-5", used: 100, pinned: true, expected: { kind: "exhausted", retryAt: at(30) } },
    { name: "a pin overridden to Sonnet is kept despite an Opus hard limit", profile: "claude-opus-5-5", runtime: "claude-sonnet-5", used: 100, pinned: true, expected: { kind: "selected", memberId: "member-a" } },
  ])("assesses the effective model: $name", ({ profile, runtime, used, pinned, expected }) => {
    const result = routeAiConnection(request([candidate("member-a", opusLimit(used), profile, runtime)], { memberOrder: ["member-a"], ...(pinned ? { pinnedMemberId: "member-a" } : {}) }), new Map());
    expect(result).toMatchObject(expected);
  });

  it("reports an unoffered pin as unavailable instead of moving it", () => {
    expect(routeAiConnection(request([candidate("member-b")], { pinnedMemberId: "member-a" }), new Map())).toMatchObject({ kind: "unavailable" });
  });
});

describe("cool-downs", () => {
  const now = Date.parse(NOW);
  it("starts at one hour, doubles per strike and caps at seven days", () => {
    let cooldown: Cooldown | null = null;
    const durations: number[] = [];
    for (let strike = 1; strike <= 10; strike++) {
      cooldown = nextCooldown(cooldown, `run-${strike}`, now, null);
      durations.push(Date.parse(cooldown.until) - now);
    }
    expect(durations.slice(0, 4)).toEqual([1, 2, 4, 8].map(hours => hours * BASE_COOLDOWN_MS));
    expect(durations.at(-1)).toBe(MAX_COOLDOWN_MS);
  });
  it("uses a named reset and ignores a redelivered run", () => {
    const first = nextCooldown(null, "run-1", now, Date.parse(at(17)));
    expect(first).toEqual({ until: at(17), strikes: 1, lastRunId: "run-1" });
    expect(nextCooldown(first, "run-1", now, null)).toBe(first);
  });
  it("keeps a named reset beyond seven days; only the fallback backoff is capped", () => {
    const tenDays = Date.parse("2026-01-11T00:00:00.000Z");
    expect(nextCooldown(null, "run-1", now, tenDays)).toEqual({ until: "2026-01-11T00:00:00.000Z", strikes: 1, lastRunId: "run-1" });
  });
  it("reads a named reset from structured fields or ISO-8601 error text, never from the past", () => {
    expect(namedReset({ retryNotBefore: at(5) }, now)).toBe(Date.parse(at(5)));
    expect(namedReset({ error: `Usage limit reached; resets at ${at(30)}` }, now)).toBe(Date.parse(at(30)));
    expect(namedReset({ error: `resets at ${at(-30)}` }, now)).toBeNull();
    expect(namedReset({ error: "You've hit your limit" }, now)).toBeNull();
  });
  it("(d) reads Claude's own reset wording", () => {
    const monday = Date.parse("2026-11-30T09:00:00.000Z");
    expect(new Date(namedReset({ error: "You've hit your weekly limit · resets Dec 4, 6am (UTC)" }, monday)!).toISOString()).toBe("2026-12-04T06:00:00.000Z");
    expect(new Date(providerResetFromText("resets Dec 4, 6:30pm (UTC)", monday)!).toISOString()).toBe("2026-12-04T18:30:00.000Z");
    expect(new Date(providerResetFromText("Limit reached · resets Dec 4 at 6am (Europe/London)", monday)!).toISOString()).toBe("2026-12-04T06:00:00.000Z");
    expect(new Date(providerResetFromText("resets Dec 4, 6am (America/New_York)", monday)!).toISOString()).toBe("2026-12-04T11:00:00.000Z");
    // A time without a date is the next such time; 12am and 12pm are midnight and noon.
    expect(new Date(providerResetFromText("You've hit your session limit · resets 3pm (UTC)", monday)!).toISOString()).toBe("2026-11-30T15:00:00.000Z");
    expect(new Date(providerResetFromText("resets 8am (UTC)", monday)!).toISOString()).toBe("2026-12-01T08:00:00.000Z");
    expect(new Date(providerResetFromText("resets 12am", monday)!).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(new Date(providerResetFromText("resets 12pm", monday)!).toISOString()).toBe("2026-11-30T12:00:00.000Z");
    // Across the year end.
    expect(new Date(providerResetFromText("resets Jan 2, 6am (UTC)", Date.parse("2026-12-30T00:00:00.000Z"))!).toISOString()).toBe("2027-01-02T06:00:00.000Z");
    // A stale date would resolve to next year: rejected, so the backoff applies instead.
    expect(providerResetFromText("resets Nov 29, 6am (UTC)", monday)).toBeNull();
    expect(providerResetFromText("resets Dec 4, 6am (Not/AZone)", monday)).toBeNull();
    expect(providerResetFromText("resets Dec 4, 13pm (UTC)", monday)).toBeNull();
    expect(providerResetFromText("You've hit your limit", monday)).toBeNull();
    // A structured reset still wins over the wording.
    expect(namedReset({ retryNotBefore: "2026-12-01T00:00:00.000Z", error: "resets Dec 4, 6am (UTC)" }, monday)).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
  });
  it("recognises a quota failure by error code, error family or the provider's limit message", () => {
    expect(isQuotaFailure({ errorCode: "provider_quota" })).toBe(true);
    expect(isQuotaFailure({ errorCode: "adapter_failed", errorFamily: "provider_quota" })).toBe(true);
    expect(isQuotaFailure({ errorCode: "adapter_failed", error: "You've hit your weekly limit · resets Dec 4, 6am (UTC)" })).toBe(true);
    expect(isQuotaFailure({ errorCode: "adapter_failed", error: "Claude usage limit reached" })).toBe(true);
    expect(isQuotaFailure({ errorCode: "adapter_failed", error: "Process exited with code 1" })).toBe(false);
    expect(isQuotaFailure({ errorCode: "claude_transient_upstream", errorFamily: "transient_upstream", error: "rate_limited: 429" })).toBe(false);
  });
  it("matches model-scoped limits by model name", () => {
    expect(limitApplies(null, "any")).toBe(true);
    expect(limitApplies("model:sonnet · surface:code", "claude-sonnet-5")).toBe(true);
    expect(limitApplies("spark", "gpt-5.3-codex-spark")).toBe(true);
    expect(limitApplies("code_review", "gpt-5.6")).toBe(false);
    expect(limitApplies("seven_day_sonnet", "claude-sonnet-5")).toBe(true);
    expect(limitApplies("seven_day_opus", "claude-opus-5-5")).toBe(true);
    expect(limitApplies("seven_day_opus", "claude-sonnet-5")).toBe(false);
    expect(limitApplies("seven_day_oauth_apps", "claude-sonnet-5")).toBe(false);
    expect(limitApplies("weekly_scoped.3", "claude-sonnet-5")).toBe(false);
    expect(limitApplies("group:sonnet", "claude-sonnet-5")).toBe(false);
  });
});
