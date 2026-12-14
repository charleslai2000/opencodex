import { createHash } from "node:crypto";

export interface ReplicaPlacementCandidate { provider: string; model: string; }

function hrwDigest(affinityKey: string, candidate: ReplicaPlacementCandidate): string {
  return createHash("sha256").update(affinityKey).update("\u0000").update(`${candidate.provider}\u0000${candidate.model}`).digest("hex");
}

/** Deterministic rendezvous/HRW preference order, highest hash first. */
export function rankCandidatesByHrw<T extends ReplicaPlacementCandidate>(affinityKey: string, candidates: readonly T[]): T[] {
  return candidates.map((candidate, index) => ({ candidate, index, digest: hrwDigest(affinityKey, candidate) }))
    .sort((a, b) => b.digest.localeCompare(a.digest) || a.index - b.index)
    .map(row => row.candidate);
}

export function chooseReplicaByHrw(affinityKey: string, candidates: readonly ReplicaPlacementCandidate[]): ReplicaPlacementCandidate | undefined {
  return rankCandidatesByHrw(affinityKey, candidates)[0];
}
