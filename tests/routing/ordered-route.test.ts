import { describe, expect, test } from "bun:test";
import { routeModel } from "../../src/router";
import { routingProfileIssues, getRoutingProfile } from "../../src/routing/profile";
import { evaluatePolicyProfile } from "../../src/routing/evaluator";
import { selectOrderedRouteCandidate, type OrderedRoutePlan } from "../../src/routing/ordered-route";
import { applyRoutingPreset, compileRoutingPreset } from "../../src/routing/presets";
import { buildRoutingRuntimeSnapshot, createRoutingRuntime, createTurnRoutingContext, installRoutingRuntimeForConfig } from "../../src/routing/runtime-snapshot";
import { routingCatalogRows } from "../../src/server/index/routing-catalog-rows";
import { clearPolicyAffinity, orderedPlacementKey } from "../../src/routing/session-affinity";
import type { OcxConfig } from "../../src/types";

function config(routes: OcxConfig["routingProfiles"] extends Record<string, infer P> | undefined ? P : never, overrides: Partial<OcxConfig> = {}): OcxConfig {
  return { port: 10100, defaultProvider: "a", providers: {
    a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "a", models: ["m1"] },
    b: { adapter: "openai-chat", baseUrl: "https://b.example/v1", apiKey: "b", models: ["m2"] },
  }, routingProfiles: { worker: { alias: "worker", ...routes } as never }, ...overrides };
}

describe("ordered policy routes", () => {
  test("chooses only the first eligible step and ranks inside that step", () => {
    const plan: OrderedRoutePlan = { logicalEffort: "medium", steps: [
      { candidates: [{ provider: "a", model: "m1", stepIndex: 0, candidateIndex: 0 }, { provider: "b", model: "m2", stepIndex: 0, candidateIndex: 1 }] },
      { candidates: [{ provider: "b", model: "m2", stepIndex: 1, candidateIndex: 0 }] },
    ] };
    expect(selectOrderedRouteCandidate(plan, () => true, new Set(), rows => rows[1])).toMatchObject({ stepIndex: 0, candidate: { provider: "b" } });
    expect(selectOrderedRouteCandidate(plan, candidate => candidate.stepIndex === 1, new Set(), rows => rows[0])).toMatchObject({ stepIndex: 1 });
  });

  test("validates routes exclusively and normalizes candidate-local effort", () => {
    const cfg = config({ routes: { medium: [{ candidates: [{ provider: "a", model: "m1", upstreamEffort: "high" }] }] } } as never);
    const profile = getRoutingProfile(cfg, "worker")!;
    expect(profile.routes?.medium?.[0]?.candidates[0]).toMatchObject({ stepIndex: 0, candidateIndex: 0, upstreamEffort: "high" });
    expect(routingProfileIssues("worker", { candidates: [{ provider: "a", model: "m1" }], routes: { medium: [{ candidates: [{ provider: "a", model: "m1" }] }] }, alias: "worker" }, cfg)).toContainEqual(expect.objectContaining({ message: "exactly one of candidates or routes must be configured" }));
  });

  test("candidate-local ordered effort is dispatch metadata, not fabricated capability evidence", () => {
    const cfg = config({ routes: { medium: [{ candidates: [{ provider: "a", model: "m1", upstreamEffort: "high" }] }] } } as never);
    const profile = getRoutingProfile(cfg, "worker")!;
    const evaluatorConfig = { ...cfg, routingProfiles: { worker: { alias: "worker", candidates: [{ provider: "a", model: "m1" }] } } };
    const result = evaluatePolicyProfile(evaluatorConfig, "worker", {}, [{ provider: "a", model: "m1", capability: { reasoningEfforts: ["medium"] } }]);
    expect(result.candidates[0]?.eligible).toBe(true);
    expect(profile.routes?.medium?.[0]?.candidates[0]?.upstreamEffort).toBe("high");
  });

  test("routing presets target current physical model ids and preserve logical effort ladders", () => {
    const profiles = compileRoutingPreset("openai");
    expect(profiles.lead?.routes?.high?.[0]?.candidates[0]).toMatchObject({ provider: "openai", model: "gpt-6-luna", upstreamEffort: "high" });
    expect(profiles.bot?.routes?.medium).toHaveLength(2);
    expect(compileRoutingPreset("openai-api").lead?.routes?.low?.[0]?.candidates[0]?.provider).toBe("openai-apikey");
  });

  test("runtime snapshot validates persisted preset profiles and projects immutable turn config", () => {
    const base = config(undefined as never, { routingProfiles: {}, routingPreset: "openai", providers: {
      openai: { adapter: "openai-responses", models: ["gpt-6-luna", "gpt-6.1-sol"] },
      openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.example/v1", apiKey: "k" },
      deepseek: { adapter: "openai-chat", baseUrl: "https://deepseek.example/v1", apiKey: "k", models: ["deepseek-flash"] },
    } } as Partial<OcxConfig>);
    expect(() => buildRoutingRuntimeSnapshot(base)).toThrow(/required routing profile lead/);
    const persisted = applyRoutingPreset(base, "openai");
    const snapshot = buildRoutingRuntimeSnapshot(persisted);
    const turn = createTurnRoutingContext(persisted, snapshot);
    expect(turn.config.routingProfiles?.lead?.routes?.medium?.[0]?.candidates[0]).toMatchObject({ provider: "openai", model: "gpt-6-luna" });
    expect(turn.config.providers.openrouter?.models).toContain("@preset/lstack-ling-3-0-flash");
    expect(snapshot.logicalCatalog.map(row => row.id)).toEqual(["lead", "bot", "worker", "expert"]);
    expect(Object.isFrozen(snapshot.routingProfiles.lead)).toBe(true);
  });

  test("/v1/models logical rows prefer the installed snapshot and retain admission filtering", () => {
    const base = config(undefined as never, { routingProfiles: {}, routingPreset: "openai", providers: {
      openai: { adapter: "openai-responses", models: ["gpt-6-luna", "gpt-6.1-sol"] },
      openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.example/v1", apiKey: "k" },
      deepseek: { adapter: "openai-chat", baseUrl: "https://deepseek.example/v1", apiKey: "k", models: ["deepseek-flash"] },
    } } as Partial<OcxConfig>);
    const published = applyRoutingPreset(base, "openai");
    const runtime = createRoutingRuntime(published);
    installRoutingRuntimeForConfig(published, runtime);
    // A later raw-config projection drift must not change the published catalog generation.
    published.routingProfiles = {};
    expect(routingCatalogRows(published, () => true).map(row => row.id)).toEqual(["lead", "bot", "worker", "expert"]);
    expect(routingCatalogRows(published, provider => provider === "openai").map(row => row.id)).toEqual(["lead", "worker", "expert"]);
    expect(routingCatalogRows(published, provider => provider === "deepseek")).toEqual([]);
  });

  test("ordered affinity identity uses the same delimiter encoding as affinity lookup", () => {
    const key = orderedPlacementKey("principal", "worker", "medium", "lane");
    expect(key).toBe(`principal\u0000worker\u0000medium\u0000lane`);
    clearPolicyAffinity();
  });

  test("a profile without requested logical effort refuses instead of silently defaulting", () => {
    const cfg = config({ routes: { low: [{ candidates: [{ provider: "a", model: "m1" }] }] } } as never);
    expect(() => routeModel(cfg, "worker", { reasoningEffort: "medium" })).toThrow();
  });
});
