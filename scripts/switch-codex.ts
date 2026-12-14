#!/usr/bin/env bun
/**
 * V1.1 preset switcher. The preset matrix lives in src/routing/presets.ts; this
 * command only persists complete routing profiles and never mutates legacy combos.
 */
import { createHash } from "node:crypto";
import { chownSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyRoutingPreset, logicalModelCatalogRows, type RoutingPresetName } from "../src/routing/presets";
import { buildRoutingRuntimeSnapshot } from "../src/routing/runtime-snapshot";
import type { OcxConfig, OcxRoutingProfileConfig } from "../src/types";
import { findLiveProxy } from "../src/server/proxy-liveness";
import { requestBoundLocalRoutingReload, requestBoundLocalRoutingState } from "../src/server/local-routing-reload-client";
import { directLocalHttpFetch } from "../src/server/direct-local-http";

const roles = ["lead", "bot", "worker", "expert"] as const;
const efforts = ["low", "medium", "high"] as const;
type Role = typeof roles[number];
const home = process.env.OPENCODEX_HOME ?? join(process.env.HOME ?? "/root", ".config", "opencodex");
const configPath = process.env.OCX_SWITCH_CONFIG ?? join(home, "config.json");
const snapshotDir = process.env.OCX_SWITCH_SNAPSHOT_DIR ?? join(home, "switch-snapshots");
// Presets are plain JSON files on the server; a switch just installs one of them.
const presetsDir = process.env.OCX_SWITCH_PRESETS_DIR ?? join(dirname(configPath), "presets");
const baseUrl = (process.env.OCX_SWITCH_BASE_URL ?? "http://127.0.0.1:3456").replace(/\/$/, "");
const dryRun = process.env.OCX_SWITCH_DRY_RUN === "1";
const PROXY_DISCOVERY = { timeoutMs: 5_000, attempts: 3 } as const;
const USAGE = "usage: switch-codex <preset-file>|status|save <preset-name>|rollback  (presets live in the config directory as <name>.json)";
const MANAGEMENT_TIMEOUT_MS = 20_000;
const repositoryRoot = dirname(import.meta.dir).replaceAll("\\", "/").replace(/\/$/, "");

