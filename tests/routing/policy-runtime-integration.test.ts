import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { contextPrincipalIdOf, resolveApiAuth } from "../../src/server/auth-cors";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { createRoutingRuntime, installRoutingRuntimeForConfig } from "../../src/routing/runtime-snapshot";
import { clearPolicyAffinity, orderedAffinityKey, lookupOrderedAffinity, policyAffinityKey, lookupPolicyAffinity } from "../../src/routing/session-affinity";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createServerTracker } from "../helpers/leftover-servers";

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

type RequestOptions = { session?: string; signal?: AbortSignal; stream?: boolean };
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
    body: JSON.stringify({ model, reasoning_effort: effort, stream: options.stream ?? false, messages: [{ role: "user", content: "hi" }] }),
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

function presetConfig(name: OcxConfig["routingPreset"]): OcxConfig {
  const providers: OcxConfig["providers"] = {
    openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", baseUrl: "https://chatgpt.com/backend-api/codex", models: ["gpt-6-luna", "gpt-6.1-sol"] },
    openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", apiKey: "fixture-router" },
    deepseek: { adapter: "openai-chat", baseUrl: "https://api.deepseek.com", apiKey: "fixture-deepseek", models: ["deepseek-flash"] },
  };
  if (name === "openai-api") providers["openai-apikey"] = {
    adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "fixture-openai", models: ["gpt-6-luna", "gpt-6.1-sol"],
  };
  return {
    hostname: "fixture.invalid", port: 0, defaultProvider: "openai", routingPreset: name,
    apiKeys: [{ id: "fixture", name: "fixture", key: "fixture-client", createdAt: new Date().toISOString() }],
    codexAccounts: [{ id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "fixture-account" }],
    activeCodexAccountId: "pool-a", providers,
  };
}

function presetFixture(name: NonNullable<OcxConfig["routingPreset"]>,
  reply: (call: Wire, index: number, signal: AbortSignal) => Response | Promise<Response>) {
  saveCodexAccountCredential("pool-a", {
    accessToken: "fixture-pool-access", refreshToken: "fixture-pool-refresh",
    expiresAt: Date.now() + 3_600_000, chatgptAccountId: "fixture-account",
  });
  return handlerFixture(presetConfig(name), reply);
}

describe("Policy runtime real Handler integration", () => {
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
});
