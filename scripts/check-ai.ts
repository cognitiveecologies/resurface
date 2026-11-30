import 'dotenv/config';

import { z } from 'zod';

import { hasAi, runJson } from '../server/ai/runtime.ts';

/**
 * `npm run check:ai`
 *
 * Makes one tiny real call through the same runtime every Resurface AI
 * feature uses, to prove it is running on the Claude subscription rather than
 * a pay-per-token key. A stray `ANTHROPIC_API_KEY` in `.env` is expected and
 * harmless — the runtime withholds it from the subprocess, and aborts if a
 * call would somehow bill it.
 */

console.log(`\n  API key present in .env: ${Boolean(process.env.ANTHROPIC_API_KEY)} (withheld from the call either way)`);

const started = Date.now();
const out = await runJson({
  label: 'check',
  model: 'claude-sonnet-5-5',
  effort: 'low',
  system: 'You classify one word.',
  prompt: 'Word: "octopus". Is it an animal?',
  schema: z.object({ animal: z.boolean() }),
});

const seconds = ((Date.now() - started) / 1000).toFixed(1);
if (out?.animal === true) {
  console.log(`  OK — subscription call returned in ${seconds}s.\n`);
} else {
  console.log(`  FAILED after ${seconds}s (AI ${hasAi() ? 'still enabled' : 'now paused'}). See the [ai:check] line above.\n`);
  process.exit(1);
}
