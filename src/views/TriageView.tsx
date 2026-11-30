import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { PassageText } from '../components/PassageText.tsx';
import { api } from '../lib/api.ts';
import type { TriageCandidate } from '../../shared/types.ts';

/**
 * The gate between "ingested" and "drilled".
 *
 * Everything ingested is searchable; only what passes through here enters the
 * schedule. That gap is the main defence against the queue becoming debt, so
 * this screen deliberately asks a narrow question — *keep this fluent?* — about
 * a handful of things at a time, and never shows how many are waiting.
 */
export function TriageView() {
  const client = useQueryClient();
  const { data: candidates, isLoading } = useQuery({
    queryKey: ['triage'],
    queryFn: api.triage,
  });

  const decide = useMutation({
    mutationFn: ({ passageId, decision }: { passageId: string; decision: 'promote' | 'skip' }) =>
      api.decideTriage(passageId, decision),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ['triage'] });
      client.invalidateQueries({ queryKey: ['stats'] });
    },
  });

  if (isLoading) return <div className="column"><p className="faint">Loading…</p></div>;

  if (!candidates || candidates.length === 0) {
    return (
      <div className="column">
        <p className="eyebrow">Triage</p>
        <h1>Nothing waiting.</h1>
        <p className="dim">
          Everything ingested so far has been decided on. Read the vault again to pull in
          anything new.
        </p>
      </div>
    );
  }

  return (
    <div className="column">
      <p className="eyebrow">Triage</p>
      <h1>Worth staying fluent in?</h1>
      <p className="dim">
        All of this is already searchable. Keeping something means it comes back on a
        schedule and you'll be asked to recall it out loud — so keep what you want at your
        fingertips, not everything you found interesting.
      </p>

      {candidates.map((candidate) => (
        <Candidate
          key={candidate.passage.id}
          candidate={candidate}
          pending={decide.isPending}
          onDecide={(decision) => decide.mutate({ passageId: candidate.passage.id, decision })}
        />
      ))}
    </div>
  );
}

function Candidate({
  candidate,
  pending,
  onDecide,
}: {
  candidate: TriageCandidate;
  pending: boolean;
  onDecide: (decision: 'promote' | 'skip') => void;
}) {
  return (
    <div className="card">
      <p className="hit__path">{candidate.passage.headingPath ?? candidate.source.title}</p>
      <PassageText text={candidate.passage.text} />
      <div className="row">
        <button className="button" onClick={() => onDecide('promote')} disabled={pending}>
          Keep this fluent
        </button>
        <button className="button button--quiet" onClick={() => onDecide('skip')} disabled={pending}>
          Not this
        </button>
      </div>
      <p className="card__source">{candidate.source.title}</p>
    </div>
  );
}
