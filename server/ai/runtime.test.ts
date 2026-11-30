import { afterEach, describe, expect, it } from 'vitest';

import { extractJson, hasAi, resetAiAvailability, runJson, subscriptionEnv } from './runtime.ts';
import { z } from 'zod';

afterEach(() => {
  process.env.RESURFACE_AI = 'off';
  resetAiAvailability();
});

describe('subscriptionEnv', () => {
  it('withholds every provider variable so the CLI falls through to the subscription', () => {
    const saved = { ...process.env };
    process.env.ANTHROPIC_API_KEY = 'sk-live';
    process.env.ANTHROPIC_AUTH_TOKEN = 't';
    process.env.ANTHROPIC_BASE_URL = 'https://elsewhere';
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    try {
      const env = subscriptionEnv();
      for (const name of [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BASE_URL',
        'CLAUDE_CODE_USE_BEDROCK',
        'CLAUDE_CODE_USE_VERTEX',
      ]) {
        expect(env[name]).toBeUndefined();
      }
      // Everything else (PATH, HOME, the Keychain's reachability) is untouched.
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      process.env = saved;
    }
  });
});

describe('extractJson', () => {
  it('reads bare JSON, fenced JSON, and JSON followed by prose', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Here you go: {"a":1} hope that helps')).toEqual({ a: 1 });
  });

  it('is not fooled by braces inside strings', () => {
    expect(extractJson('{"a":"} not the end {","b":2}')).toEqual({ a: '} not the end {', b: 2 });
  });

  it('returns null when there is no JSON or it is cut off', () => {
    expect(extractJson('no json here')).toBeNull();
    expect(extractJson('{"a":')).toBeNull();
  });
});

describe('availability', () => {
  it('RESURFACE_AI=off disables AI and runJson returns null without spawning anything', async () => {
    process.env.RESURFACE_AI = 'off';
    expect(hasAi()).toBe(false);
    expect(
      await runJson({
        label: 'test', model: 'x', effort: 'low', system: 's', prompt: 'p', schema: z.object({ a: z.number() }),
      }),
    ).toBeNull();
  });
});