const PATH_TOKEN = /((?:[A-Za-z]:[\\/]|\/)(?:[^\\/\s"'`<>()[\],;:]+[\\/])*[^\\/\s"'`<>()[\],;:]+)(:\d+(?::\d+)?)?/g;
const SECRET_ASSIGNMENT = /((?:authorization|proxy-authorization|(?:x-)?api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|id[-_ ]?token|password|passwd|secret|credential|cookie|set-cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:bearer|basic)\s+[^\s,;]+|[^\s,;]+)/gi;
const BEARER_CREDENTIAL = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const TOKEN_LIKE_CREDENTIAL = /\b(?:sk|rk|pk|ghp|glpat|sess)-[A-Za-z0-9_-]{12,}\b/gi;
const REQUEST_DATA = /\b((?:(?:request|response)\s+)?(?:body|payload|metadata|headers))\s*[:=]\s*.*$/i;
const URL_QUERY = /([?&][^\s"'<>]*?=)[^\s"'<>]+/g;

function redactPath(_match: string, path: string, suffix = ""): string {
  const normalized = path.replaceAll("\\", "/");
  if (normalized === repositoryRoot || normalized.startsWith(`${repositoryRoot}/`)) {
    return `${normalized.slice(repositoryRoot.length + 1)}${suffix}`;
  }
  return `<private-path>${suffix}`;
}

function redactDiagnosticText(value: string): string {
  let safe = value.replace(REQUEST_DATA, "$1=<redacted>");
  safe = safe.replace(URL_QUERY, "$1<redacted>");
  safe = safe.replace(SECRET_ASSIGNMENT, "$1<redacted>");
  safe = safe.replace(BEARER_CREDENTIAL, match => match.split(/\s+/, 1)[0]! + " <redacted>");
  safe = safe.replace(TOKEN_LIKE_CREDENTIAL, "<redacted>");
  return safe.replace(PATH_TOKEN, redactPath);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorStack(error: unknown): string {
  if (!(error instanceof Error)) return redactDiagnosticText(String(error));
  return `${redactDiagnosticText(error.name || "Error")}: ${redactDiagnosticText(error.message)}\n${(error.stack?.split("\n").slice(1) ?? []).map(redactDiagnosticText).join("\n")}`;
}

export class SwitchApplyError extends Error {
  constructor(
    readonly operationError: unknown,
    readonly rollbackError?: unknown,
  ) {
    super(
      rollbackError === undefined
        ? `apply failed; snapshot restored: ${errorMessage(operationError)}`
        : `apply failed: ${errorMessage(operationError)}; snapshot restored, but runtime rollback could not be verified: ${errorMessage(rollbackError)}`,
      { cause: operationError },
    );
    this.name = "SwitchApplyError";
  }
}

/** Format CLI failures without Bun's uncaught-exception wrapper or lost causes. */
export function formatSwitchError(error: unknown): string {
  const debug = process.env.OCX_SWITCH_DEBUG === "1";
  if (error instanceof SwitchApplyError) {
    const message = `switch-codex failed: ${error.message}`;
    if (error.rollbackError === undefined) return message;
    return `${message}${debug ? `\n${errorStack(error.operationError)}\n${errorStack(error.rollbackError)}` : ""}`;
  }
  const reason = errorMessage(error);
  return `switch-codex failed: ${reason}${debug ? `\n${errorStack(error)}` : ""}`;
}

function sha256(bytes: Uint8Array | string): string { return createHash("sha256").update(bytes).digest("hex"); }
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
function readConfig(): { config: OcxConfig; bytes: Buffer } {
  const bytes = readFileSync(configPath);
  return { config: JSON.parse(bytes.toString()) as OcxConfig, bytes };
}
function writeAtomic(bytes: Uint8Array): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const existing = existsSync(configPath) ? statSync(configPath) : undefined;
  const mode = existing ? existing.mode & 0o777 : 0o600;
  const temp = `${configPath}.switch-${process.pid}-${Date.now()}.tmp`;
  writeFileSync(temp, bytes, { mode });
  chmodSync(temp, mode);
  if (existing && process.platform !== "win32") chownSync(temp, existing.uid, existing.gid);
  renameSync(temp, configPath);
}
function profileState(config: OcxConfig): Record<string, unknown> {
  const profiles = config.routingProfiles ?? {};
  return Object.fromEntries(roles.map(role => [role, profiles[role] ?? null]));
}
function validatePreset(config: OcxConfig, name: RoutingPresetName): void {
  const profiles = config.routingProfiles ?? {};
  for (const role of roles) {
    const profile = profiles[role] as any;
    if (!profile || typeof profile !== "object" || !profile.routes) throw new Error(`preset ${name}: missing routes profile ${role}`);
    if (profile.advertisedContextWindow !== 400_000 || profile.advertisedMaxOutputTokens !== 128_000) throw new Error(`preset ${name}: invalid policy limits for ${role}`);
    for (const effort of efforts) {
      const candidates = profile.routes[effort]?.[0]?.candidates;
      if (!Array.isArray(candidates) || candidates.length === 0) throw new Error(`preset ${name}: missing ${role}/${effort}`);
      for (const candidate of candidates) {
        if (candidate.provider === "deepseek-worker" || candidate.provider === "deepseek-control" || candidate.provider === "deepseek-expert") throw new Error(`preset ${name}: legacy provider in ${role}/${effort}`);
      }
    }
  }
}
export interface PresetFragment {
  /** Routing profiles copied verbatim into config.json by a switch. */
  routingProfiles: Record<string, unknown>;
  /** Optional label; only kept when it still matches the runtime's compiled preset matrix. */
  routingPreset?: string;
}
const LEGACY_ROUTING_PROVIDERS = new Set(["deepseek-worker", "deepseek-control", "deepseek-expert"]);
export function listPresets(dir = presetsDir): string[] {
  try {
    return readdirSync(dir).filter(file => file.endsWith(".json")).map(file => file.slice(0, -".json".length)).sort();
  } catch {
    return [];
  }
}
/**
 * Read one preset file. The file is either `{ "routingProfiles": { lead, bot, worker, expert } }`
 * or the bare `{ lead, bot, worker, expert }` map. Nothing is compiled: whatever the file says is
 * what gets written into config.json.
 */
export function readPresetFragment(name: string, dir = presetsDir): PresetFragment {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`invalid preset name: ${name}`);
  const file = join(dir, `${name}.json`);
  if (!existsSync(file)) throw new Error(`preset ${name}.json not found in ${dir} (available: ${listPresets(dir).join(", ") || "none"})`);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const routingProfiles = (parsed.routingProfiles ?? parsed) as Record<string, unknown>;
  const routingPreset = typeof parsed.routingPreset === "string" ? parsed.routingPreset : undefined;
  return { routingProfiles, routingPreset };
}
/** Structural pre-flight: every role/effort needs a non-empty candidate list on a configured provider. */
export function validatePresetProfiles(config: OcxConfig, profiles: Record<string, unknown>, label: string): void {
  for (const role of roles) {
    const profile = profiles[role] as { routes?: Record<string, unknown> } | undefined;
    if (!profile || typeof profile !== "object" || !profile.routes) throw new Error(`${label}: missing routing profile ${role}`);
    for (const effort of efforts) {
      const steps = profile.routes[effort];
      if (!Array.isArray(steps) || steps.length === 0) throw new Error(`${label}: missing ${role}/${effort}`);
      for (const step of steps as Array<{ candidates?: Array<{ provider?: string; model?: string }> }>) {
        const candidates = step?.candidates;
        if (!Array.isArray(candidates) || candidates.length === 0) throw new Error(`${label}: empty candidates at ${role}/${effort}`);
        for (const candidate of candidates) {
          if (typeof candidate?.provider !== "string" || typeof candidate?.model !== "string") throw new Error(`${label}: candidate needs provider and model at ${role}/${effort}`);
          if (LEGACY_ROUTING_PROVIDERS.has(candidate.provider)) throw new Error(`${label}: legacy provider ${candidate.provider} at ${role}/${effort}`);
          if (!config.providers?.[candidate.provider]) throw new Error(`${label}: provider ${candidate.provider} is not configured (${role}/${effort})`);
        }
      }
    }
  }
}
export function canonicalPresetConfig(config: OcxConfig, name: RoutingPresetName): OcxConfig {
  const next = applyRoutingPreset(structuredClone(config), name) as OcxConfig;
  if (next.providerContextCaps?.openai !== undefined) { next.providerContextCaps = { ...next.providerContextCaps }; delete next.providerContextCaps.openai; if (Object.keys(next.providerContextCaps).length === 0) delete next.providerContextCaps; }
  const compiled = buildRoutingRuntimeSnapshot(next);
  next.routingProfiles = structuredClone(compiled.routingProfiles) as Record<string, OcxRoutingProfileConfig>;
  const projection = compiled.openrouterRoutingMetadata;
  if (next.providers.openrouter && projection) {
    const prior = next.providers.openrouter;
    next.providers.openrouter = {
      ...prior,
      models: [...new Set([...(prior.models ?? []), ...(projection.models ?? [])])],
      ...(projection.modelReasoningEfforts ? { modelReasoningEfforts: { ...(prior.modelReasoningEfforts ?? {}), ...projection.modelReasoningEfforts } } : {}),
      ...(projection.modelReasoningEffortMap ? { modelReasoningEffortMap: { ...(prior.modelReasoningEffortMap ?? {}), ...projection.modelReasoningEffortMap } } : {}),
    };
  }
  validatePreset(next, name);
  return next;
}
function token(): string | undefined {
  const explicit = process.env.OCX_SWITCH_ADMIN_TOKEN; if (explicit) return explicit;
  const path = process.env.OCX_SWITCH_ADMIN_TOKEN_FILE ?? join(home, "admin-api-token");
  return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
}
async function get(path: string): Promise<{ response: Response; body: unknown }> {
  const headers: Record<string, string> = {};
  if (path === "/v1/models") {
    const apiKey = readConfig().config.apiKeys?.[0]?.key;
    if (apiKey) { headers.authorization = `Bearer ${apiKey}`; headers["x-opencodex-api-key"] = apiKey; }
  } else {
    const t = token(); if (t) headers.authorization = `Bearer ${t}`;
  }
  const response = await directLocalHttpFetch(`${baseUrl}${path}`, { headers, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(MANAGEMENT_TIMEOUT_MS) }, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
  const text = await response.text(); let body: unknown; try { body = JSON.parse(text); } catch { body = text.slice(0, 200); }
  return { response, body };
}
async function verify(expectedConfigHash?: string, expectedSnapshot?: ReturnType<typeof buildRoutingRuntimeSnapshot>, runtimeState?: { routingFingerprint: string; routingPreset: string | null; routingProfiles: unknown; catalog: unknown; pid: number; expectedPid: number }): Promise<{ configHash: string; catalogHash: string; profileHash: string; routingFingerprint: string }> {
  const health = await get("/healthz"); if (!health.response.ok) throw new Error(`healthz ${health.response.status}`);
  const ready = await get("/readyz"); if (!ready.response.ok) throw new Error(`readyz ${ready.response.status}`);
  const profiles = await get("/api/routing-profiles"); if (!profiles.response.ok) throw new Error(`routing profiles ${profiles.response.status}`);
  const listed = (profiles.body as any)?.profiles; if (!Array.isArray(listed)) throw new Error("routing profiles response malformed");
  for (const role of roles) if (!listed.some((p: any) => p.id === role)) throw new Error(`catalog missing profile ${role}`);
  // Preset switching is verified against the authenticated runtime routing snapshot below.
  // /v1/models also resolves Codex OAuth entitlements and may fail for unrelated account-token
  // refresh reasons; coupling preset application to that endpoint can reject a valid route switch.
  const configHash = sha256(readFileSync(configPath)); if (expectedConfigHash && configHash !== expectedConfigHash) throw new Error("config hash mismatch");
  if (expectedSnapshot && runtimeState) {
    if (runtimeState.routingFingerprint !== expectedSnapshot.routingFingerprint
      || runtimeState.routingPreset !== expectedSnapshot.routingPreset
      || stable(runtimeState.routingProfiles) !== stable(expectedSnapshot.routingProfiles)
      || stable(runtimeState.catalog) !== stable(expectedSnapshot.logicalCatalog)) throw new Error("runtime routing snapshot mismatch");
    if (runtimeState.pid !== runtimeState.expectedPid) throw new Error("runtime PID changed");
  }
  return { configHash, catalogHash: sha256(stable(expectedSnapshot?.logicalCatalog ?? [])), profileHash: sha256(stable(listed.filter((p: any) => roles.includes(p.id)))), routingFingerprint: runtimeState?.routingFingerprint ?? "" };
}
function snapshot(bytes: Buffer, oldPreset: unknown): string { mkdirSync(snapshotDir, { recursive: true, mode: 0o700 }); const path = join(snapshotDir, `config-${Date.now()}-${String(oldPreset ?? "unknown")}.json`); writeFileSync(path, bytes, { mode: 0o600 }); chmodSync(path, 0o600); return path; }
function describeRoutes(profiles: OcxConfig["routingProfiles"]): string[] {
  const lines: string[] = [];
  for (const role of roles) {
    const targets = new Set<string>();
    for (const effort of efforts) {
      for (const step of profiles?.[role]?.routes?.[effort] ?? []) {
        for (const candidate of step.candidates) targets.add(`${candidate.provider}/${candidate.model}`);
      }
    }
    lines.push(`  ${role.padEnd(7)} ${[...targets].join(" → ") || "(no route)"}`);
  }
  return lines;
}
function printApplySuccess(name: string, config: OcxConfig, snapshotPath: string): void {
  console.log(`OpenCodeX preset switched to ${name}.`);
  console.log("Logical routes:");
  for (const line of describeRoutes(config.routingProfiles)) console.log(line);
  console.log(`Verified: health, readiness, and runtime routing snapshot.`);
  console.log(`Rollback snapshot saved: ${snapshotPath.split(/[\\/]/).at(-1)}`);
}
function printRollbackSuccess(name: string, config: OcxConfig): void {
  console.log(`OpenCodeX config restored from snapshot ${name}.`);
  console.log("Logical routes:");
  for (const line of describeRoutes(config.routingProfiles)) console.log(line);
  console.log("Verified: health, readiness, and runtime routing snapshot.");
}
async function apply(name: string): Promise<void> {
  const disk = readConfig();
  const fragment = readPresetFragment(name);
  validatePresetProfiles(disk.config, fragment.routingProfiles, `preset ${name}`);
  const next = structuredClone(disk.config) as OcxConfig;
  next.routingProfiles = structuredClone(fragment.routingProfiles) as OcxConfig["routingProfiles"];
  // The preset file owns the routing table; the label is dropped because the runtime validates it
  // against its own compiled matrix (a curated table never matches). Keep it only when it fits.
  delete next.routingPreset;
  if (fragment.routingPreset) {
    const labelled = { ...next, routingPreset: fragment.routingPreset } as OcxConfig;
    try {
      buildRoutingRuntimeSnapshot(labelled);
      next.routingPreset = fragment.routingPreset as OcxConfig["routingPreset"];
    } catch (error) {
      console.log(`Ignoring routingPreset "${fragment.routingPreset}" in ${name}.json: ${errorMessage(error)}`);
    }
  }
  buildRoutingRuntimeSnapshot(next);
  const nextBytes = Buffer.from(`${JSON.stringify(next, null, 2)}\n`);
  if (dryRun) {
    console.log(`Dry run: OpenCodeX would install preset ${name}.json.`);
    console.log("Logical routes:");
    for (const line of describeRoutes(next.routingProfiles)) console.log(line);
    return;
  }
  const snap = snapshot(disk.bytes, name);
  const target = await findLiveProxy(PROXY_DISCOVERY);
  if (!target) throw new Error("could not attest the running OpenCodeX process after three bounded health probes; configuration was not changed");
  try {
    writeAtomic(nextBytes);
    const diskAfterWrite = readFileSync(configPath);
    const diskJson = JSON.parse(diskAfterWrite.toString()) as OcxConfig;
    const diskSnapshot = buildRoutingRuntimeSnapshot(diskJson);
    await requestBoundLocalRoutingReload(target, { readConfigBytes: () => readFileSync(configPath), timeoutMs: MANAGEMENT_TIMEOUT_MS });
    const runtime = await requestBoundLocalRoutingState(target, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
    const expected = buildRoutingRuntimeSnapshot(next);
    if (sha256(diskAfterWrite) !== sha256(nextBytes)) throw new Error("disk bytes differ from normalized target bytes");
    if (stable(diskJson) !== stable(next)) throw new Error("disk JSON differs from written config");
    if (diskSnapshot.routingFingerprint !== expected.routingFingerprint) throw new Error("disk snapshot differs from written config");
    try { await verify(sha256(diskAfterWrite), diskSnapshot, { ...runtime, expectedPid: target.pid! }); }
    catch (verifyError) {
      const expectedProfiles = diskSnapshot.routingProfiles as Record<string, unknown>;
      const actualProfiles = runtime.routingProfiles as Record<string, unknown>;
      const mismatch = roles.find(role => stable(expectedProfiles[role]) !== stable(actualProfiles?.[role]));
      if (mismatch) throw new Error(`disk/runtime first mismatch at ${mismatch}: disk=${stable(expectedProfiles[mismatch])} runtime=${stable(actualProfiles?.[mismatch])}`);
      throw new Error(`disk/runtime snapshot mismatch: fingerprint disk=${diskSnapshot.routingFingerprint} runtime=${runtime.routingFingerprint}; ${errorMessage(verifyError)}`);
    }
    printApplySuccess(name, next, snap);
  }
  catch (error) {
    // Restore the exact bytes we started from, then prove the runtime took them back.
    writeAtomic(disk.bytes);
    try {
      const restoreTarget = await findLiveProxy(PROXY_DISCOVERY);
      if (!restoreTarget) throw new Error("could not attest the running OpenCodeX process after three probes while restoring the previous config");
      await requestBoundLocalRoutingReload(restoreTarget, { readConfigBytes: () => readFileSync(configPath), timeoutMs: MANAGEMENT_TIMEOUT_MS });
      const runtime = await requestBoundLocalRoutingState(restoreTarget, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
      const expected = buildRoutingRuntimeSnapshot(JSON.parse(disk.bytes.toString()) as OcxConfig);
      await verify(sha256(disk.bytes), expected, { ...runtime, expectedPid: restoreTarget.pid! });
    }
    catch (rollbackError) { throw new SwitchApplyError(error, rollbackError); }
    throw new SwitchApplyError(error);
  }
}
/**
 * Capture the routing table currently on disk as a reusable preset file.
 */
function save(name: string | undefined): void {
  if (!name) throw new Error("usage: switch-codex save <preset-name>");
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`invalid preset name: ${name}`);
  const file = join(presetsDir, `${name}.json`);
  if (existsSync(file)) throw new Error(`preset ${name}.json already exists: remove it first`);
  const { config } = readConfig();
  const profiles = config.routingProfiles ?? {};
  validatePresetProfiles(config, profiles as Record<string, unknown>, "current config");
  mkdirSync(presetsDir, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ name, capturedAt: new Date().toISOString(), routingProfiles: profiles }, null, 2)}\n`, { mode: 0o600 });
  console.log(`Saved current routing as ${name}.json.`);
}
async function rollback(): Promise<void> {
  let names: string[] = [];
  try { names = readdirSync(snapshotDir).filter(file => file.startsWith("config-") && file.endsWith(".json")).sort(); } catch { /* no snapshot dir yet */ }
  const name = names.at(-1);
  if (!name) throw new Error("no preset snapshot available");
  const bytes = readFileSync(join(snapshotDir, name));
  const restored = JSON.parse(bytes.toString()) as OcxConfig;
  const expected = buildRoutingRuntimeSnapshot(restored);
  const currentBytes = readConfig().bytes;
  const target = await findLiveProxy(PROXY_DISCOVERY);
  if (!target) throw new Error("could not attest the running OpenCodeX process after three probes; rollback was not applied");
  try {
    writeAtomic(bytes);
    await requestBoundLocalRoutingReload(target, { readConfigBytes: () => readFileSync(configPath), timeoutMs: MANAGEMENT_TIMEOUT_MS });
    const runtime = await requestBoundLocalRoutingState(target, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
    await verify(sha256(bytes), expected, { ...runtime, expectedPid: target.pid! });
    printRollbackSuccess(name, restored);
  } catch (error) {
    writeAtomic(currentBytes);
    try {
      const restoreTarget = await findLiveProxy(PROXY_DISCOVERY);
      if (!restoreTarget) throw new Error("could not attest the running OpenCodeX process while restoring pre-rollback config");
      await requestBoundLocalRoutingReload(restoreTarget, { readConfigBytes: () => readFileSync(configPath), timeoutMs: MANAGEMENT_TIMEOUT_MS });
      const runtime = await requestBoundLocalRoutingState(restoreTarget, { timeoutMs: MANAGEMENT_TIMEOUT_MS });
      const previous = buildRoutingRuntimeSnapshot(JSON.parse(currentBytes.toString()) as OcxConfig);
      await verify(sha256(currentBytes), previous, { ...runtime, expectedPid: restoreTarget.pid! });
    } catch (restoreError) {
      throw new SwitchApplyError(error, restoreError);
    }
    throw error;
  }
}
async function status(): Promise<void> {
  const current = readConfig();
  const runtime = process.env.OCX_SWITCH_RUNTIME ?? process.env.OPENCODEX_ARTIFACT ?? "unknown";
  const health = await get("/healthz").catch(error => ({ response: { ok: false, status: 0 }, body: String(error) }));
  const ready = await get("/readyz").catch(error => ({ response: { ok: false, status: 0 }, body: String(error) }));
  let checks: any = {};
  try { checks = await verify(); } catch (error) { checks.error = errorMessage(error); }
  const presets = listPresets();
  const active = presets.find(name => {
    try { return stable(readPresetFragment(name, presetsDir).routingProfiles) === stable(current.config.routingProfiles ?? {}); }
    catch { return false; }
  });
  console.log(`OpenCodeX status: ${health.response.ok && ready.response.ok ? "healthy and ready" : "not healthy/ready"}`);
  console.log(`Active preset: ${active ? `${active}.json` : "custom / no preset file matches"}`);
  console.log(`Available presets: ${presets.join(", ") || "none"}`);
  console.log(`Runtime: ${runtime}`);
  if (checks.error) console.log(`Verification issue: ${checks.error}`);
  else console.log("Verified: health, readiness, and persisted logical routing configuration.");
  console.log("Logical routes:");
  for (const line of describeRoutes(current.config.routingProfiles)) console.log(line);
}
export async function main(args: readonly string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = args;
  if (!command) { console.error(USAGE); return 2; }
  if (command === "status") await status();
  else if (command === "rollback") await rollback();
  else if (command === "save") save(rest[0]);
  else if (command.startsWith("-")) { console.error(USAGE); return 2; }
  else await apply(command);
  return 0;
}

if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(formatSwitchError(error)); process.exitCode = 1; }
}
