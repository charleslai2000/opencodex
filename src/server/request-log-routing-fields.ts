/** Internal, request-lifetime routing placement metadata. */
export interface PolicyAffinityLogFields {
  policyAffinityKey?: string;
  policyAffinityTarget?: { provider: string; model: string };
  orderedPlacementKey?: string;
  orderedAffinityKey?: string;
  orderedAffinityTarget?: { stepIndex: number; candidateIndex: number; provider: string; model: string; upstreamEffort: string };
}

/** Request-local ordered placement metadata, never persisted in usage.jsonl. */
export interface OrderedPlacementLogFields {
  orderedPlacementKey?: string;
  orderedAffinityKey?: string;
  orderedAffinityTarget?: { stepIndex: number; candidateIndex: number; provider: string; model: string; upstreamEffort: string };
}
