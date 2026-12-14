import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { contextPrincipalIdOf, resolveApiAuth } from "../../src/server/auth-cors";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { rankCandidatesByHrw } from "../../src/routing/replica-placement";
import { handleManagementAPI } from "../../src/server/management-api";
import { ManagementRequest } from "../helpers/management-auth";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { createRoutingRuntime, installRoutingRuntimeForConfig, routingRuntimeSnapshotForConfig } from "../../src/routing/runtime-snapshot";
import { clearPolicyAffinity, orderedAffinityKey, orderedPlacementKey, lookupOrderedAffinity, policyAffinityKey, lookupPolicyAffinity } from "../../src/routing/session-affinity";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createServerTracker } from "../helpers/leftover-servers";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { startServer } from "../../src/server";
import { applyRoutingPreset, type RoutingPresetName } from "../../src/routing/presets";
import * as proxyEnv from "../../src/lib/proxy-env";

let home = "";
let oldHome: string | undefined;
const servers = createServerTracker();
const spendReleases: Array<() => void> = [];
beforeEach(() => { oldHome = process.env.OPENCODEX_HOME; home = mkdtempSync(join(tmpdir(), "ocx-policy-runtime-")); process.env.OPENCODEX_HOME = home; clearPolicyAffinity(); });
afterEach(async () => {
  await servers.stopLeftoverServers();
  for (const release of spendReleases.splice(0).reverse()) release();
  clearPolicyAffinity();
  if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
  if (home) removeTreeWithRetry(home);
});

function config(baseUrl: string): OcxConfig {
  const provider = (model: string): OcxProviderConfig => ({ adapter: "openai-chat", baseUrl, apiKey: "test", allowPrivateNetwork: true, models: [model], modelReasoningEfforts: { [model]: ["low", "medium", "high", "xhigh"] }, modelReasoningEffortMap: { [model]: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } }, modelCapabilities: { [model]: { supportsReasoningEffort: true } } });
  return { port: 0, defaultProvider: "a", providers: { a: provider("alpha"), b: provider("beta") }, routingProfiles: { fast: { alias: "fast", candidates: [{ provider: "a", model: "alpha" }, { provider: "b", model: "beta" }], unknownEvidence: { capability: "allow", health: "penalize", quota: "penalize", cost: "penalize" } } } } as OcxConfig;
}
function upstream(options: { status?: number; delay?: boolean; failFirst?: number } = {}) {
  const captured: Array<Record<string, unknown>> = [];
  let release: (() => void) | undefined;
  let sends = 0;
  const server = Bun.serve({ port: 0, async fetch(req) {
    captured.push(await req.json() as Record<string, unknown>);
    sends++;
    if (options.delay) await new Promise<void>(resolve => { release = resolve; });
    if (options.failFirst && sends <= options.failFirst) return Response.json({ error: { message: "temporary failure", code: "server_error" } }, { status: 503 });
    if (options.status) return Response.json({ error: { message: "failed" } }, { status: options.status });
    return new Response([`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] })}\n\n`, `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`, "data: [DONE]\n\n"].join(""), { headers: { "Content-Type": "text/event-stream" } });
  } });
  return { server, captured, release: () => release?.() };
}

const openRouterUrl = "https://openrouter.ai/api/v1/chat/completions";
const deepSeekUrl = "https://api.deepseek.com/chat/completions";
// Legacy 8134d1f05 `preset-provider-fetch-e2e.test.ts` asserted this exact
// serialized upstream id, and the legacy production route record names the
// OpenRouter model as `@preset/lstack-ling-3-0-flash`; no local alias mapping.
const openRouterAccountPresetWireModel = "@preset/lstack-ling-3-0-flash";
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

