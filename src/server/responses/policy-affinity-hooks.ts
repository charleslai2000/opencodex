import type { RouteResult } from "../../router";
import {
  orderedAffinityKey,
  orderedPlacementKey,
  policyAffinityKey,
  rememberOrderedAffinityForSelection,
  rememberPolicyAffinityForSelection,
} from "../../routing/session-affinity";
import type { RequestLogContext } from "../request-log";
import type { PolicyRequestScope } from "./policy-request-scope";

type CompletionOptions = { onResponseComplete?: (model: string) => void };

export function installPolicySelectionAffinity(args: {
  routed: RouteResult;
  principal: string | undefined;
  placementPrincipal: string | undefined;
  lane: string;
  logCtx: RequestLogContext;
  options: CompletionOptions;
  policyScope: PolicyRequestScope;
  resolveServed: (model: string) => RouteResult;
}): void {
  const { routed, principal, placementPrincipal, lane, logCtx, options, policyScope, resolveServed } = args;
  if (routed.routeKind === "policy" && !routed.orderedRoute && routed.routeDecision?.profile) {
    const key = policyAffinityKey(principal, routed.routeDecision.profile.id, lane);
    if (key) {
      logCtx.policyAffinityKey = key;
      logCtx.policyAffinityTarget = { provider: routed.providerName, model: routed.modelId };
      const previous = options.onResponseComplete;
      options.onResponseComplete = model => {
        if (logCtx.policyAffinityKey && logCtx.policyAffinityTarget) {
          try {
            const served = resolveServed(model);
            if (served.providerName === logCtx.policyAffinityTarget.provider && served.modelId === logCtx.policyAffinityTarget.model) {
              rememberPolicyAffinityForSelection(logCtx.policyAffinityKey, logCtx.policyAffinityTarget);
            }
          } catch { /* an unresolvable terminal model never establishes affinity */ }
        }
        previous?.(model);
      };
    }
  }
  if (!routed.orderedRoute) return;
  const logicalEffort = routed.orderedPlan!.logicalEffort;
  logCtx.routeDecision = routed.routeDecision;
  policyScope.orderedPlan = routed.orderedPlan;
  policyScope.orderedEligibility = routed.orderedEligibility;
  policyScope.orderedSelected = routed.orderedSelected;
  policyScope.orderedCandidates = routed.orderedCandidates;
  logCtx.orderedPlacementKey = placementPrincipal && routed.routeDecision?.profile
    ? orderedPlacementKey(placementPrincipal, routed.routeDecision.profile.id, logicalEffort, lane) : undefined;
  logCtx.orderedAffinityKey = routed.routeDecision?.profile
    ? orderedAffinityKey(principal, routed.routeDecision.profile.id, logicalEffort, lane) : undefined;
  const selected = routed.routeDecision?.candidates[routed.routeDecision.selected.candidateIndex];
  if (selected?.stepIndex !== undefined && selected.candidateIndex !== undefined && selected.upstreamEffort) {
    logCtx.orderedAffinityTarget = {
      stepIndex: selected.stepIndex,
      candidateIndex: selected.candidateIndex,
      provider: selected.provider,
      model: selected.model,
      upstreamEffort: selected.upstreamEffort,
    };
    const previous = options.onResponseComplete;
    options.onResponseComplete = model => {
      // Only the completed physical attempt commits affinity. The fallback runner
      // updates the target after a candidate is actually dispatched; a client
      // terminal model is not the logical selector and cannot be re-routed here.
      if (logCtx.orderedAffinityKey && logCtx.orderedAffinityTarget) {
        rememberOrderedAffinityForSelection(logCtx.orderedAffinityKey, logCtx.orderedAffinityTarget);
      }
      previous?.(model);
    };
  }
}

export function applyOrderedUpstreamEffort(
  route: Pick<RouteResult, "orderedUpstreamEffort">,
  parsed: { options: { reasoning?: unknown }; _rawBody?: unknown },
): void {
  if (!route.orderedUpstreamEffort) return;
  parsed.options.reasoning = route.orderedUpstreamEffort;
  if (parsed._rawBody && typeof parsed._rawBody === "object") {
    const raw = parsed._rawBody as { reasoning?: Record<string, unknown> };
    if (raw.reasoning && typeof raw.reasoning === "object") raw.reasoning.effort = route.orderedUpstreamEffort;
  }
}
