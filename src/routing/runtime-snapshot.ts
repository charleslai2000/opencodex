import { createHash } from "node:crypto";
import type { OcxConfig, OcxRoutingProfileConfig } from "../types";
import { routingProfileIssues } from "./profile";
import { applyRoutingPreset, logicalModelCatalogRows, type LogicalModelCatalogRow, type RoutingPresetName } from "./presets";

export type RoutingProviderProjection = Pick<NonNullable<OcxConfig["providers"]["openrouter"]>, "models" | "modelReasoningEfforts" | "modelReasoningEffortMap">;
export interface RoutingRuntimeSnapshot {
  readonly routingPreset: RoutingPresetName | null;
  readonly routingProfiles: Readonly<Record<string, OcxRoutingProfileConfig>>;
  readonly openrouterRoutingMetadata: Readonly<RoutingProviderProjection> | null;
  readonly logicalCatalog: readonly LogicalModelCatalogRow[];
  readonly routingFingerprint: string;
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); }
  return value;
}
function routingView(config: OcxConfig, snapshot: Pick<RoutingRuntimeSnapshot, "routingPreset" | "routingProfiles" | "openrouterRoutingMetadata">): OcxConfig {
  const providers = { ...config.providers };
  if (snapshot.openrouterRoutingMetadata && providers.openrouter) {
    const base = providers.openrouter; const projection = snapshot.openrouterRoutingMetadata;
    providers.openrouter = { ...base, models: [...new Set([...(base.models ?? []), ...(projection.models ?? [])])],
      modelReasoningEfforts: { ...(base.modelReasoningEfforts ?? {}), ...(projection.modelReasoningEfforts ?? {}) },
      modelReasoningEffortMap: { ...(base.modelReasoningEffortMap ?? {}), ...(projection.modelReasoningEffortMap ?? {}) } };
  }
  return { ...config, routingPreset: snapshot.routingPreset ?? undefined, routingProfiles: { ...snapshot.routingProfiles }, providers };
}
export function buildRoutingRuntimeSnapshot(config: OcxConfig): RoutingRuntimeSnapshot {
  const preset = config.routingPreset ?? null;
  if (preset !== null && preset !== "openai" && preset !== "openai-api" && preset !== "deepseek") throw new Error("unknown routing preset");
  const compiled = preset ? applyRoutingPreset(config, preset) : config;
  const profiles = structuredClone(compiled.routingProfiles ?? {});
  for (const [id, raw] of Object.entries(profiles)) {
    const issues = routingProfileIssues(id, raw, { ...compiled, routingProfiles: profiles });
    if (issues.length) throw new Error(`Invalid routing profile ${id}: ${issues[0]!.message}`);
  }
  const openrouter = compiled.providers.openrouter;
  const metadata: RoutingProviderProjection | null = preset && openrouter ? {
    models: openrouter.models?.filter(id => id === "@preset/lstack-ling-3-0-flash"),
    modelReasoningEfforts: openrouter.modelReasoningEfforts?.["@preset/lstack-ling-3-0-flash"] ? { "@preset/lstack-ling-3-0-flash": structuredClone(openrouter.modelReasoningEfforts["@preset/lstack-ling-3-0-flash"]) } : undefined,
    modelReasoningEffortMap: openrouter.modelReasoningEffortMap?.["@preset/lstack-ling-3-0-flash"] ? { "@preset/lstack-ling-3-0-flash": structuredClone(openrouter.modelReasoningEffortMap["@preset/lstack-ling-3-0-flash"]) } : undefined,
  } : null;
  const view = routingView(config, { routingPreset: preset, routingProfiles: profiles, openrouterRoutingMetadata: metadata });
  const logicalCatalog = logicalModelCatalogRows(view);
  const routingFingerprint = createHash("sha256").update(stable({ preset, profiles, metadata, logicalCatalog })).digest("hex");
  return freeze({ routingPreset: preset, routingProfiles: profiles, openrouterRoutingMetadata: metadata, logicalCatalog, routingFingerprint });
}
export function buildRoutingRuntimeSnapshotFromRaw(raw: unknown, startupConfig: OcxConfig): RoutingRuntimeSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("routing config must be an object");
  const root = raw as Record<string, unknown>;
  if (root.routingPreset !== undefined && root.routingPreset !== "openai" && root.routingPreset !== "openai-api" && root.routingPreset !== "deepseek") throw new Error("routingPreset is invalid");
  const profiles = root.routingProfiles;
  if (profiles !== undefined && (!profiles || typeof profiles !== "object" || Array.isArray(profiles))) throw new Error("routingProfiles must be an object");
  const projected = structuredClone(startupConfig);
  projected.routingPreset = root.routingPreset as RoutingPresetName | undefined;
  const profileProjection = structuredClone((profiles ?? startupConfig.routingProfiles ?? {}) as Record<string, OcxRoutingProfileConfig>);
  if (root.routingPreset) {
    const presetIds = new Set(["lead", "bot", "worker", "expert"]);
    for (const id of presetIds) delete profileProjection[id];
  }
  projected.routingProfiles = profileProjection;
  return buildRoutingRuntimeSnapshot(projected);
}
export interface TurnRoutingContext { readonly snapshot: RoutingRuntimeSnapshot; readonly config: OcxConfig; }
export function createTurnRoutingContext(startupConfig: OcxConfig, snapshot: RoutingRuntimeSnapshot): TurnRoutingContext { return Object.freeze({ snapshot, config: routingView(startupConfig, snapshot) }); }
export function createRoutingRuntime(startupConfig: OcxConfig) {
  let current = buildRoutingRuntimeSnapshot(startupConfig);
  return { current: () => current, capture: () => createTurnRoutingContext(startupConfig, current), replace: (next: RoutingRuntimeSnapshot) => { current = next; } };
}
const configRuntimes = new WeakMap<OcxConfig, ReturnType<typeof createRoutingRuntime>>();
/** Install an already validated runtime at a composition/publication boundary. */
export function installRoutingRuntimeForConfig(config: OcxConfig, runtime: ReturnType<typeof createRoutingRuntime>): void {
  configRuntimes.set(config, runtime);
}
/** Return only an installed snapshot; requests never compile or validate configuration. */
export function routingTurnContextForConfig(config: OcxConfig): TurnRoutingContext | undefined {
  return configRuntimes.get(config)?.capture();
}
export function routingRuntimeSnapshotForConfig(config: OcxConfig): RoutingRuntimeSnapshot | undefined {
  return configRuntimes.get(config)?.current();
}
export function replaceRoutingRuntimeSnapshotForConfig(config: OcxConfig): RoutingRuntimeSnapshot {
  const next = buildRoutingRuntimeSnapshot(config);
  let runtime = configRuntimes.get(config);
  if (!runtime) { runtime = createRoutingRuntime(config); configRuntimes.set(config, runtime); }
  runtime.replace(next);
  return next;
}
export function replaceRoutingRuntimeSnapshotForTest(runtime: ReturnType<typeof createRoutingRuntime>, next: RoutingRuntimeSnapshot): void { runtime.replace(next); }
