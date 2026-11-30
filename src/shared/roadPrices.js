/**
 * Road prices — the single source for every module that builds, refunds, charges or displays roads.
 *
 *  - ROAD_BUILD_COST: ₡ per metre, paid when a road is built (tools/roadtool); bulldozing refunds
 *    a share of it (tools/entitytool). Shown in the road catalog (ui/catalog).
 *  - ROAD_UPKEEP: ₡ per metre per game week, charged by simulation/economy and shown in the catalog.
 *
 * Build prices were cut 3x (local 180 → 60 ₡/m): at the old prices the starting cash bought only a
 * 2x2-block grid after power and water, and a metre of low-density street took longer to repay
 * than a game lasts.
 */
export const ROAD_BUILD_COST = Object.freeze({ local: 60, avenue: 140, highway: 300, path: 20 });
export const ROAD_UPKEEP = Object.freeze({ local: 0.30, avenue: 0.64, highway: 1.01, path: 0.07 });

/** ₡ per metre to build `type` (unknown types price as a local road). */
export function roadBuildCost(type) {
  return ROAD_BUILD_COST[type] ?? ROAD_BUILD_COST.local;
}

/** ₡ per metre per week to maintain `type` (unknown types price as a local road). */
export function roadUpkeep(type) {
  return ROAD_UPKEEP[type] ?? ROAD_UPKEEP.local;
}
