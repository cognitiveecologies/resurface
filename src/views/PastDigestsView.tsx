import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';

import { PassageText } from '../components/PassageText.tsx';
import { api } from '../lib/api.ts';
import type { DigestDetail, DigestEntry } from '../../shared/types.ts';

/**
 * The archive the reader opts into, not one that opts them in. Today stays a
 * single bounded theme with nothing waiting behind it; this page exists so a
 * good theme from a day that got away isn't just gone — but it's reached by
 * choice, shows no count of how many days are back there, and nothing here
 * ever pushes itself back into Today. "Keep this fluent" runs the exact same
 * promotion as Triage — this is a different way to find something worth
 * promoting, not a second path into the schedule.
 */
export function PastDigestsView() {
  const { digests, loading } = usePastDigests();
  const [kept, setKept] = useState<Set<string>>(new Set());

  const promote = useMutation({
    mutationFn: (passageId: string) => api.decideTriage(passageId, 'promote'),
    onSuccess: (_data, passageId) => {
      setKept((prev) => new Set(prev).add(passageId));
    },
  });

  return (
    <div className="column">
      <p className="eyebrow">Past</p>
      <h1>Themes from days that got away.</h1>
      <p className="dim">
        Nothing here was missed — each of these is generated the first time you open this page,
        not on the day itself. Read what still catches your eye, and keep whatever's worth staying
        fluent in.
      </p>

      {loading && digests.length === 0 && <p className="faint" style={{ marginTop: 24 }}>Loading…</p>}

      {!loading && digests.length === 0 && (
        <p className="dim" style={{ marginTop: 24 }}>
          Nothing back there yet — not enough old material rhymes with what you've been reading
          lately to build a theme for prior days.
        </p>
      )}

      {digests.map((entry) => (
        <DayCard
          key={entry.digest.id}
          detail={entry}
          kept={kept}
          onKeep={(passageId) => promote.mutate(passageId)}
          pending={promote.isPending}
        />
      ))}
    </div>
  );
}

/**
 * Walks back one day at a time so each theme appears the moment it's built —
 * a first backfill is one model call per day and can take a while. A failed
 * day is skipped rather than blocking the ones behind it.
 */
const PAST_DAYS = 14;

function usePastDigests() {
  const [digests, setDigests] = useState<DigestDetail[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (let i = 1; i <= PAST_DAYS && !cancelled; i++) {
        try {
          const digest = await api.pastDigestDay(i);
          if (digest && !cancelled) setDigests((prev) => [...prev, digest]);
        } catch {
          // skip this day
        }
      }
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; };
  }, []);

  return { digests, loading };
}

function DayCard({
  detail,
  kept,
  onKeep,
  pending,
}: {
  detail: DigestDetail;
  kept: Set<string>;
  onKeep: (passageId: string) => void;
  pending: boolean;
}) {
  return (
    <div style={{ marginTop: 28 }}>
      <p className="faint">{formatDate(detail.digest.date)}</p>
      <h2>{detail.digest.themeTitle}</h2>
      {detail.digest.themeNote && <p className="dim">{detail.digest.themeNote}</p>}

      {detail.entries.map((entry) => (
        <PastEntry
          key={entry.passage.id}
          entry={entry}
          isKept={kept.has(entry.passage.id)}
          pending={pending}
          onKeep={() => onKeep(entry.passage.id)}
        />
      ))}
    </div>
  );
}

function PastEntry({
  entry,
  isKept,
  pending,
  onKeep,
}: {
  entry: DigestEntry;
  isKept: boolean;
  pending: boolean;
  onKeep: () => void;
}) {
  return (
    <div className="card">
      <p className="hit__path">{entry.passage.headingPath ?? entry.source.title}</p>
      <PassageText text={entry.passage.text} />
      <div className="row">
        <button className="button button--quiet" onClick={onKeep} disabled={pending || isKept}>
          {isKept ? 'Kept' : 'Keep this fluent'}
        </button>
      </div>
      <p className="card__source">
        {entry.source.title}
      </p>
    </div>
  );
}

function formatDate(iso: string): string {
  const date = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
}
