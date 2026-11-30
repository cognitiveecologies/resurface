import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';

import { PassageText } from '../components/PassageText.tsx';
import { api } from '../lib/api.ts';
import { useHealth } from '../lib/hooks.ts';
import { useRecorder } from '../lib/useRecorder.ts';
import type {
  AnswerResponse,
  DrillCard,
  DrillSession,
  Grade,
  GradeResponse,
  LadderDepth,
  RevealResponse,
  SpeechMetrics,
} from '../../shared/types.ts';

/**
 * One cue, one answer box, one reveal. Nothing else on screen — and no counter
 * of how many remain, because a session you can see the end of is a session you
 * start rushing.
 */

type Stage = 'idle' | 'answering' | 'revealed' | 'graded' | 'done';

export function DrillView() {
  const [session, setSession] = useState<DrillSession | null>(null);
  const [index, setIndex] = useState(0);
  const [stage, setStage] = useState<Stage>('idle');
  const [depth, setDepth] = useState<LadderDepth>(1);
  const [answer, setAnswer] = useState('');
  const [mark, setMark] = useState<AnswerResponse | null>(null);
  const [reveal, setReveal] = useState<RevealResponse | null>(null);
  const [grade, setGrade] = useState<GradeResponse | null>(null);
  const [closingRead, setClosingRead] = useState<string | null>(null);
  const startedAt = useRef<number>(Date.now());

  // Voice is only measured at the free-recall beat — that's the genuine,
  // unprompted retrieval; the hint and application beats are guided, and
  // grading their fluency would be measuring something other than recall.
  const [spokenMetrics, setSpokenMetrics] = useState<SpeechMetrics | null>(null);
  const [spokenAudioPath, setSpokenAudioPath] = useState<string | null>(null);
  const [spokenTranscript, setSpokenTranscript] = useState<string | null>(null);

  const { data: health } = useHealth();
  const recorder = useRecorder();

  const card: DrillCard | undefined = session?.cards[index];

  // ?minutes= — a link from another app (a study planner, say) setting a stretch.
  const minutesParam = Number(new URLSearchParams(window.location.search).get('minutes'));
  const budgetMinutes = Number.isInteger(minutesParam) && minutesParam >= 1 && minutesParam <= 60
    ? minutesParam : undefined;

  const start = useMutation({
    mutationFn: () => api.startDrill(budgetMinutes),
    onSuccess: (data) => {
      setSession(data);
      setIndex(0);
      setStage(data.cards.length > 0 ? 'answering' : 'done');
      setDepth(1);
      startedAt.current = Date.now();
    },
  });

  const submit = useMutation({
    mutationFn: (text: string) =>
      api.answer({
        itemId: card!.itemId,
        sessionId: session!.session.id,
        ladderDepth: depth,
        answer: text,
        durationMs: Date.now() - startedAt.current,
      }),
    onSuccess: async (data) => {
      setMark(data);
      setAnswer('');
      if (data.nextDepth === null) {
        setReveal(await api.reveal(card!.itemId));
        setStage('revealed');
      } else {
        setDepth(data.nextDepth);
      }
    },
  });

  const showAnswer = useMutation({
    mutationFn: () => api.reveal(card!.itemId),
    onSuccess: (data) => {
      setReveal(data);
      setStage('revealed');
    },
  });

  const commitGrade = useMutation({
    mutationFn: (selfGrade: Grade) =>
      api.grade({
        itemId: card!.itemId,
        sessionId: session!.session.id,
        selfGrade,
        ladderDepth: depth,
        aiCoverage: mark?.aiCoverage ?? null,
        keyPointsTotal: mark?.keyPointsTotal ?? null,
        keyPointsHit: mark?.keyPointsHit ?? null,
        durationMs: Date.now() - startedAt.current,
        transcript: spokenTranscript ?? undefined,
        audioPath: spokenAudioPath ?? undefined,
        speechMetrics: spokenMetrics
          ? {
              wordCount: spokenMetrics.wordCount,
              durationMs: spokenMetrics.durationMs,
              wpm: spokenMetrics.wpm,
              fillerCount: spokenMetrics.fillerCount,
              fillerRate: spokenMetrics.fillerRate,
              hedgeCount: spokenMetrics.hedgeCount,
              hedgeRate: spokenMetrics.hedgeRate,
              midclausePauses: spokenMetrics.midclausePauses,
              longestPauseMs: spokenMetrics.longestPauseMs,
            }
          : undefined,
      }),
    onSuccess: (data) => {
      setGrade(data);
      setStage('graded');
    },
  });

  async function recordAnswer() {
    if (recorder.state === 'idle') {
      await recorder.start();
      return;
    }
    if (recorder.state !== 'recording') return;

    const { blob, durationMs } = await recorder.stop();
    try {
      const result = await api.transcribe(blob, durationMs);
      setAnswer(result.transcript);
      setSpokenMetrics(result.metrics);
      setSpokenAudioPath(result.audioPath);
      setSpokenTranscript(result.transcript);
    } finally {
      recorder.setProcessingDone();
    }
  }

  function next() {
    const isLast = !session || index + 1 >= session.cards.length;
    setMark(null);
    setReveal(null);
    setGrade(null);
    setDepth(1);
    setAnswer('');
    setSpokenMetrics(null);
    setSpokenAudioPath(null);
    setSpokenTranscript(null);
    startedAt.current = Date.now();

    if (isLast) {
      if (session) {
        api.endDrill(session.session.id).then((result) => {
          setClosingRead(result.session.summary);
        });
      }
      setStage('done');
    } else {
      setIndex((i) => i + 1);
      setStage('answering');
    }
  }

  if (stage === 'idle') {
    return (
      <div className="column">
        <p className="eyebrow">Drill</p>
        <h1>{budgetMinutes ? `About ${budgetMinutes} minute${budgetMinutes === 1 ? '' : 's'}.` : 'About ten minutes.'}</h1>
        <p className="dim">
          You'll get a bare cue and be asked what you remember. It won't tell you the
          answer — it'll ask you a better question. Say "just tell me" whenever you want
          out of that.
        </p>
        <button className="button" onClick={() => start.mutate()} disabled={start.isPending}>
          {start.isPending ? 'Choosing…' : 'Begin'}
        </button>
        {start.error && <p className="faint warn">{(start.error as Error).message}</p>}
      </div>
    );
  }

  if (stage === 'done' || !card) {
    return (
      <div className="column">
        <p className="eyebrow">Drill</p>
        <h1>{session?.cards.length ? 'Done for today.' : 'Nothing due.'}</h1>
        <p className="dim">
          {session?.cards.length
            ? 'That was the session. Anything not covered will come back when it needs to.'
            : "Nothing has decayed enough to be worth asking about yet. Promote something in triage, or come back tomorrow."}
        </p>
        {closingRead && (
          <div className="card">
            <p className="hit__path">On how that sounded</p>
            <p style={{ margin: 0 }}>{closingRead}</p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="column">
      <p className="eyebrow">
        {depth === 1 ? 'Recall' : depth === 2 ? 'Again' : 'Apply'}
        {card.ageDays > 0 && ` · from ${formatAge(card.ageDays)}`}
      </p>

      <h1 className="cue">{card.cue}</h1>

      {stage === 'answering' && (
        <>
          {depth === 2 && mark?.hint && <p className="hint">{mark.hint}</p>}
          {depth === 3 && (
            <p className="hint">Where does this touch what you're working on now?</p>
          )}

          <textarea
            className="answer"
            value={answer}
            onChange={(event) => {
              setAnswer(event.target.value);
              // A hand edit means the transcript no longer matches what's
              // graded — the corrected text is what should be scored, but the
              // fluency numbers came from the actual recording, so only the
              // transcript pointer is cleared, not the metrics.
              setSpokenTranscript(event.target.value);
            }}
            placeholder={depth === 1 ? 'Everything you can remember…' : 'Go on…'}
            rows={7}
            autoFocus
          />

          <div className="row">
            <button
              className="button"
              onClick={() => submit.mutate(answer)}
              disabled={submit.isPending || answer.trim().length === 0}
            >
              {submit.isPending ? 'Reading…' : 'Answer'}
            </button>

            {depth === 1 && health?.deepgram && (
              <button
                className="button button--quiet"
                onClick={recordAnswer}
                disabled={recorder.state === 'processing'}
              >
                {recorder.state === 'recording'
                  ? 'Stop recording'
                  : recorder.state === 'processing'
                    ? 'Transcribing…'
                    : 'Speak it'}
              </button>
            )}

            <button
              className="button button--quiet"
              onClick={() => showAnswer.mutate()}
              disabled={showAnswer.isPending}
            >
              Just tell me
            </button>
          </div>

          {recorder.error && <p className="faint warn">{recorder.error}</p>}
        </>
      )}

      {stage === 'revealed' && reveal && (
        <>
          {mark?.wasRight && <p className="right">You had: {mark.wasRight}</p>}

          <div className="card">
            <p className="hit__path">{reveal.passage.headingPath ?? reveal.source.title}</p>
            <PassageText text={reveal.passage.text} />
            <p className="card__source">{reveal.source.title}</p>
          </div>

          <h2>How did that go?</h2>
          <div className="row row--grades">
            {([1, 2, 3, 4] as Grade[]).map((value) => (
              <button
                key={value}
                className="button button--quiet"
                onClick={() => commitGrade.mutate(value)}
                disabled={commitGrade.isPending}
              >
                {GRADE_LABELS[value]}
              </button>
            ))}
          </div>
        </>
      )}

      {stage === 'graded' && grade && (
        <>
          {grade.calibration?.overconfident ? (
            <div className="card card--flag">
              <h2>Worth noticing</h2>
              <p>
                You rated that <strong>{GRADE_LABELS[grade.calibration.selfGrade]}</strong>, but
                covered {grade.calibration.keyPointsHit} of {grade.calibration.keyPointsTotal}{' '}
                points. That gap — feeling like you know something you can't actually produce —
                is the thing this app exists to catch.
              </p>
            </div>
          ) : (
            <p className="dim">Back in {formatUntil(grade.nextDue)}.</p>
          )}
          <button className="button" onClick={next}>
            Next
          </button>
        </>
      )}
    </div>
  );
}

const GRADE_LABELS: Record<Grade, string> = {
  1: 'Blank',
  2: 'Shaky',
  3: 'Good',
  4: 'Solid',
};

function formatAge(days: number): string {
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 365) return `${Math.floor(days / 30)} months ago`;
  return `${(days / 365).toFixed(1)} years ago`;
}

function formatUntil(iso: string): string {
  const days = Math.round((new Date(iso).getTime() - Date.now()) / 86_400_000);
  if (days <= 0) return 'a few minutes';
  if (days === 1) return 'a day';
  if (days < 30) return `${days} days`;
  if (days < 365) return `${Math.round(days / 30)} months`;
  return `${(days / 365).toFixed(1)} years`;
}
