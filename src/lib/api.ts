import type {
  AnswerResponse,
  DigestDetail,
  DrillSession,
  GradeResponse,
  Grade,
  Health,
  LadderDepth,
  PassageWithSource,
  RevealResponse,
  Review,
  SearchHit,
  Session,
  SpeechMetrics,
  Source,
  ThreadClose,
  ThreadQuestion,
  ThreadStart,
  ThreadTurn,
  TriageCandidate,
  WeeklyTrend,
} from '../../shared/types.ts';

/**
 * The only place in the client that calls `/api/*`. Everything else goes
 * through the hooks in `hooks.ts`, which are built on this.
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, {
    headers: { 'content-type': 'application/json' },
    ...init,
  });

  if (!response.ok) {
    const detail = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error((detail as { error?: string }).error ?? `Request failed (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });

export interface IngestState {
  status: 'idle' | 'running';
  progress?: { file: string; index: number; total: number } | null;
  last?: { notesScanned: number; notesChanged: number; passagesWritten: number; skipped: number } | null;
  error?: string | null;
}

export interface ReadwiseIngestState {
  status: 'idle' | 'running';
  progress?: { book: string; index: number; total: number } | null;
  last?: {
    booksScanned: number;
    highlightsScanned: number;
    highlightsChanged: number;
    passagesWritten: number;
    skipped: number;
  } | null;
  error?: string | null;
}

export const api = {
  health: () => request<Health>('/health'),
  stats: () => request<{ sources: number; passages: number }>('/stats'),

  search: (q: string, limit?: number) =>
    request<SearchHit[]>(`/search?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`),
  sources: () => request<Source[]>('/sources'),
  passage: (id: string) => request<PassageWithSource>(`/passages/${id}`),

  ingestStatus: () => request<IngestState>('/ingest'),
  startIngest: () => post<{ started: boolean }>('/ingest'),

  readwiseStatus: () => request<ReadwiseIngestState>('/ingest/readwise'),
  startReadwiseIngest: () => post<{ started: boolean }>('/ingest/readwise'),

  triage: () => request<TriageCandidate[]>('/triage'),
  decideTriage: (passageId: string, decision: 'promote' | 'skip') =>
    post<void>('/triage', { passageId, decision }),

  startDrill: (budgetMinutes?: number) =>
    post<DrillSession>('/drill/session', { budgetMinutes }),
  answer: (input: {
    itemId: string;
    sessionId: string;
    ladderDepth: LadderDepth;
    answer: string;
    durationMs?: number;
  }) => post<AnswerResponse>('/drill/answer', input),
  reveal: (itemId: string) => request<RevealResponse>(`/drill/reveal/${itemId}`),
  grade: (input: {
    itemId: string;
    sessionId: string;
    selfGrade: Grade;
    ladderDepth: LadderDepth;
    aiCoverage?: number | null;
    keyPointsTotal?: number | null;
    keyPointsHit?: number | null;
    durationMs?: number;
    transcript?: string;
    audioPath?: string;
    applicationAnswer?: string;
    speechMetrics?: {
      wordCount: number;
      durationMs: number;
      wpm: number;
      fillerCount: number;
      fillerRate: number;
      hedgeCount: number;
      hedgeRate: number;
      midclausePauses: number;
      longestPauseMs: number;
    };
  }) => post<GradeResponse>('/drill/grade', input),
  endDrill: (sessionId: string) =>
    post<{ session: Session; reviews: Review[] }>(`/drill/session/${sessionId}/end`),

  transcribe: async (blob: Blob, durationMs: number) => {
    const body = new FormData();
    body.append('audio', blob, 'answer.webm');
    body.append('durationMs', String(durationMs));

    const response = await fetch('/api/speech/transcribe', { method: 'POST', body });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error((detail as { error?: string }).error ?? `Request failed (${response.status})`);
    }
    return response.json() as Promise<{ transcript: string; metrics: SpeechMetrics; audioPath: string }>;
  },
  startThread: () => post<ThreadStart>('/thread/start'),
  nextThread: (sessionId: string, turns: ThreadTurn[]) =>
    post<ThreadQuestion>('/thread/next', { sessionId, turns }),
  finishThread: (sessionId: string, turns: ThreadTurn[]) =>
    post<ThreadClose>('/thread/finish', { sessionId, turns }),
  trend: (weeks?: number) => request<WeeklyTrend[]>(`/speech/trend${weeks ? `?weeks=${weeks}` : ''}`),

  /** null when there's nothing to resurface today — a real state, not an error. */
  // 204 (nothing to resurface yet) comes back as undefined; React Query
  // rejects undefined data, so normalise it to null.
  todayDigest: async () => (await request<DigestDetail | null>('/digest/today')) ?? null,
  /** Past themes, backfilled on demand — opt-in, never surfaced automatically. */
  pastDigestDay: (daysAgo: number) => request<DigestDetail | undefined>(`/digest/history/day/${daysAgo}`),
  pastDigests: (days?: number) => request<DigestDetail[]>(`/digest/history${days ? `?days=${days}` : ''}`),
};
