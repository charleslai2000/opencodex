/** Bounded, process-local session placement for policy routes. */

export interface PolicyAffinityTarget { provider: string; model: string; }
export interface OrderedAffinityTarget extends PolicyAffinityTarget {
  stepIndex: number;
  candidateIndex: number;
  upstreamEffort: string;
}

interface Entry<T> extends Object { lastUsedAt: number; value: T; }
export const POLICY_AFFINITY_TTL_MS = 30 * 60 * 1000;
export const POLICY_AFFINITY_MAX_ENTRIES = 4096;
const policyEntries = new Map<string, Entry<PolicyAffinityTarget>>();
const orderedEntries = new Map<string, Entry<OrderedAffinityTarget>>();

export function policyAffinityKey(principal: string | undefined, profileId: string, lane: string | undefined): string | undefined {
  return principal && lane ? `${principal}\u0000${profileId}\u0000${lane}` : undefined;
}
export function orderedPlacementKey(principal: string, profileId: string, effort: string, lane: string): string {
  return `${principal}\u0000${profileId}\u0000${effort}\u0000${lane}`;
}
export function orderedAffinityKey(principal: string | undefined, profileId: string, effort: string, lane: string | undefined): string | undefined {
  return principal && lane ? `${principal}\u0000${profileId}\u0000${effort}\u0000${lane}` : undefined;
}
function lookup<T>(map: Map<string, Entry<T>>, key: string, now = Date.now()): T | undefined {
  for (const [k, entry] of map) if (now - entry.lastUsedAt > POLICY_AFFINITY_TTL_MS) map.delete(k);
  const entry = map.get(key);
  if (!entry) return undefined;
  entry.lastUsedAt = now; map.delete(key); map.set(key, entry);
  return { ...entry.value };
}
function remember<T>(map: Map<string, Entry<T>>, key: string, value: T, now = Date.now()): void {
  for (const [k, entry] of map) if (now - entry.lastUsedAt > POLICY_AFFINITY_TTL_MS) map.delete(k);
  map.delete(key); map.set(key, { value: { ...value }, lastUsedAt: now });
  while (map.size > POLICY_AFFINITY_MAX_ENTRIES) map.delete(map.keys().next().value!);
}
export const lookupPolicyAffinity = (key: string, now?: number) => lookup(policyEntries, key, now);
export const rememberPolicyAffinity = (key: string, target: PolicyAffinityTarget, now?: number) => remember(policyEntries, key, target, now);
export const forgetPolicyAffinity = (key: string) => { policyEntries.delete(key); };
export const lookupOrderedAffinity = (key: string, now?: number) => lookup(orderedEntries, key, now);
export const rememberOrderedAffinity = (key: string, target: OrderedAffinityTarget, now?: number) => remember(orderedEntries, key, target, now);
export const rememberPolicyAffinityForSelection = (key: string | undefined, target: PolicyAffinityTarget, now = Date.now()) => {
  if (!key) return;
  rememberPolicyAffinity(key, target, now);
};
export const rememberOrderedAffinityForSelection = (key: string | undefined, target: OrderedAffinityTarget, now = Date.now()) => {
  if (!key) return;
  rememberOrderedAffinity(key, target, now);
};
export const forgetOrderedAffinity = (key: string) => { orderedEntries.delete(key); };
export function prunePolicyAffinity(now = Date.now()): void {
  for (const map of [policyEntries, orderedEntries]) for (const [key, entry] of map) if (now - entry.lastUsedAt > POLICY_AFFINITY_TTL_MS) map.delete(key);
}
export function clearPolicyAffinity(): void { policyEntries.clear(); orderedEntries.clear(); }
