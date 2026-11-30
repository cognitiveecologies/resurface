# Resurface

Active recall for things you have already read.

You read a lot. Almost none of it stays. Resurface brings old material back — on a spaced-repetition
schedule, and thematically, in reaction to whatever you're thinking about right now — and then makes
you say it out loud, because the goal isn't a library, it's **fluency**: retrieving an idea without
groping for it.

Three things happen here:

- **A daily digest.** One theme, three to five passages you wrote or read a while ago that turn out
  to rhyme with what you've been thinking about this week. Thirty seconds of reading, no obligation.
- **A ten-minute drill.** Old material comes back as a bare cue. You answer out loud. It doesn't
  tell you the answer — it asks you a better question, then asks where the idea touches what you're
  working on now.
- **Coaching on how you said it.** Filler rate, pace, hedging, whether the answer had a shape.
  Never during an answer; only at the end, and weekly as a trend.

![Today's digest](docs/screenshots/digest.jpg)

![A drill cue](docs/screenshots/drill.jpg)

## Getting started

Requires **Node 24+**.

```bash
npm install
cp .env.example .env     # then fill in what you have — every value is optional
npm run seed             # ingests examples/sample-vault (public-domain passages) and schedules a few cards
npm run dev
```

The app is at http://localhost:5373 in dev, and http://localhost:5378 once you `npm start`. Both
listen on the local network, so it's reachable from a phone on the same Wi-Fi.

Then point it at your own notes:

```bash
npm run ingest
```

Safe to run as often as you like — an unchanged note is never re-imported. With a
`READWISE_TOKEN` set, `npm run ingest:readwise` does the same for your last two weeks of
highlights; each highlight is its own idempotent unit, so a new highlight in a book you've
already imported never touches the others.

## Configuration

Everything in `.env` is optional, and a missing value costs you one feature rather than the app:

| | |
|---|---|
| `OBSIDIAN_VAULT_PATH` | Absolute path to your vault. Without it, nothing ingests from Obsidian. |
| `MIND_GARDEN_DB` | Optional: a [Mind Garden](https://github.com/cognitiveecologies/mindgarden) database to draw the digest from (its idea quotes, with your own writing as the anchor). |
| `DEEPGRAM_API_KEY` | Transcription that keeps your "um"s. Without it, answers are typed. |
| `READWISE_TOKEN` | Your web highlights. |

Keys are read on the server and are never sent to the browser.

### AI features

Socratic hints, the written daily theme, the spoken thinking sessions and AI note-cleaning use
the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview), which runs on a
signed-in [Claude Code](https://claude.com/claude-code) subscription on the same machine (`claude
/login`, then `npm run check:ai`). An `ANTHROPIC_API_KEY` is deliberately *not* used. Without
it the drill still runs as cue → reveal → self-grade, and the digest still assembles by
semantic similarity; set `RESURFACE_AI=off` to turn AI off entirely.

Embeddings are local (`bge-small-en-v1.5` via Transformers.js); the model (~130 MB) downloads into
`data/models/` on first use.

## Why the interface is so bare

There is deliberately no backlog count, no due count, no streak, and no progress bar anywhere in
this app. Every spaced-repetition system that dies, dies the same way: the queue becomes debt, the
debt becomes guilt, and you stop opening it. So a session here is bounded by *time* — about ten
minutes — and the scheduler's job is to pick the best use of that window, not to hand you a
backlog. Whatever doesn't fit isn't a failure, and isn't counted anywhere.

For the same reason, importing a note doesn't put it in the drill. Material becomes drillable only
when you explicitly say it's worth staying fluent in.

## A note on the transcription

Filler-word counting is harder than it looks: Whisper and the browser's built-in speech API both
quietly delete "um" and "uh" as noise, which would make every fluency number here a fabrication.
Deepgram is used because it returns disfluencies with word-level timestamps. The metrics themselves
are computed in code, not by a language model, so they're reproducible and comparable month to month.

## Tests

```bash
npm run typecheck
npm test
```

## License

MIT. See [LICENSE](LICENSE).
