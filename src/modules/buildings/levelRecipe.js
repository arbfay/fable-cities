/**
 * Recipe selection for buildings, kept free of rendering so it can be tested headless.
 *
 * A building's look comes from `generate()` seeded by (building seed, level). Each level is a fresh
 * random roll, so on its own a level-up can come out with FEWER homes or jobs than the level before
 * (random floor jitter, re-rolled flat sizes, the lot-size height cap). `levelUpRecipe` tries a few
 * deterministic variants of the new level and keeps the first that grows without shrinking anything,
 * so levelling up never evicts households or cuts jobs.
 */
import { makeRng, hash2 } from '../../shared/random.js';
import { generate } from './generators.js';

/** How many alternative rolls a level-up may try before settling for the best one. */
export const LEVEL_VARIANTS = 12;

/** Recipe for `b` at `b.level`. Variant 0 is the original seed stream (unchanged spawn looks). */
export function recipeFor(b, lot, variant, env) {
  const s = hash2(b.seed | 0, b.level);
  return generate(b, lot, makeRng(variant ? hash2(s, 7919 + variant) : s), env);
}

/** The capacity that matters most for a zone type: homes for residential, jobs for the rest. */
export function primaryCapacity(type) { return type && type.startsWith('res') ? 'residents' : 'jobs'; }

/**
 * Pick the recipe for a level-up from `prev = { residents, jobs, floors }`.
 * Preference: grows its main capacity, loses nothing and is no shorter → grows without losing
 * capacity → the largest main capacity found (the caller then floors the numbers at `prev`).
 * Returns { recipe, variant }.
 */
export function levelUpRecipe(b, lot, prev, env, variants = LEVEL_VARIANTS) {
  const key = primaryCapacity(b.type);
  const other = key === 'residents' ? 'jobs' : 'residents';
  const p = { residents: prev.residents || 0, jobs: prev.jobs || 0, floors: prev.floors || 0 };
  let fallback = null, fallbackScore = -Infinity, keep = null;
  for (let v = 0; v < variants; v++) {
    const r = recipeFor(b, lot, v, env);
    const main = r[key] || 0, side = r[other] || 0;
    const noLoss = main >= p[key] && side >= p[other];
    if (noLoss && main > p[key] && (r.floors || 0) >= p.floors) return { recipe: r, variant: v };
    if (noLoss && main > p[key] && !keep) keep = { recipe: r, variant: v };
    const score = main + (noLoss ? 1e6 : 0);
    if (score > fallbackScore) { fallbackScore = score; fallback = { recipe: r, variant: v }; }
  }
  return keep || fallback;
}
