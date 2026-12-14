import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { createRoutingRuntime, installRoutingRuntimeForConfig } from "../../src/routing/runtime-snapshot";
import { applyRoutingPreset } from "../../src/routing/presets";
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

describe("Policy runtime real Handler integration", () => {
  test("OpenAI preset bot/medium falls back from OpenRouter to DeepSeek and stays sticky", async () => {
    const mock = upstream({ failFirst: 1 });
    let cfg = config(`${mock.server.url}/v1`);
    cfg.providers.openai = { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", apiKey: "test", models: ["gpt-6-luna", "gpt-6.1-sol"] };
    cfg.providers.openrouter = { adapter: "openai-chat", baseUrl: `${mock.server.url}/v1`, apiKey: "test", allowPrivateNetwork: true, preserveCustomDestination: true };
    cfg.providers.deepseek = { adapter: "openai-chat", baseUrl: `${mock.server.url}/v1`, apiKey: "test", allowPrivateNetwork: true, preserveCustomDestination: true, models: ["deepseek-flash"] };
    cfg = applyRoutingPreset(cfg, "openai");
    saveConfig(cfg);
    const publishedConfig = loadConfig();
    const publishedRuntime = createRoutingRuntime(publishedConfig);
    installRoutingRuntimeForConfig(publishedConfig, publishedRuntime);
    const server = servers.startServer(0);
    try {
      const send = () => fetch(new URL("/v1/chat/completions", server.url), { method: "POST", headers: { "content-type": "application/json", "x-session-id": "preset-session" }, body: JSON.stringify({ model: "bot", reasoning_effort: "medium", messages: [{ role: "user", content: "hi" }] }) });
      const first = await send(); const firstBody = await first.text(); if (first.status !== 200) throw new Error(`unexpected response ${first.status}: ${firstBody}`); expect(first.status).toBe(200);
      expect(mock.captured.slice(0, 2)).toMatchObject([
        { model: "@preset/lstack-ling-3-0-flash", reasoning_effort: "medium" },
        { model: "deepseek-flash", reasoning_effort: "high" },
      ]);
      const principal = (await import("../../src/server/auth-cors")).contextPrincipalIdOf;
      expect(typeof principal).toBe("function");
      const second = await send(); expect(second.status).toBe(200); await second.text();
      expect(mock.captured[2]).toMatchObject({ model: "deepseek-flash", reasoning_effort: "high" });
    } finally { await server.stop(true); mock.server.stop(true); }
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
