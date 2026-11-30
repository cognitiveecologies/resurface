// Types shared by the server and the client.
// The client imports these directly — there is no duplicated shape anywhere.

/* ------------------------------------------------------------------ *
 * Material
 * ------------------------------------------------------------------ */

export type SourceOrigin = 'obsidian' | 'readwise' | 'upload';

/**
 * One thing read or written: an Obsidian note or a Readwise highlight.
 * `externalId` is whatever that origin calls it (a vault-relative path, a
 * Readwise id) and is unique per origin.
 */
export interface Source {
  id: string;
  origin: SourceOrigin;
  externalId: string;
  title: string;
  author: string | null;
  url: string | null;
  /** Hash of the raw content. The only thing that decides "has this changed?". */
  contentHash: string;
  /**
   * When the material itself came into being — the note's creation date, the
   * highlight's date. NOT when we ingested it. The digest's age floor reasons
   * about this, so importing a five-year-old vault must not make everything
   * in it look like it was written today.
   */
  createdAt: string;
  ingestedAt: string;
  updatedAt: string;
}

/** A chunk of a source — the unit of embedding, resurfacing and recall. */
export interface Passage {
  id: string;
  sourceId: string;
  /** Position within the source, 0-based. */
  ord: number;
  text: string;
  /** "Note title > Section > Subsection", when the source had structure. */
  headingPath: string | null;
  /** Inherited from the source, for the same reason described above. */
  createdAt: string;
}

export interface PassageWithSource {
  passage: Passage;
  source: Source;
}

export interface SearchHit extends PassageWithSource {
  /** Cosine similarity, 0..1. */
  score: number;
}

/* ------------------------------------------------------------------ *
 * The drill
 * ------------------------------------------------------------------ */

/** FSRS card states, matching ts-fsrs' own numbering. */
export type ItemState = 0 | 1 | 2 | 3;

/** FSRS grades: Again, Hard, Good, Easy. */
export type Grade = 1 | 2 | 3 | 4;

/** 1 = free recall, 2 = after one Socratic hint, 3 = application. */
export type LadderDepth = 1 | 2 | 3;

/**
 * A passage promoted out of triage and into the spaced-repetition schedule.
 * Ingesting something does NOT create one of these — that gap is the whole
 * defence against the queue becoming debt.
 */
export interface Item {
  id: string;
  passageId: string;
  /** The bare prompt shown at beat 1. Never contains the answer. */
  cue: string;
  createdAt: string;
  archivedAt: string | null;

  // FSRS scheduling state, names mirroring ts-fsrs' `Card` so the mapping
  // between the two stays obvious.
  due: string;
  stability: number;
  difficulty: number;
  elapsedDays: number;
  scheduledDays: number;
  learningSteps: number;
  reps: number;
  lapses: number;
  state: ItemState;
  lastReview: string | null;
}

export interface ItemWithPassage extends PassageWithSource {
  item: Item;
}

/** One sitting. Bounds the day, and groups reviews for the closing read. */
export interface Session {
  id: string;
  startedAt: string;
  endedAt: string | null;
  budgetMinutes: number;
  /** The AI's closing paragraph, written from the metrics — never instead of them. */
  summary: string | null;
}

/**
 * One attempt at one item. Append-only: never updated, never deleted, so the
 * record of how recall actually went can't be rewritten by a later change to
 * how grading works.
 */
export interface Review {
  id: string;
  itemId: string;
  sessionId: string;
  reviewedAt: string;
  ladderDepth: LadderDepth;
  /** What the reader said it was worth. This is what FSRS schedules on. */
  selfGrade: Grade;
  /**
   * What the model judged independently, 0..1. Stored alongside `selfGrade`
   * rather than replacing it — the *gap* between the two is the signal, and
   * illusion-of-knowing is the thing nothing else in the app would catch.
   * Null when there's no API key.
   */
  aiCoverage: number | null;
  keyPointsTotal: number | null;
  keyPointsHit: number | null;
  transcript: string | null;
  audioPath: string | null;
  durationMs: number | null;
}

/**
 * Computed in code from the transcript's word timings, never by the model —
 * these numbers have to be reproducible and comparable across months.
 */
export interface SpeechMetrics {
  reviewId: string;
  wordCount: number;
  durationMs: number;
  wpm: number;
  fillerCount: number;
  /** Per 100 words, so it's comparable across answers of different lengths. */
  fillerRate: number;
  hedgeCount: number;
  hedgeRate: number;
  /** Pauses > 800ms that land mid-clause — the sound of searching. */
  midclausePauses: number;
  longestPauseMs: number;
  /** 0–3, the one metric the model does supply: claim → support → consequence. */
  shapeScore: number | null;
}

/* ------------------------------------------------------------------ *
 * The digest
 * ------------------------------------------------------------------ */

export interface Digest {
  id: string;
  /** ISO date, one per day. */
  date: string;
  themeTitle: string;
  themeNote: string | null;
  createdAt: string;
}

export interface DigestEntry extends PassageWithSource {
  /** Why this passage belongs to the theme, in one line. */
  reason: string | null;
}