type Wire = { url: string; model: string; stream?: boolean; reasoning_effort?: string; reasoning?: { effort?: string } };
function chatSuccess(model: string) {
  const chunk = { id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model };
  return new Response([
    { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

function pendingChatStream(model: string, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  const abort = () => controller.error(new DOMException("Aborted", "AbortError"));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      controller = stream;
      stream.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "partial" } }] })}\n\n`));
      if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
    },
    cancel() { signal.removeEventListener("abort", abort); },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function responsesSuccess(model: string, stream = false): Response {
  const response = {
    id: "resp-fixture", object: "response", created_at: 1, model, status: "completed",
    output: [{ type: "message", id: "msg-fixture", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  if (!stream) return Response.json(response);
  const events = [
    { type: "response.created", response: { id: response.id, object: "response", created_at: 1, model, status: "in_progress", output: [] } },
    { type: "response.output_text.delta", item_id: "msg-fixture", output_index: 0, content_index: 0, delta: "ok" },
    { type: "response.output_text.done", item_id: "msg-fixture", output_index: 0, content_index: 0, text: "ok" },
    { type: "response.completed", response },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function successfulWire(call: Wire): Response {
  return call.url.includes("/responses") || call.model.startsWith("gpt-")
    ? responsesSuccess(call.model, call.stream === true) : chatSuccess(call.model);
}

type RequestOptions = { session?: string; signal?: AbortSignal; stream?: boolean; messages?: unknown[] };
function handlerFixture(cfg: OcxConfig, reply: (call: Wire, index: number, signal: AbortSignal) => Response | Promise<Response>) {
  // Invoke the authenticated Handler in process. No listener and no network fallback.
  // Direct execution skips startServer, so acquire the same spend-ledger ownership it takes.
  spendReleases.push(acquireOwnedSpendHome());
  globalThis.fetch = (async () => { throw new Error("Unexpected network request"); }) as typeof fetch;
  const calls: Wire[] = [];
  const executor = (async (input, init) => {
    const req = new Request(input, init);
    const { model, stream, reasoning_effort, reasoning } = await req.json() as Wire;
    const call = { url: req.url, model, stream, reasoning_effort, reasoning };
    calls.push(call);
    return reply(call, calls.length, req.signal);
  }) as typeof fetch;
  for (const provider of Object.values(cfg.providers)) provider.fetch = executor;
  installRoutingRuntimeForConfig(cfg, createRoutingRuntime(cfg));
  const requestHeaders = (session: string) => new Headers({
    "content-type": "application/json", "session-id": session,
    "x-opencodex-api-key": "fixture-client", authorization: "Bearer fixture-caller",
  });
  const request = (model: string, effort: string, options: RequestOptions = {}) => new Request("http://localhost/v1/chat/completions", {
    method: "POST", headers: requestHeaders(options.session ?? "preset-session"),
    body: JSON.stringify({ model, reasoning_effort: effort, stream: options.stream ?? false, messages: options.messages ?? [{ role: "user", content: "hi" }] }),
    signal: options.signal,
  });
  const admission = resolveApiAuth(request("bot", "medium"), cfg);
  const principal = contextPrincipalIdOf(admission ?? undefined);
  if (!admission || !principal) throw new Error("Missing authenticated test principal");
  const key = (effort: string, profile = "bot", session = "preset-session") => orderedAffinityKey(
    principal, profile, effort, sessionLaneIdFromRequest(requestHeaders(session)))!;
  async function start(model = "bot", effort = "medium", options: RequestOptions = {}) {
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleChatCompletions(request(model, effort, options), cfg, log, {
      requestId: crypto.randomUUID(), start: Date.now(), admission,
    });
    return { response, log };
  }
  async function send(model = "bot", effort = "medium", options: RequestOptions = {}) {
    const { response, log } = await start(model, effort, options);
    const body = await response.text();
    const { errorCode, terminalSource, attempts, routeDecision, upstreamError, localTerminalReason } = log;
    expect(response.status, JSON.stringify({ body, errorCode, terminalSource, attempts, routeDecision, upstreamError, localTerminalReason, calls })).toBe(200);
    expect(JSON.parse(body).choices[0].message.content).toBe("ok");
    return log;
  }
  return { calls, send, start, key, principal, cfg };
}

function presetConfig(name: RoutingPresetName): OcxConfig {
  const providers: OcxConfig["providers"] = {
    openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", baseUrl: "https://chatgpt.com/backend-api/codex", models: ["gpt-6-luna", "gpt-6.1-sol"] },
    openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", apiKey: "fixture-router" },
    deepseek: { adapter: "openai-chat", baseUrl: "https://api.deepseek.com", apiKey: "fixture-deepseek", models: ["deepseek-flash"] },
  };
  if (name === "openai-api") providers["openai-apikey"] = {
    adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "fixture-openai", models: ["gpt-6-luna", "gpt-6.1-sol"],
  };
  return applyRoutingPreset({
    hostname: "fixture.invalid", port: 0, defaultProvider: "openai",
    apiKeys: [{ id: "fixture", name: "fixture", key: "fixture-client", createdAt: new Date().toISOString() }],
    codexAccounts: [{ id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "fixture-account" }],
    activeCodexAccountId: "pool-a", providers,
  }, name);
}

function presetFixture(name: RoutingPresetName,
  reply: (call: Wire, index: number, signal: AbortSignal) => Response | Promise<Response>) {
  saveCodexAccountCredential("pool-a", {
    accessToken: "fixture-pool-access", refreshToken: "fixture-pool-refresh",
    expiresAt: Date.now() + 3_600_000, chatgptAccountId: "fixture-account",
  });
  return handlerFixture(presetConfig(name), reply);
}

describe("Policy runtime real Handler integration", () => {
  test("startServer publishes the OpenAI preset runtime before serving the fallback route", async () => {
    const codexHome = installIsolatedCodexHome("ocx-policy-preset-startup-codex-");
    saveCodexAccountCredential("pool-a", {
      accessToken: "fixture-pool-access", refreshToken: "fixture-pool-refresh",
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: "fixture-account",
    });
    const cfg = { ...presetConfig("openai"), hostname: "127.0.0.1" };
    saveConfig(cfg);
    const calls: Wire[] = [];
    const outbound = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== openRouterUrl && request.url !== deepSeekUrl) {
        throw new Error(`unexpected startup transport destination: ${request.url}`);
      }
      const { model, stream, reasoning_effort, reasoning } = await request.json() as Wire;
      const call = { url: request.url, model, stream, reasoning_effort, reasoning };
      calls.push(call);
      return calls.length === 1
        ? Response.json({ error: { type: "server_error", code: "service_unavailable", message: "temporarily unavailable" } }, { status: 503 })
        : chatSuccess(call.model);
    });
    const server = startServer(0);
    try {
      const response = await originalFetch(new URL("/v1/chat/completions", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "session-id": "startup-session", "x-opencodex-api-key": "fixture-client" },
        body: JSON.stringify({ model: "bot", reasoning_effort: "medium", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      const body = await response.text();
      expect(response.status, body).toBe(200);
      expect(calls).toEqual([
        { url: openRouterUrl, model: openRouterAccountPresetWireModel, stream: true, reasoning_effort: "medium" },
        { url: deepSeekUrl, model: "deepseek-flash", stream: true, reasoning_effort: "high" },
      ]);
    } finally {
      await server.stop(true);
      outbound.mockRestore();
      codexHome.restore();
    }
  });

  test("OpenAI preset bot/medium falls back from OpenRouter to DeepSeek and stays sticky", async () => {
    const { calls, send, key } = presetFixture("openai", (call, index) => index === 1
      ? Response.json({ error: { type: "server_error", code: "service_unavailable", message: "temporarily unavailable" } }, { status: 503 })
      : chatSuccess(call.model));
    const first = await send();
    expect(first.attempts?.map(a => [a.provider, a.status, a.sendCount])).toEqual([["openrouter", 503, 1], ["deepseek", 200, 1]]);
    const deepSeek = { url: deepSeekUrl, model: "deepseek-flash", stream: true, reasoning_effort: "high" };
    expect(calls).toEqual([{ url: openRouterUrl, model: openRouterAccountPresetWireModel, stream: true, reasoning_effort: "medium" }, deepSeek]);
    expect(lookupOrderedAffinity(key("medium"))).toMatchObject({ provider: "deepseek", model: "deepseek-flash", upstreamEffort: "high", stepIndex: 1 });
    expect(lookupOrderedAffinity(key("high"))).toBeUndefined();
    const hit = await send();
    expect(hit.routeDecision?.selected).toMatchObject({ reason: "affinity-hit", provider: "deepseek", model: "deepseek-flash" });
    expect(calls.slice(2)).toEqual([deepSeek]);
    expect(calls).toHaveLength(3);
  });
  test("deepseek preset maps every logical model and effort through its routed transport", async () => {
    const { calls, send } = presetFixture("deepseek", call => successfulWire(call));
    const expected: Record<string, Record<string, [string, string, string]>> = {
      lead: { low: ["deepseek", "deepseek-flash", "low"], medium: ["deepseek", "deepseek-flash", "high"], high: ["deepseek", "deepseek-flash", "max"] },
      bot: { low: ["openrouter", openRouterAccountPresetWireModel, "low"], medium: ["openrouter", openRouterAccountPresetWireModel, "medium"], high: ["openrouter", openRouterAccountPresetWireModel, "high"] },
      worker: { low: ["deepseek", "deepseek-flash", "low"], medium: ["deepseek", "deepseek-flash", "low"], high: ["deepseek", "deepseek-flash", "high"] },
      expert: { low: ["deepseek", "deepseek-flash", "high"], medium: ["deepseek", "deepseek-flash", "high"], high: ["deepseek", "deepseek-flash", "high"] },
    };
    for (const [logical, cells] of Object.entries(expected)) for (const [effort, [provider, model, wireEffort]] of Object.entries(cells)) {
      const before = calls.length;
      await send(logical, effort, { session: `deepseek-${logical}-${effort}` });
      expect(calls.slice(before), `${logical}/${effort}`).toEqual([{
        url: provider === "deepseek" ? deepSeekUrl : openRouterUrl, model, stream: true, reasoning_effort: wireEffort, reasoning: undefined,
      }]);
    }
  });

  test.each(["openai", "openai-api"] as const)("%s preset maps lead, worker and expert to real physical models and effort", async name => {
    const { calls, send } = presetFixture(name, call => successfulWire(call));
    const provider = name === "openai-api" ? "openai-apikey" : "openai";
    const url = name === "openai-api" ? "https://api.openai.com/v1/responses" : "https://chatgpt.com/backend-api/codex/responses";
    const lowExpertEffort = name === "openai-api" ? "xhigh" : "max";
    const expected: Record<string, Record<string, [string, string]>> = {
      lead: { low: ["gpt-6-luna", "low"], medium: ["gpt-6-luna", "medium"], high: ["gpt-6-luna", "high"] },
      worker: { low: ["gpt-6-luna", "low"], medium: ["gpt-6-luna", "medium"], high: ["gpt-6-luna", "high"] },
      expert: { low: ["gpt-6-luna", lowExpertEffort], medium: ["gpt-6.1-sol", "medium"], high: ["gpt-6.1-sol", "xhigh"] },
    };
    for (const [logical, cells] of Object.entries(expected)) for (const [effort, [model, wireEffort]] of Object.entries(cells)) {
      const before = calls.length;
      const log = await send(logical, effort, { session: `${name}-${logical}-${effort}` });
      expect(calls.slice(before), JSON.stringify({ logical, effort, decision: log.routeDecision })).toEqual([{
        url, model, stream: true, reasoning_effort: undefined, reasoning: { effort: wireEffort, summary: "auto" },
      }]);
    }
  });

  test("ordered HRW picks within one step and remembers the served candidate", async () => {
    const cfg: OcxConfig = {
      hostname: "fixture.invalid", port: 0, defaultProvider: "a",
      apiKeys: [{ id: "fixture", name: "fixture", key: "fixture-client", createdAt: new Date().toISOString() }],
      providers: {
        a: { adapter: "openai-chat", baseUrl: "https://alpha.invalid/v1", apiKey: "fixture-alpha", models: ["alpha"], modelReasoningEfforts: { alpha: ["low", "high"] } },
        b: { adapter: "openai-chat", baseUrl: "https://beta.invalid/v1", apiKey: "fixture-beta", models: ["beta"], modelReasoningEfforts: { beta: ["low", "high"] } },
      },
      routingProfiles: {
        pair: { alias: "pair", routes: { medium: [{ candidates: [
          { provider: "a", model: "alpha", upstreamEffort: "low" },
          { provider: "b", model: "beta", upstreamEffort: "high" },
        ] }] }, unknownEvidence: { capability: "allow", health: "penalize", quota: "penalize", cost: "penalize" } },
      },
    };
    const { calls, send } = handlerFixture(cfg, call => successfulWire(call));
    const candidates = [{ provider: "a", model: "alpha" }, { provider: "b", model: "beta" }];
    const laneOf = (session: string) => sessionLaneIdFromRequest(new Headers({ "session-id": session }))!;
    const first = await send("policy/pair", "medium", { session: "hrw-session-a" });
    const placement = first.orderedPlacementKey!.split("\u0000");
    expect(placement.slice(1)).toEqual(["pair", "medium", laneOf("hrw-session-a")]);
    const placementPrincipal = placement[0]!;
    const winner = (session: string) => rankCandidatesByHrw(orderedPlacementKey(placementPrincipal, "pair", "medium", laneOf(session)), candidates)[0]!;
    expect(first.routeDecision?.selected).toMatchObject({ reason: "ordered-hrw", ...winner("hrw-session-a") });
    const expected = (candidate: { provider: string; model: string }) => candidate.provider === "a"
      ? { url: "https://alpha.invalid/v1/chat/completions", model: "alpha", stream: true, reasoning_effort: "low" }
      : { url: "https://beta.invalid/v1/chat/completions", model: "beta", stream: true, reasoning_effort: "high" };
    expect(calls.slice(0, 1)).toEqual([expected(winner("hrw-session-a"))]);
    let sessionB = "";
    for (let index = 0; index < 128; index++) {
      const candidate = `hrw-session-${index}`;
      if (winner(candidate).provider !== winner("hrw-session-a").provider) { sessionB = candidate; break; }
    }
    expect(sessionB).not.toBe("");
    expect(winner("hrw-session-a").provider).not.toBe(winner(sessionB).provider);
    const repeat = await send("policy/pair", "medium", { session: "hrw-session-a" });
    expect(repeat.routeDecision?.selected).toMatchObject({ reason: "affinity-hit", ...winner("hrw-session-a") });
    expect(calls.slice(1, 2)).toEqual([expected(winner("hrw-session-a"))]);
    const logB = await send("policy/pair", "medium", { session: sessionB });
    expect(logB.routeDecision?.selected).toMatchObject({ reason: "ordered-hrw", ...winner(sessionB) });
    expect(calls.slice(2, 3)).toEqual([expected(winner(sessionB))]);
    expect(calls).toHaveLength(3);
  });

  test("ordered admission excludes a candidate whose real capability cannot accept the request", async () => {
    const cfg: OcxConfig = {
      hostname: "fixture.invalid", port: 0, defaultProvider: "a",
      apiKeys: [{ id: "fixture", name: "fixture", key: "fixture-client", createdAt: new Date().toISOString() }],
      providers: {
        a: { adapter: "openai-chat", baseUrl: "https://alpha.invalid/v1", apiKey: "fixture-alpha", models: ["alpha"], modelInputModalities: { alpha: ["text"] } },
        b: { adapter: "openai-chat", baseUrl: "https://beta.invalid/v1", apiKey: "fixture-beta", models: ["beta"], modelCapabilities: { beta: { inputModalities: ["text", "image"] } } },
      },
      routingProfiles: {
        vision: { alias: "vision", routes: { medium: [{ candidates: [
          { provider: "a", model: "alpha", upstreamEffort: "low" },
          { provider: "b", model: "beta", upstreamEffort: "high" },
        ] }] }, unknownEvidence: { capability: "allow", health: "penalize", quota: "penalize", cost: "penalize" } },
      },
    };
    const { calls, send } = handlerFixture(cfg, call => successfulWire(call));
    const log = await send("policy/vision", "medium", {
      session: "vision-session",
      messages: [{ role: "user", content: [
        { type: "text", text: "describe" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
      ] }],
    });
    expect(log.routeDecision?.selected).toMatchObject({ provider: "b", model: "beta", reason: "ordered-hrw" });
    const excluded = log.routeDecision?.candidates[0];
    const admitted = log.routeDecision?.candidates[1];
    expect(excluded).toMatchObject({ provider: "a", model: "alpha", eligible: false, capability: { image: false } });
    expect(excluded?.exclusions).toContainEqual({ code: "capability-unsatisfied", detail: "request-image-input" });
    expect(admitted).toMatchObject({ provider: "b", model: "beta", eligible: true, capability: { image: true } });
    expect(admitted?.exclusions.some(exclusion => exclusion.code === "capability-unsatisfied")).toBe(false);
    expect(calls).toEqual([{ url: "https://beta.invalid/v1/chat/completions", model: "beta", stream: true, reasoning_effort: "high" }]);
  });

  test("a failing sticky candidate rebinds to the fallback that actually completed", async () => {
    const { calls, send, key } = presetFixture("openai", (call, index) => [1, 3].includes(index)
      ? Response.json({ error: { type: "server_error", code: "service_unavailable", message: "temporarily unavailable" } }, { status: 503 })
      : successfulWire(call));
    await send();
    expect(lookupOrderedAffinity(key("medium"))).toMatchObject({ provider: "deepseek", model: "deepseek-flash", upstreamEffort: "high" });
    const rebound = await send();
    expect(rebound.attempts?.map(attempt => [attempt.provider, attempt.status, attempt.sendCount])).toEqual([
      ["deepseek", 503, 1], ["openrouter", 200, 1],
    ]);
    expect(lookupOrderedAffinity(key("medium"))).toMatchObject({ provider: "openrouter", model: openRouterAccountPresetWireModel, upstreamEffort: "medium", stepIndex: 0 });
    const sticky = await send();
    expect(sticky.routeDecision?.selected).toMatchObject({ reason: "affinity-hit", provider: "openrouter", model: openRouterAccountPresetWireModel });
    expect(calls.slice(4)).toEqual([{ url: openRouterUrl, model: openRouterAccountPresetWireModel, stream: true, reasoning_effort: "medium" }]);
    expect(calls).toHaveLength(5);
  });

  test("management updates replace the serving ordered route and invalid publications leave it active", async () => {
    const cfg: OcxConfig = {
      hostname: "fixture.invalid", port: 0, defaultProvider: "a",
      apiKeys: [{ id: "fixture", name: "fixture", key: "fixture-client", createdAt: new Date().toISOString() }],
      providers: {
        a: { adapter: "openai-chat", baseUrl: "https://alpha.invalid/v1", apiKey: "fixture-alpha", models: ["alpha"] },
        b: { adapter: "openai-chat", baseUrl: "https://beta.invalid/v1", apiKey: "fixture-beta", models: ["beta"] },
      },
      routingProfiles: { fast: { alias: "fast", candidates: [{ provider: "a", model: "alpha" }] } },
    };
    const { calls, send } = handlerFixture(cfg, call => successfulWire(call));
    const deps = {
      saveConfigPreservingClaudeCode: () => {},
      createManagementConvergeCodex: () => async () => ({
        kind: "catalog-only" as const,
        catalogRefresh: { status: "committed" as const, changed: false, degraded: false, notices: [] },
      }),
    };
    await send("policy/fast", "medium", { session: "management-initial" });
    expect(calls.slice(0, 1)).toEqual([{ url: "https://alpha.invalid/v1/chat/completions", model: "alpha", stream: true, reasoning_effort: "medium" }]);
    const update = new ManagementRequest("http://localhost/api/routing-profiles", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "fast", mode: "update", profile: { alias: "fast", candidates: [{ provider: "b", model: "beta" }] } }),
    });
    const updated = await handleManagementAPI(update, new URL(update.url), cfg, deps);
    expect(updated?.status).toBe(200); await updated!.text();
    const afterSwitch = await send("policy/fast", "medium", { session: "management-switched" });
    expect(afterSwitch.attempts?.map(attempt => [attempt.provider, attempt.model, attempt.status])).toEqual([["b", "beta", 200]]);
    expect(calls.slice(1, 2)).toEqual([{ url: "https://beta.invalid/v1/chat/completions", model: "beta", stream: true, reasoning_effort: "medium" }]);
    const bad = new ManagementRequest("http://localhost/api/routing-profiles", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "fast", mode: "update", profile: { alias: "fast", candidates: [{ provider: "missing", model: "bad" }] } }),
    });
    const rejected = await handleManagementAPI(bad, new URL(bad.url), cfg, deps);
    expect(rejected?.status).toBe(400);
    expect(await rejected!.json()).toMatchObject({ error: { code: "invalid_profile" } });
    const afterReject = await send("policy/fast", "medium", { session: "management-rejected" });
    expect(afterReject.attempts?.map(attempt => [attempt.provider, attempt.model, attempt.status])).toEqual([["b", "beta", 200]]);
    expect(calls.slice(2, 3)).toEqual([{ url: "https://beta.invalid/v1/chat/completions", model: "beta", stream: true, reasoning_effort: "medium" }]);
    expect(calls).toHaveLength(3);
  });

  test("ordered fallback failure does not establish affinity", async () => {
    const { calls, start, key } = presetFixture("openai", () => Response.json(
      { error: { type: "server_error", code: "service_unavailable", message: "temporarily unavailable" } }, { status: 503 }));
    const { response, log } = await start();
    expect(response.status).toBe(503); await response.text();
    expect(log.attempts?.map(attempt => [attempt.provider, attempt.status, attempt.sendCount])).toEqual([
      ["openrouter", 503, 1], ["deepseek", 503, 1],
    ]);
    expect(calls.map(call => call.url)).toEqual([openRouterUrl, deepSeekUrl]);
    expect(lookupOrderedAffinity(key("medium"))).toBeUndefined();
  });

  test("cancelling a successful fallback stream does not establish affinity", async () => {
    const { calls, start, key } = presetFixture("openai", (call, index, signal) => index === 1
      ? Response.json({ error: { type: "server_error", code: "service_unavailable", message: "temporarily unavailable" } }, { status: 503 })
      : pendingChatStream(call.model, signal));
    const controller = new AbortController();
    const { response } = await start("bot", "medium", { signal: controller.signal, stream: true });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    controller.abort();
    try { await reader.read(); } catch { /* client cancellation closes the stream */ }
    await reader.cancel().catch(() => {});
    await Bun.sleep(20);
    expect(calls.map(call => call.url)).toEqual([openRouterUrl, deepSeekUrl]);
    expect(lookupOrderedAffinity(key("medium"))).toBeUndefined();
  });

  test("routes a real Chat request to the evaluator winner and captures model and effort on wire", async () => {
    const mock = upstream(); const base = config(`${mock.server.url}/v1`); saveConfig(base); const server = servers.startServer(0);
    try {
      const response = await fetch(new URL("/v1/chat/completions", server.url), { method: "POST", headers: { "content-type": "application/json", "x-session-id": "session-1" }, body: JSON.stringify({ model: "policy/fast", reasoning_effort: "high", messages: [{ role: "user", content: "hi" }] }) });
      expect(response.status).toBe(200); await response.text();
      expect(mock.captured).toHaveLength(1);
      expect(mock.captured[0]).toMatchObject({ model: "alpha", reasoning_effort: "high" });
    } finally { await server.stop(true); mock.server.stop(true); }
  });

  test("a failed profile publication does not replace the installed snapshot", async () => {
    const mock = upstream(); const base = config(`${mock.server.url}/v1`); saveConfig(base); const server = servers.startServer(0);
    try {
      const cfg = loadConfig(); cfg.routingProfiles = { fast: { alias: "fast", candidates: [{ provider: "missing", model: "bad" }] } };
      saveConfig(cfg);
      const response = await fetch(new URL("/v1/chat/completions", server.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "policy/fast", messages: [{ role: "user", content: "still serving" }] }) });
      expect(response.status).toBe(200); await response.text(); expect(mock.captured[0]?.model).toBe("alpha");
    } finally { await server.stop(true); mock.server.stop(true); }
  });

  test("upstream failure and client cancellation do not establish sticky affinity", async () => {
    const mock = upstream({ status: 500 }); const base = config(`${mock.server.url}/v1`); saveConfig(base); const server = servers.startServer(0);
    try {
      const response = await fetch(new URL("/v1/chat/completions", server.url), { method: "POST", headers: { "content-type": "application/json", "x-session-id": "failure-session" }, body: JSON.stringify({ model: "policy/fast", messages: [{ role: "user", content: "fail" }] }) });
      expect(response.status).toBeGreaterThanOrEqual(400); await response.text();
      expect(lookupPolicyAffinity(policyAffinityKey(undefined, "fast", "failure-session")!)).toBeUndefined();
    } finally { await server.stop(true); mock.server.stop(true); }
  });

  test("ordered fallback skips duplicate physical destinations and invalid redirects until a legal candidate serves", async () => {
    const cfg: OcxConfig = {
      hostname: "fixture.invalid", port: 0, defaultProvider: "a",
      apiKeys: [{ id: "fixture", name: "fixture", key: "fixture-client", createdAt: new Date().toISOString() }],
      blockedModelRedirects: {
        "b/beta": "a/alpha",
        "c/gamma": "remote/remote-model",
        "remote/remote-model": "c/gamma",
      },
      providers: {
        a: { adapter: "openai-chat", baseUrl: "https://alpha.invalid/v1", apiKey: "fixture-alpha", models: ["alpha"] },
        b: { adapter: "openai-chat", baseUrl: "https://beta.invalid/v1", apiKey: "fixture-beta", models: ["beta"] },
        c: { adapter: "openai-chat", baseUrl: "https://gamma.invalid/v1", apiKey: "fixture-gamma", models: ["gamma"] },
        d: { adapter: "openai-chat", baseUrl: "https://delta.invalid/v1", apiKey: "fixture-delta", models: ["delta"] },
        remote: { adapter: "openai-chat", baseUrl: "https://remote.invalid/v1", apiKey: "fixture-remote", models: ["remote-model"] },
      },
      routingProfiles: {
        pair: {
          alias: "pair",
          routes: { medium: [
            { candidates: [{ provider: "a", model: "alpha" }] },
            { candidates: [{ provider: "b", model: "beta" }] },
            { candidates: [{ provider: "c", model: "gamma" }] },
            { candidates: [{ provider: "d", model: "delta" }] },
          ] },
          unknownEvidence: { capability: "allow", health: "penalize", quota: "penalize", cost: "penalize" },
        },
      },
    };
    let deltaCalls = 0;
    const { calls, send, start } = handlerFixture(cfg, call => {
      if (call.model === "alpha") return Response.json({ error: { type: "server_error", message: "temporary" } }, { status: 503 });
      if (call.model === "delta") {
        deltaCalls += 1;
        return deltaCalls === 1
          ? successfulWire(call)
          : Response.json({ error: { type: "server_error", message: "temporary" } }, { status: 503 });
      }
      return successfulWire(call);
    });
    await send("policy/pair", "medium", { session: "ordered-skip-redirects-1" });
    expect(calls.map(call => call.model)).toEqual(["alpha", "delta"]);
    const beforeFailure = calls.length;
    const { response } = await start("policy/pair", "medium", { session: "ordered-skip-redirects-2" });
    expect(response.status).toBe(503);
    await response.text();
    expect(calls.slice(beforeFailure).map(call => call.model)).toEqual(["alpha", "delta"]);
    expect(calls.some(call => call.model === "beta" || call.model === "gamma" || call.model === "remote-model")).toBe(false);
  });

  test("persistence failure restores live config and leaves the old runtime snapshot serving", async () => {
    const cfg: OcxConfig = {
      hostname: "fixture.invalid", port: 0, defaultProvider: "a",
      apiKeys: [{ id: "fixture", name: "fixture", key: "fixture-client", createdAt: new Date().toISOString() }],
      providers: {
        a: { adapter: "openai-chat", baseUrl: "https://alpha.invalid/v1", apiKey: "fixture-alpha", models: ["alpha"] },
        b: { adapter: "openai-chat", baseUrl: "https://beta.invalid/v1", apiKey: "fixture-beta", models: ["beta"] },
      },
      routingProfiles: { fast: { alias: "fast", candidates: [{ provider: "a", model: "alpha" }] } },
    };
    const { calls, send } = handlerFixture(cfg, call => successfulWire(call));
    const beforeFingerprint = routingRuntimeSnapshotForConfig(cfg)!.routingFingerprint;
    let fingerprintDuringPersist = "";
    const deps = {
      saveConfigPreservingClaudeCode: () => {
        fingerprintDuringPersist = routingRuntimeSnapshotForConfig(cfg)!.routingFingerprint;
        throw new Error("disk full");
      },
    };
    const update = new ManagementRequest("http://localhost/api/routing-profiles", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "fast", mode: "update", profile: { alias: "fast", candidates: [{ provider: "b", model: "beta" }] } }),
    });
    const response = await handleManagementAPI(update, new URL(update.url), cfg, deps);
    expect(response?.status).toBe(500);
    expect(await response!.json()).toMatchObject({ error: { code: "routing_profile_persist_failed" } });
    expect(fingerprintDuringPersist).toBe(beforeFingerprint);
    expect(routingRuntimeSnapshotForConfig(cfg)!.routingFingerprint).toBe(beforeFingerprint);
    expect(cfg.routingProfiles?.fast?.candidates).toEqual([{ provider: "a", model: "alpha" }]);
    await send("policy/fast", "medium", { session: "persistence-failure-session" });
    expect(calls.slice(-1)).toEqual([{ url: "https://alpha.invalid/v1/chat/completions", model: "alpha", stream: true, reasoning_effort: "medium" }]);
  });

  test("preset-managed profiles reject Profile PUT and keep the published preset runtime", async () => {
    const { calls, send, cfg } = presetFixture("openai", call => successfulWire(call));
    const beforeFingerprint = routingRuntimeSnapshotForConfig(cfg)!.routingFingerprint;
    const deps = {
      saveConfigPreservingClaudeCode: () => { throw new Error("must not persist a preset profile through the profile API"); },
    };
    const update = new ManagementRequest("http://localhost/api/routing-profiles", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "lead", mode: "update",
        profile: { alias: "lead", routes: { low: [{ candidates: [{ provider: "openai", model: "gpt-6.1-sol" }] }] } },
      }),
    });
    const response = await handleManagementAPI(update, new URL(update.url), cfg, deps);
    expect(response?.status).toBe(409);
    expect(await response!.json()).toMatchObject({ error: { code: "preset_managed_profile" } });
    expect(routingRuntimeSnapshotForConfig(cfg)!.routingFingerprint).toBe(beforeFingerprint);
    await send("lead", "low", { session: "preset-profile-put-session" });
    expect(calls.slice(-1)).toEqual([{ url: "https://chatgpt.com/backend-api/codex/responses", model: "gpt-6-luna", stream: true, reasoning: { effort: "low", summary: "auto" } }]);
  });

});
