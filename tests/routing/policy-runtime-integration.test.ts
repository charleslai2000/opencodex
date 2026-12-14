import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { contextPrincipalIdOf, resolveApiAuth } from "../../src/server/auth-cors";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { createRoutingRuntime, installRoutingRuntimeForConfig } from "../../src/routing/runtime-snapshot";
import { clearPolicyAffinity, orderedAffinityKey, lookupOrderedAffinity, policyAffinityKey, lookupPolicyAffinity } from "../../src/routing/session-affinity";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { createServerTracker } from "../helpers/leftover-servers";

let home = "";
let oldHome: string | undefined;
const servers = createServerTracker();
beforeEach(() => { oldHome = process.env.OPENCODEX_HOME; home = mkdtempSync(join(tmpdir(), "ocx-policy-runtime-")); process.env.OPENCODEX_HOME = home; clearPolicyAffinity(); });
afterEach(async () => { await servers.stopLeftoverServers(); clearPolicyAffinity(); if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome; if (home) removeTreeWithRetry(home); });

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

type Wire = { url: string; model: string; reasoning_effort?: string; reasoning?: { effort?: string } };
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

function presetFixture(reply: (call: Wire, index: number, signal: AbortSignal) => Response | Promise<Response>) {
  // Invoke the authenticated Handler in process. No listener and no network fallback.
  globalThis.fetch = (async () => { throw new Error("Unexpected network request"); }) as typeof fetch;
  const calls: Wire[] = [];
  const executor = (async (input, init) => {
    const req = new Request(input, init);
    const { model, reasoning_effort, reasoning } = await req.json() as Wire;
    const call = { url: req.url, model, reasoning_effort, reasoning };
    calls.push(call);
    return reply(call, calls.length, req.signal);
  }) as typeof fetch;
  const cfg: OcxConfig = {
    hostname: "fixture.invalid", port: 0, defaultProvider: "openai", routingPreset: "openai",
    apiKeys: [{ id: "fixture", name: "fixture", key: "fixture-client", createdAt: new Date().toISOString() }],
    providers: {
      openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", models: ["gpt-6-luna", "gpt-6.1-sol"] },
      openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", apiKey: "fixture-router" },
      deepseek: { adapter: "openai-chat", baseUrl: "https://api.deepseek.com", apiKey: "fixture-deepseek", models: ["deepseek-flash"] },
    },
  };
  for (const provider of Object.values(cfg.providers)) provider.fetch = executor;
  installRoutingRuntimeForConfig(cfg, createRoutingRuntime(cfg));
  const headers = new Headers({ "content-type": "application/json", "session-id": "preset-session", "x-opencodex-api-key": "fixture-client" });
  const request = (model: string, effort: string, signal?: AbortSignal, stream = false) => new Request("http://localhost/v1/chat/completions", {
    method: "POST", headers, body: JSON.stringify({ model, reasoning_effort: effort, stream, messages: [{ role: "user", content: "hi" }] }), signal,
  });
  const admission = resolveApiAuth(request("bot", "medium"), cfg);
  if (!admission || !contextPrincipalIdOf(admission)) throw new Error("Missing authenticated test principal");
  const key = (effort: string) => orderedAffinityKey(contextPrincipalIdOf(admission), "bot", effort, sessionLaneIdFromRequest(headers))!;
  async function start(model = "bot", effort = "medium", signal?: AbortSignal, stream = false) {
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleChatCompletions(request(model, effort, signal, stream), cfg, log, {
      requestId: crypto.randomUUID(), start: Date.now(), admission: admission!,
    });
    return { response, log };
  }
  async function send(model = "bot", effort = "medium") {
    const { response, log } = await start(model, effort);
    const body = await response.text();
    const { errorCode, terminalSource, attempts, routeDecision } = log;
    expect(response.status, JSON.stringify({ body, errorCode, terminalSource, attempts, routeDecision, calls })).toBe(200);
    expect(JSON.parse(body).choices[0].message.content).toBe("ok");
    return log;
  }
  return { calls, send, start, key };
}

describe("Policy runtime real Handler integration", () => {
  test("OpenAI preset bot/medium falls back from OpenRouter to DeepSeek and stays sticky", async () => {
    const { calls, send, key } = presetFixture((call, index) => index === 1
      ? Response.json({ error: { type: "server_error", code: "service_unavailable", message: "temporarily unavailable" } }, { status: 503 })
      : chatSuccess(call.model));
    const first = await send();
    expect(first.attempts?.map(a => [a.provider, a.status, a.sendCount])).toEqual([["openrouter", 503, 1], ["deepseek", 200, 1]]);
    const deepSeek = { url: deepSeekUrl, model: "deepseek-flash", reasoning_effort: "high" };
    expect(calls).toEqual([{ url: openRouterUrl, model: openRouterAccountPresetWireModel, reasoning_effort: "medium" }, deepSeek]);
    expect(lookupOrderedAffinity(key("medium"))).toMatchObject({ provider: "deepseek", model: "deepseek-flash", upstreamEffort: "high", stepIndex: 1 });
    expect(lookupOrderedAffinity(key("high"))).toBeUndefined();
    const hit = await send();
    expect(hit.routeDecision?.selected).toMatchObject({ reason: "affinity-hit", provider: "deepseek", model: "deepseek-flash" });
    expect(calls.slice(2)).toEqual([deepSeek]);
    expect(calls).toHaveLength(3);
  });
  test("ordered fallback failure does not establish affinity", async () => {
    const { calls, start, key } = presetFixture(() => Response.json(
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
    const { calls, start, key } = presetFixture((call, index, signal) => index === 1
      ? Response.json({ error: { type: "server_error", code: "service_unavailable", message: "temporarily unavailable" } }, { status: 503 })
      : pendingChatStream(call.model, signal));
    const controller = new AbortController();
    const { response } = await start("bot", "medium", controller.signal, true);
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
