import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { PassageText } from '../components/PassageText.tsx';
import { api } from '../lib/api.ts';
import { useHealth } from '../lib/hooks.ts';
import { useRecorder } from '../lib/useRecorder.ts';
import type { ThreadClose, ThreadQuestion, ThreadTurn } from '../../shared/types.ts';

/**
 * Talk it through: the spoken session that follows today's digest. Three
 * questions on one thread — a position, a position from another side, then a
 * question that opens space between the two — and a closing response.
 *
 * Deliberately no "2 of 3": a visible count turns a conversation into a
 * checklist, and the only thing on screen is the question being asked.
 */

type Stage = 'starting' | 'answering' | 'thinking' | 'closing' | 'done' | 'failed';

const EYEBROW: Record<1 | 2 | 3, string> = {
  1: 'Where you stand',
  2: 'Another side of it',
  3: 'Where they pull apart',
};

export function TalkView() {
  const [stage, setStage] = useState<Stage>('starting');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [question, setQuestion] = useState<ThreadQuestion | null>(null);
  const [turns, setTurns] = useState<ThreadTurn[]>([]);
  const [answer, setAnswer] = useState('');
  const [metrics, setMetrics] = useState<ThreadTurn['metrics']>(undefined);
  const [close, setClose] = useState<ThreadClose | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data: health } = useHealth();
  const recorder = useRecorder();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api
      .startThread()
      .then((data) => {
        setSessionId(data.sessionId);
        setQuestion(data.first);
        setStage('answering');
      })
      .catch((err: Error) => {
        setError(err.message);
        setStage('failed');
      });
  }, []);

  // Stop reading aloud if they leave or move on.
  useEffect(() => () => window.speechSynthesis?.cancel(), []);
  useEffect(() => { window.speechSynthesis?.cancel(); }, [question]);

  const submit = useMutation({
    mutationFn: async () => {
      const turn: ThreadTurn = { beat: question!.beat, question: question!.question, answer: answer.trim(), metrics };
      const all = [...turns, turn];
      setTurns(all);
      setAnswer('');
      setMetrics(undefined);

      if (all.length < 3) {
        setStage('thinking');
        setQuestion(await api.nextThread(sessionId!, all));
        setStage('answering');
      } else {
        setStage('closing');
        setClose(await api.finishThread(sessionId!, all));
        setStage('done');
      }
    },
    onError: (err: Error) => {
      setError(err.message);
      setStage('failed');
    },
  });

  async function toggleRecording() {
    if (recorder.state === 'idle') {
      await recorder.start();
      return;
    }
    if (recorder.state !== 'recording') return;

    const { blob, durationMs } = await recorder.stop();
    try {
      const result = await api.transcribe(blob, durationMs);
      // Several takes in one answer are fine: they append, and they can edit the text.
      setAnswer((prev) => (prev.trim() ? `${prev.trim()} ${result.transcript}` : result.transcript));
      const m = result.metrics;
      setMetrics((prev) =>
        prev
          ? {
              wordCount: prev.wordCount + m.wordCount,
              durationMs: prev.durationMs + m.durationMs,
              wpm: Math.round(((prev.wordCount + m.wordCount) / ((prev.durationMs + m.durationMs) / 60_000)) * 10) / 10,
              fillerCount: prev.fillerCount + m.fillerCount,
              hedgeCount: prev.hedgeCount + m.hedgeCount,
              midclausePauses: prev.midclausePauses + m.midclausePauses,
              longestPauseMs: Math.max(prev.longestPauseMs, m.longestPauseMs),
            }
          : {
              wordCount: m.wordCount,
              durationMs: m.durationMs,
              wpm: m.wpm,
              fillerCount: m.fillerCount,
              hedgeCount: m.hedgeCount,
              midclausePauses: m.midclausePauses,
              longestPauseMs: m.longestPauseMs,
            },
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      recorder.setProcessingDone();
    }
  }

  function listen() {
    const synth = window.speechSynthesis;
    if (!synth || !question) return;
    synth.cancel();
    synth.speak(new SpeechSynthesisUtterance(question.question));
  }

  if (stage === 'failed') {
    return (
      <div className="column">
        <p className="eyebrow">Talk it through</p>
        <h1>Couldn't start.</h1>
        <p className="dim">{error ?? 'Something went wrong.'}</p>
        <Link to="/" className="button button--quiet" style={{ display: 'inline-block' }}>Back to today</Link>
      </div>
    );
  }

  if (stage === 'starting') {
    return <div className="column"><p className="eyebrow">Talk it through</p><p className="faint">Reading today's thread…</p></div>;
  }

  if (stage === 'closing' || stage === 'thinking') {
    return (
      <div className="column">
        <p className="eyebrow">{stage === 'closing' ? 'Closing' : 'Listening'}</p>
        <p className="faint">{stage === 'closing' ? 'Reading it back…' : 'Working out the next question…'}</p>
      </div>
    );
  }

  if (stage === 'done') {
    return (
      <div className="column">
        <p className="eyebrow">Talk it through</p>
        {close?.response ? (
          <>
            <p style={{ fontSize: 18, lineHeight: 1.6 }}>{close.response}</p>
            {close.carry && (
              <>
                <p className="hit__path">To carry</p>
                <p className="hint">{close.carry}</p>
              </>
            )}
          </>
        ) : (
          <>
            <h1>That's the session.</h1>
            <p className="dim">The written response needs the model, which wasn't reachable. Your answers were not scored.</p>
          </>
        )}

        {close?.shape && (
          <div className="card">
            <p className="hit__path">Shape of each answer</p>
            {turns.map((t, i) => (
              <p key={t.beat} style={{ margin: '4px 0' }}>
                {EYEBROW[t.beat]}: <strong>{SHAPE_WORDS[Math.round(close.shape![i])]}</strong>
              </p>
            ))}
          </div>
        )}

        {close?.speech && (
          <div className="card">
            <p className="hit__path">How it sounded</p>
            <p style={{ margin: 0 }}>
              {close.speech.wpm} words a minute · {close.speech.fillerRate} fillers and {close.speech.hedgeRate} hedges per
              100 words · {close.speech.midclausePauses} pauses mid-sentence
            </p>
          </div>
        )}

        <Link to="/" className="button button--quiet" style={{ display: 'inline-block', marginTop: 10 }}>Back to today</Link>
      </div>
    );
  }

  const q = question!;
  const canSpeak = Boolean(health?.deepgram);

  return (
    <div className="column">
      <p className="eyebrow">{EYEBROW[q.beat]}</p>

      <h1 className="cue" style={{ fontSize: 22, lineHeight: 1.45 }}>{q.question}</h1>

      {q.quotes.map((entry) => (
        <div className="card" key={entry.passage.id}>
          <PassageText text={entry.passage.text} />
          <p className="card__source">{entry.source.title}</p>
        </div>
      ))}

      <p className="dim">
        {canSpeak
          ? 'Say it out loud — a minute or so. Take a position and give your reasons.'
          : 'Type your position and your reasons.'}
      </p>

      <div className="row">
        {canSpeak && (
          <button className="button" onClick={toggleRecording} disabled={recorder.state === 'processing'}>
            {recorder.state === 'recording' ? 'Stop' : recorder.state === 'processing' ? 'Transcribing…' : answer ? 'Keep talking' : 'Speak'}
          </button>
        )}
        {'speechSynthesis' in window && (
          <button className="button button--quiet" onClick={listen}>Hear the question</button>
        )}
      </div>

      {(answer || !canSpeak) && (
        <textarea
          className="answer"
          style={{ marginTop: 14 }}
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
          placeholder="Your answer…"
          rows={6}
        />
      )}

      {answer.trim().length > 0 && recorder.state === 'idle' && (
        <div className="row">
          <button className="button" onClick={() => submit.mutate()} disabled={submit.isPending}>
            {q.beat === 3 ? 'That’s my answer' : 'Next'}
          </button>
        </div>
      )}

      {(recorder.error || error) && <p className="faint warn">{recorder.error ?? error}</p>}
    </div>
  );
}

const SHAPE_WORDS = ['No clear shape', 'A position, no reasons', 'Position and reasons', 'A whole thought'];
