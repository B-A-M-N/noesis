#!/usr/bin/env node
/**
 * §behavioral: offline inventory/preview of the behavioral evaluation
 * fixtures. Prints the fixture table, the criteria each fixture measures,
 * and the policy each suggested profile composes. Makes NO model calls and
 * NO billable requests — the live scoring of model outputs against these
 * criteria is a separate, explicitly opt-in workflow (NOESIS_EVAL_CONFIRM=YES,
 * like eval:reasoning), intentionally not implemented here.
 *
 * Consistent with the existing reasoning evaluation workflow: inventory and
 * preview are safe by default; anything billable requires explicit consent.
 */

import { BEHAVIORAL_FIXTURES } from "../apps/server/src/behavioral/fixtures.js";
import { compileBehavioralPolicy, BEHAVIORAL_PROFILES, BEHAVIORAL_MODULES, CORE_DOCTRINE } from "../packages/runtime/src/index.js";
import type { BehavioralProfileId } from "../packages/contracts/src/index.js";

function main(): void {
  console.log("Behavioral evaluation inventory (offline — no model calls)\n");
  console.log(`Core doctrine: ${CORE_DOCTRINE.length} chars, always applied\n`);

  console.log("Profiles:");
  for (const [id, p] of Object.entries(BEHAVIORAL_PROFILES)) {
    const { accepted } = compileBehavioralPolicy({ profileId: id as BehavioralProfileId, explicitlySelected: false });
    const modules = accepted.moduleIds.length > 0
      ? accepted.moduleIds.map((m) => `${m}@${BEHAVIORAL_MODULES[m].version}`).join(", ")
      : "(doctrine only)";
    console.log(`  ${id.padEnd(24)} v${p.version}  ${modules}`);
  }

  console.log("\nFixtures:");
  for (const f of BEHAVIORAL_FIXTURES) {
    console.log(`  ${f.id} — ${f.title}`);
    console.log(`    suggested profile: ${f.suggestedProfile}`);
    for (const c of f.criteria) {
      console.log(`      [${c.id}] ${c.description} (check: ${c.measurable})`);
    }
  }

  console.log(`\nTotal: ${BEHAVIORAL_FIXTURES.length} fixtures, ` +
    `${BEHAVIORAL_FIXTURES.reduce((n, f) => n + f.criteria.length, 0)} criteria.`);
  console.log("Live scoring of model outputs against these criteria is opt-in and billable; not part of this command.");
}

main();
