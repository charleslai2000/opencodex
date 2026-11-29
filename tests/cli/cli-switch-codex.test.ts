import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SwitchApplyError, canonicalPresetConfig, formatSwitchError, listPresets, readPresetFragment, validatePresetProfiles } from "../../scripts/switch-codex";
import type { OcxConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";

const PROVIDERS = {
  openai: { adapter: "openai-responses", baseUrl: "https://openai.invalid", models: ["gpt-6-luna", "gpt-5.6-terra", "gpt-6.1-sol"] },
  "openai-apikey": { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", models: ["gpt-6-luna", "gpt-6.1-sol"], apiKey: "fixture" },
  openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.invalid", models: ["@preset/lstack-ling-3-0-flash"] },
  deepseek: { adapter: "openai-chat", baseUrl: "https://deepseek.invalid", models: ["deepseek-flash"] },
} as const;

function fixtureConfig(extra: Record<string, unknown> = {}): OcxConfig {
  return { port: 1, defaultProvider: "openai", combos: {}, providers: structuredClone(PROVIDERS), ...extra } as unknown as OcxConfig;
}

function step(provider: string, model: string, upstreamEffort?: string) {
  return { candidates: [{ provider, model, ...(upstreamEffort ? { upstreamEffort } : {}) }] };
}

/** A routing table as an operator would keep it in presets/<name>.json. */
function presetProfiles(provider: "openai" | "openai-apikey" = "openai") {
  return {
    lead: { alias: "lead", routes: { low: [step(provider, "gpt-6-luna", "low")], medium: [step(provider, "gpt-6-luna", "medium")], high: [step(provider, "gpt-6-luna", "high")] } },
    bot: {
      alias: "bot",
      routes: {
        low: [step("openrouter", "@preset/lstack-ling-3-0-flash", "low"), step("deepseek", "deepseek-flash", "low")],
        medium: [step("openrouter", "@preset/lstack-ling-3-0-flash", "medium"), step("deepseek", "deepseek-flash", "high")],
        high: [step("openrouter", "@preset/lstack-ling-3-0-flash", "high"), step("deepseek", "deepseek-flash", "high")],
      },
    },
    worker: {
      alias: "worker",
      routes: {
        low: [step(provider, "gpt-6-luna", "low")],
        medium: [step(provider, "gpt-6-luna", "medium")],
        // Hand-curated offload: worker/high stays on DeepSeek whatever the preset file is called.
        high: [step("deepseek", "deepseek-flash", "high")],
      },
    },
    expert: {
      alias: "expert",
      routes: { low: [step(provider, "gpt-6-luna", "xhigh")], medium: [step(provider, "gpt-6.1-sol", "medium")], high: [step(provider, "gpt-6.1-sol", "xhigh")] },
    },
  };
}

function writePreset(home: string, name: string, payload: unknown): string {
  const dir = join(home, "presets");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(payload));
  return file;
}

describe("switch-codex CLI output", () => {
  test("canonicalizes a target from a legacy prior profile and preserves unrelated config", () => {
    const config = {
      ...fixtureConfig(),
      combos: { untouched: { members: [] } },
      apiKeys: [{ id: "admission", name: "test", key: "admission-secret", createdAt: "now" }],
      routingProfiles: {
        lead: { alias: "lead", routes: { low: [{ candidates: [{ provider: "openai-apikey", model: "gpt-6-luna" }] }] } },
      },
    } as unknown as OcxConfig;

    const next = canonicalPresetConfig(config, "openai-api");

    expect(next.routingPreset).toBe("openai-api");
    expect(next.routingProfiles?.lead?.unknownEvidence).toEqual({ capability: "allow", health: "penalize", quota: "penalize", cost: "penalize" });
    expect(next.routingProfiles?.expert?.routes?.low?.[0]?.candidates).toEqual([{ provider: "openai-apikey", model: "gpt-6-luna", upstreamEffort: "xhigh" }]);
    expect(next.routingProfiles?.expert?.routes?.high?.[0]?.candidates).toEqual([{ provider: "openai-apikey", model: "gpt-6.1-sol", upstreamEffort: "xhigh" }]);
    expect(next.providers["openai-apikey"]?.apiKey).toBe("fixture");
    expect(next.apiKeys).toEqual(config.apiKeys);
    expect(next.combos).toEqual(config.combos);
  });

  test("formats a successful switch as a concise route summary instead of opaque hashes", () => {
    const source = readFileSync(repoPath("scripts", "switch-codex.ts"), "utf8");
    expect(source).toContain("OpenCodeX preset switched to ${name}.");
    expect(source).toContain("Logical routes:");
    expect(source).toContain("Verified: health, readiness, and runtime routing snapshot.");
    expect(source).not.toContain("const models = await get(\"/v1/models\")");
    expect(source).toContain("Rollback snapshot saved:");
    expect(source).toContain("OpenCodeX status: ");
    expect(source).toContain("configuration was not changed");
    expect(source).toContain("const PROXY_DISCOVERY = { timeoutMs: 5_000, attempts: 3 }");
    expect(source).toContain("/v1/models also resolves Codex OAuth entitlements");
    expect(source).toContain("const MANAGEMENT_TIMEOUT_MS = 20_000;");
    // Presets are plain files now: a switch installs one, nothing is compiled.
    expect(source).toContain("readPresetFragment(name)");
    expect(source).toContain("next.routingProfiles = structuredClone(fragment.routingProfiles)");
  });

  test("dry run prints the routing table from the preset file", async () => {
    const home = mkdtempSync(join("/tmp", "switch-codex-dry-run-"));
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify(fixtureConfig()));
      writePreset(home, "openai", { routingProfiles: presetProfiles("openai") });
      const child = Bun.spawn([process.execPath, "run", repoPath("scripts", "switch-codex.ts"), "openai"], {
        cwd: repoPath(),
        env: { ...process.env, OPENCODEX_HOME: home, OCX_SWITCH_CONFIG: join(home, "config.json"), OCX_SWITCH_DRY_RUN: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(stdout).toContain("Dry run: OpenCodeX would install preset openai.json.");
      expect(stdout).toContain("lead    openai/gpt-6-luna");
      expect(stdout).toContain("worker  openai/gpt-6-luna → deepseek/deepseek-flash");
      expect(stdout).toContain("expert  openai/gpt-6-luna → openai/gpt-6.1-sol");
      expect(stdout).toContain("bot     openrouter/@preset/lstack-ling-3-0-flash → deepseek/deepseek-flash");
      expect(stdout).not.toContain("configHash");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("openai-api dry run reads the API-key table and keeps the curated worker/high offload", async () => {
    const home = mkdtempSync(join("/tmp", "switch-codex-api-dry-run-"));
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify(fixtureConfig()));
      writePreset(home, "openai-api", { routingProfiles: presetProfiles("openai-apikey") });
      const child = Bun.spawn([process.execPath, "run", repoPath("scripts", "switch-codex.ts"), "openai-api"], {
        cwd: repoPath(),
        env: { ...process.env, OPENCODEX_HOME: home, OCX_SWITCH_CONFIG: join(home, "config.json"), OCX_SWITCH_DRY_RUN: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(stdout).toContain("lead    openai-apikey/gpt-6-luna");
      expect(stdout).toContain("worker  openai-apikey/gpt-6-luna → deepseek/deepseek-flash");
      expect(stdout).toContain("expert  openai-apikey/gpt-6-luna → openai-apikey/gpt-6.1-sol");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a missing preset file is reported with the available names", async () => {
    const home = mkdtempSync(join("/tmp", "switch-codex-missing-preset-"));
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify(fixtureConfig()));
      writePreset(home, "deepseek", { routingProfiles: presetProfiles() });
      const child = Bun.spawn([process.execPath, "run", repoPath("scripts", "switch-codex.ts"), "nope"], {
        cwd: repoPath(),
        env: { ...process.env, OPENCODEX_HOME: home, OCX_SWITCH_CONFIG: join(home, "config.json"), OCX_SWITCH_DRY_RUN: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(stdout).toBe("");
      expect(exitCode).toBe(1);
      expect(stderr).toContain("preset nope.json not found");
      expect(stderr).toContain("available: deepseek");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("prints concise failure and rollback failure without stacks by default", () => {
    const operation = new Error("cannot identify the running OpenCodeX process");
    const rollback = new Error("service did not become ready after graceful restart");
    const rendered = formatSwitchError(new SwitchApplyError(operation, rollback));
    expect(rendered).toContain("switch-codex failed: apply failed: cannot identify the running OpenCodeX process; snapshot restored, but runtime rollback could not be verified: service did not become ready after graceful restart");
    expect(rendered).not.toContain("original error:");
    expect(rendered).not.toContain("cli-switch-codex.test.ts");
    expect(rendered).not.toContain("Unhandled");
  });

  test("the executable reports a caught failure with one concise stderr diagnostic", async () => {
    const home = mkdtempSync(join("/tmp", "switch-codex-test-"));
    try {
      const child = Bun.spawn([process.execPath, "run", repoPath("scripts", "switch-codex.ts"), "openai"], {
        cwd: repoPath(),
        env: { ...process.env, OPENCODEX_HOME: home, OCX_SWITCH_CONFIG: join(home, "missing-config.json"), OCX_SWITCH_SNAPSHOT_DIR: join(home, "snapshots") },
        stdout: "pipe", stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(exitCode).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("switch-codex failed:");
      expect(stderr).toContain("ENOENT: no such file or directory");
      expect(stderr).not.toContain("scripts/switch-codex.ts");
      expect(stderr).not.toContain("Unhandled");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the executable reports both apply and rollback failures in one diagnostic", async () => {
    const home = mkdtempSync(join("/tmp", "switch-codex-test-"));
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify(fixtureConfig()));
      writePreset(home, "openai", { routingProfiles: presetProfiles("openai") });
      const child = Bun.spawn([process.execPath, "run", repoPath("scripts", "switch-codex.ts"), "openai"], {
        cwd: repoPath(),
        env: { ...process.env, OPENCODEX_HOME: home, OCX_SWITCH_CONFIG: join(home, "config.json"), OCX_SWITCH_SNAPSHOT_DIR: join(home, "snapshots") },
        stdout: "pipe", stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(exitCode).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("switch-codex failed: could not attest the running OpenCodeX process after three bounded health probes; configuration was not changed");
      expect(stderr).not.toContain("rollback verification failed");
      expect(stderr).not.toContain("original error:");
      expect(stderr).not.toContain("scripts/switch-codex.ts");
      expect(stderr).not.toContain(home);
      expect(stderr).not.toContain("Unhandled");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("switch-codex preset files", () => {
  test("reads both the wrapped and the bare routing-profils shape", () => {
    const dir = mkdtempSync(join("/tmp", "switch-codex-presets-"));
    try {
      writeFileSync(join(dir, "wrapped.json"), JSON.stringify({ routingProfiles: presetProfiles() }));
      writeFileSync(join(dir, "bare.json"), JSON.stringify(presetProfiles()));
      expect(readPresetFragment("wrapped", dir).routingProfiles).toEqual(presetProfiles() as unknown as Record<string, unknown>);
      expect(readPresetFragment("bare", dir).routingProfiles).toEqual(presetProfiles() as unknown as Record<string, unknown>);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("lists available presets alphabetically and ignores other files", () => {
    const dir = mkdtempSync(join("/tmp", "switch-codex-presets-"));
    try {
      writeFileSync(join(dir, "openai.json"), "{}");
      writeFileSync(join(dir, "deepseek.json"), "{}");
      writeFileSync(join(dir, "notes.md"), "ignore me");
      expect(listPresets(dir)).toEqual(["deepseek", "openai"]);
      expect(listPresets(join(dir, "missing"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a preset that points at an unconfigured or legacy provider", () => {
    const config = fixtureConfig();
    const ghost = presetProfiles();
    ghost.worker.routes.high = [step("ghost", "x", "high")] as never;
    expect(() => validatePresetProfiles(config, ghost as unknown as Record<string, unknown>, "preset ghost")).toThrow("provider ghost is not configured");

    const legacy = presetProfiles();
    legacy.worker.routes.high = [step("deepseek-worker", "deepseek-flash", "high")] as never;
    expect(() => validatePresetProfiles(config, legacy as unknown as Record<string, unknown>, "preset legacy")).toThrow("legacy provider");

    const missing = presetProfiles() as Record<string, unknown>;
    delete (missing.worker as { routes: Record<string, unknown> }).routes.medium;
    expect(() => validatePresetProfiles(config, missing, "preset missing")).toThrow("missing worker/medium");
  });
});
