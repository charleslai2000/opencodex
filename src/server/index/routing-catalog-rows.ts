import type { OcxConfig, OcxRoutingProfileConfig } from "../../types";
import { logicalModelCatalogRows, type LogicalModelCatalogRow } from "../../routing/presets";
import { routingRuntimeSnapshotForConfig } from "../../routing/runtime-snapshot";

function filterLogicalCatalogRows(
  rows: readonly LogicalModelCatalogRow[],
  profiles: Readonly<Record<string, OcxRoutingProfileConfig>> | undefined,
  listAllows: (provider: string, model: string) => boolean,
): LogicalModelCatalogRow[] {
  return rows.filter(row => {
    const routes = profiles?.[row.id]?.routes;
    const targets = Object.values(routes ?? {}).flatMap(steps => steps.flatMap(step => step.candidates));
    return targets.length > 0 && targets.every(target => listAllows(target.provider, target.model));
  });
}

/**
 * Project logical preset rows from the published runtime snapshot first. The
 * snapshot is the immutable generation a turn/catalog consumer sees; only
 * callers without an installed runtime fall back to compiling the logical rows
 * from the current config. Admission scope filtering remains Release-owned:
 * a row is visible only when every target in its profile routes is admitted.
 */
export function routingCatalogRows(config: OcxConfig, listAllows: (provider: string, model: string) => boolean) {
  const snapshot = routingRuntimeSnapshotForConfig(config);
  if (snapshot) return filterLogicalCatalogRows(snapshot.logicalCatalog, snapshot.routingProfiles, listAllows);
  return filterLogicalCatalogRows(logicalModelCatalogRows(config), config.routingProfiles, listAllows);
}
