import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

/**
 * The one place Resurface talks to a model.
 *
 * The Agent SDK spawns the Claude Code CLI, and the CLI uses the signed-in
 * Claude Code subscription (the
 * Keychain's `Claude Code-credentials`) — not the pay-per-token API. The one
 * thing that would break that is an API key reaching the subprocess: the CLI
 * prefers a key over the Keychain whenever it can see one, and dotenv puts
 * `ANTHROPIC_API_KEY` into `process.env`, which a subprocess inherits. So the
 * whole provider-variable family is withheld from it, and — belt and braces —
 * a run whose init message reports an API-key credential is aborted rather
 * than allowed to bill.
 *
 * Consequences worth knowing: the server must run as the logged-in macOS user
 * (a container or another user has no Keychain to fall through to), and there
 * is deliberately **no API fallback**. If the subscription can't serve a
 * request, the feature uses its deterministic fallback; nothing spends money
 * silently.
 */

/** Any one of these left in the subprocess env silently redirects billing. */
const PROVIDER_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
] as const;

export function subscriptionEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  for (const name of PROVIDER_VARS) delete env[name];
  return env;
}

/** Credential sources that bill per token. Seeing one means the strip failed. */
const BILLED_SOURCES = new Set(['ANTHROPIC_API_KEY', 'apiKeyHelper']);

/* ------------------------------------------------------------------ *
 * Availability
 *
 * There is no cheap way to ask "is the subscription usable?", so the app
 * assumes yes and learns otherwise. A rate-limit rejection or a login failure
 * pauses AI for a while, which keeps a 200-note backfill from hammering a
 * window that has already said no — the notes it skips are redone next run.
 * ------------------------------------------------------------------ */

const RATE_LIMIT_PAUSE_MS = 10 * 60_000;
const AUTH_PAUSE_MS = 60 * 60_000;
/** A spent session/usage window doesn't reopen in minutes, so don't retry every call. */
const LIMIT_PAUSE_MS = 30 * 60_000;

let pausedUntil = 0;

export function hasAi(): boolean {
  return process.env.RESURFACE_AI !== 'off' && Date.now() >= pausedUntil;
}

/** Test hook: clears any pause. */
export function resetAiAvailability(): void {
  pausedUntil = 0;
}

/** The CLI reports a spent window as plain text, e.g. "You've hit your session limit · resets 12:40am". */
const LIMIT_TEXT = /\b(?:session|usage|rate)\s+limit\b|hit your limit/i;

function pause(ms: number): void {
  pausedUntil = Math.max(pausedUntil, Date.now() + ms);
}

/* ------------------------------------------------------------------ *
 * Message classification — shapes shared with the sibling apps
 * ------------------------------------------------------------------ */

function isRateLimitRejection(message: SDKMessage): boolean {
  if (message.type === 'rate_limit_event') return message.rate_limit_info.status === 'rejected';
  if (message.type === 'assistant') return message.error === 'rate_limit';
  return false;
}

/** Account- and auth-shaped errors; deliberately not 'overloaded' or 'server_error'. */
const CREDENTIAL_FAILURES = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error']);

function isCredentialFailure(message: SDKMessage): boolean {
  return message.type === 'assistant' && message.error !== undefined && CREDENTIAL_FAILURES.has(message.error);
}

/** `subtype: 'success'` can still carry `is_error: true` (the "Not logged in" case). */
function isSuccess(result: { subtype: string; is_error: boolean }): boolean {
  return result.subtype === 'success' && !result.is_error;
}

/** Pulls the first JSON value out of text, tolerating a code fence or trailing prose. */
export function extractJson<T>(text: string): T | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.search(/[[{]/);
  if (start === -1) return null;

  const open = candidate[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) {
      try {
        return JSON.parse(candidate.slice(start, i + 1)) as T;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * The call
 * ------------------------------------------------------------------ */

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface RunJsonOptions<S extends z.ZodType> {
  /** For the log line when a call fails. */
  label: string;
  model: string;
  effort: Effort;
  system: string;
  prompt: string;
  schema: S;
}

/**
 * One single-turn, tool-less call that must come back as JSON matching
 * `schema`. Null on every failure — not logged in, rate-limited, unparseable,
 * off — so every caller's deterministic fallback is the only error path it needs.
 *
 * The schema's `.describe()` text rides along inside the JSON Schema given to
 * the model, so the field guidance written for the schema still reaches it.
 */
export async function runJson<S extends z.ZodType>(opts: RunJsonOptions<S>): Promise<z.infer<S> | null> {
  if (!hasAi()) return null;

  const system =
    `${opts.system}\n\n` +
    `Respond with ONLY a single JSON object that matches this JSON Schema — no prose before or after, no code fence.\n` +
    JSON.stringify(z.toJSONSchema(opts.schema));

  try {
    let result: Extract<SDKMessage, { type: 'result' }> | null = null;
    let rejected = false;
    let credentialFailure = false;
    let billed = false;

    const run = query({
      prompt: opts.prompt,
      options: {
        model: opts.model,
        effort: opts.effort,
        // A plain string replaces Claude Code's coding persona entirely, which
        // matters for the Socratic tutor, and `settingSources: []` keeps this
        // repo's own CLAUDE.md and the user's settings out of a one-shot call.
        systemPrompt: system,
        settingSources: [],
        tools: [],
        maxTurns: 1,
        persistSession: false,
        env: subscriptionEnv(),
      },
    });

    for await (const message of run) {
      if (message.type === 'system' && message.subtype === 'init' && BILLED_SOURCES.has(message.apiKeySource)) {
        billed = true;
        await run.interrupt();
        break;
      }
      if (isRateLimitRejection(message)) rejected = true;
      if (isCredentialFailure(message)) credentialFailure = true;
      if (message.type === 'result') result = message;
    }

    if (billed) {
      pause(AUTH_PAUSE_MS);
      console.error(`[ai:${opts.label}] aborted: the call would have billed an API key, not the subscription.`);
      return null;
    }

    if (credentialFailure) {
      pause(AUTH_PAUSE_MS);
      console.error(`[ai:${opts.label}] not logged in to Claude on this Mac — run \`claude /login\` in a terminal.`);
      return null;
    }

    if (rejected) {
      pause(RATE_LIMIT_PAUSE_MS);
      console.error(`[ai:${opts.label}] the subscription is rate-limited; AI paused for 10 minutes.`);
      return null;
    }

    if (result && !isSuccess(result) && LIMIT_TEXT.test(`${(result as { result?: string }).result ?? ''}`)) {
      pause(LIMIT_PAUSE_MS);
      console.error(`[ai:${opts.label}] the subscription's usage limit is spent; AI paused for 30 minutes.`);
      return null;
    }

    if (!result || !isSuccess(result)) {
      console.error(`[ai:${opts.label}] no result (${result?.subtype ?? 'none'}).`);
      return null;
    }

    const text = 'result' in result ? result.result : '';
    const parsed = opts.schema.safeParse(extractJson<unknown>(text));
    if (!parsed.success) {
      console.error(`[ai:${opts.label}] reply did not match the expected shape.`);
      return null;
    }
    return parsed.data;
  } catch (err) {
    const message = (err as Error).message;
    if (LIMIT_TEXT.test(message)) {
      pause(LIMIT_PAUSE_MS);
      console.error(`[ai:${opts.label}] the subscription's usage limit is spent; AI paused for 30 minutes. (${message})`);
    } else {
      console.error(`[ai:${opts.label}]`, message);
    }
    return null;
  }
}
