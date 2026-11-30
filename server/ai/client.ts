/**
 * Model choices and effort levels for every AI call in the app. The calls
 * themselves run through `runtime.ts` — on the Claude subscription, not a
 * pay-per-token API key.
 */

export { hasAi } from './runtime.ts';

export const MODEL = 'claude-opus-5';

/**
 * The note-cleaning pass is bulk classification — it picks blocks to drop and
 * never writes prose — so it doesn't need the drill's model. It runs once per
 * changed note across a whole vault, where the cheaper tier is the right trade.
 */
export const CLEAN_MODEL = 'claude-sonnet-5-5';

/**
 * Effort levels, named for the job rather than the setting.
 *
 * A drill runs while the reader is sitting there waiting, so its calls are scoped
 * tight and cheap. Finding a genuine theme across a whole corpus is the one
 * place in this app where thinking longer actually buys something.
 */
export const EFFORT = {
  interactive: 'low',
  synthesis: 'high',
} as const;