export interface DigestDetail {
  digest: Digest;
  entries: DigestEntry[];
}

/* ------------------------------------------------------------------ *
 * Triage
 * ------------------------------------------------------------------ */

export type TriageDecision = 'promote' | 'skip';

export interface TriageCandidate extends PassageWithSource {
  surfacedAt: string;
}

/* ------------------------------------------------------------------ *
 * Request payloads
 * ------------------------------------------------------------------ */

export interface SearchQuery {
  q: string;
  limit?: number;
}

export interface StartSessionInput {
  budgetMinutes?: number;
}

/**
 * What the client is given for an item *before* the reveal.
 *
 * Deliberately carries no passage text. Sending the passage down with the cue
 * and hiding it in the UI would put the answer one devtools panel away and
 * defeat the only thing the drill is for — so the text stays on the server
 * until `/api/drill/reveal`.
 */
export interface DrillCard {
  itemId: string;
  cue: string;
  sourceTitle: string;
  /** How old the material is, in days — shown as context, never as a hint. */
  ageDays: number;
}

export interface DrillSession {
  session: Session;
  cards: DrillCard[];
}

export interface SubmitAnswerInput {
  itemId: string;
  sessionId: string;
  ladderDepth: LadderDepth;
  /** The typed answer, or the transcript of the spoken one. */
  answer: string;
  durationMs?: number;
}

/** What the server sends back mid-ladder, before the source is revealed. */
export interface AnswerResponse {
  /** Present at depth 1 when the answer was thin: a question, never a statement. */
  hint: string | null;
  /** The specific thing that was right, or null. Never generic encouragement. */
  wasRight: string | null;
  /** The next rung, or null when the ladder is done and the passage can be shown. */
  nextDepth: LadderDepth | null;
  /** Null when there's no API key — unknown, deliberately not guessed. */
  aiCoverage: number | null;
  keyPointsTotal: number | null;
  keyPointsHit: number | null;
}

/** The passage, finally. */
export interface RevealResponse {
  passage: Passage;
  source: Source;
  keyPoints: string[];
}

export interface GradeInput {
  itemId: string;
  sessionId: string;
  selfGrade: Grade;
}

/**
 * What comes back after grading — including the gap between what the reader
 * thought and what they actually covered, which is the point.
 */
export interface GradeResponse {
  nextDue: string;
  /** Set when the self-grade and the measured coverage disagree materially. */
  calibration: {
    selfGrade: Grade;
    keyPointsHit: number;
    keyPointsTotal: number;
    /** True when the reader rated themselves well above what they actually covered. */
    overconfident: boolean;
  } | null;
}

export interface TriageInput {
  passageId: string;
  decision: TriageDecision;
}

/* ------------------------------------------------------------------ *
 * Health
 * ------------------------------------------------------------------ */

export interface Health {
  ok: true;
  /** Which optional capabilities are actually wired up right now. */
  anthropic: boolean;
  deepgram: boolean;
  readwise: boolean;
  obsidianVault: boolean;
  /** Mind Garden's database was found — the source the digest and triage draw from. */
  mindGarden: boolean;
}

/* ------------------------------------------------------------------ *
 * Speech
 * ------------------------------------------------------------------ */

/** What a spoken answer becomes: text to mark, and numbers to keep. */
export interface TranscribeResponse {
  transcript: string;
  metrics: SpeechMetrics;
}

/** One week's aggregate, for the trend line — never a single-session score. */
export interface WeeklyTrend {
  weekStart: string;
  reviewCount: number;
  wpm: number;
  fillerRate: number;
  hedgeRate: number;
  midclausePauses: number;
  /** Mean of the AI's shape score across the week, or null if none were scored. */
  shapeScore: number | null;
}

/* ------------------------------------------------------------------ *
 * Talk it through — the spoken session that follows today's digest
 * ------------------------------------------------------------------ */

/** 1 = a position, 2 = a position from another angle, 3 = the question between them. */
export type ThreadBeat = 1 | 2 | 3;

export interface ThreadQuestion {
  beat: ThreadBeat;
  question: string;
  /** Today's quotes this question leans on, shown beside it. */
  quotes: DigestEntry[];
}

export interface ThreadStart {
  sessionId: string;
  themeTitle: string;
  first: ThreadQuestion;
}

export interface ThreadTurn {
  beat: ThreadBeat;
  question: string;
  answer: string;
  /** From /api/speech/transcribe, handed back unmodified; absent when typed. */
  metrics?: {
    wordCount: number;
    durationMs: number;
    wpm: number;
    fillerCount: number;
    hedgeCount: number;
    midclausePauses: number;
    longestPauseMs: number;
  };
}

export interface ThreadClose {
  /** One 0-3 shape score per answer. Null when the model was unavailable. */
  shape: number[] | null;
  response: string | null;
  carry: string | null;
  /** Computed in code from the spoken answers; null when nothing was spoken. */
  speech: { wpm: number; fillerRate: number; hedgeRate: number; midclausePauses: number } | null;
}
