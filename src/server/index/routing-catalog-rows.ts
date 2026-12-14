import type { OcxConfig } from "../../types";
import { logicalModelCatalogRows } from "../../routing/presets";
import { routingRuntimeSnapshotForConfig } from "../../routing/runtime-snapshot";

export function routingCatalogRows(config: OcxConfig, listAllows: (provider: string, model: string) => boolean) {
  const catalogConfig = {
    ...config,
    routingProfiles: { ...(routingRuntimeSnapshotForConfig(config)?.routingProfiles ?? config.routingProfiles ?? {}) },
  };
  return logicalModelCatalogRows(catalogConfig).filter(row => {
    const routes = catalogConfig.routingProfiles?.[row.id]?.routes;
    const targets = Object.values(routes ?? {}).flatMap(steps => steps.flatMap(step => step.candidates));
    return targets.length > 0 && targets.every(target => listAllows(target.provider, target.model));
  });
}
