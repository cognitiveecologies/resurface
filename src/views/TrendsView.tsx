import { useQuery } from '@tanstack/react-query';

import { api } from '../lib/api.ts';
import type { WeeklyTrend } from '../../shared/types.ts';

/**
 * Weekly trend lines only — deliberately hard to open on impulse, and
 * deliberately never a single-session score. One 90-second answer is too
 * small a sample to react to; direction over weeks is the honest unit.
 */
export function TrendsView() {
  const { data: weeks, isLoading } = useQuery({ queryKey: ['trend'], queryFn: () => api.trend() });

  if (isLoading) return <div className="column"><p className="faint">Loading…</p></div>;

  if (!weeks || weeks.length === 0) {
    return (
      <div className="column">
        <p className="eyebrow">Trends</p>
        <h1>Nothing yet.</h1>
        <p className="dim">
          Speak a few answers in the drill and a trend will start to form. One session isn't
          a big enough sample to mean anything — this page only shows direction over weeks.
        </p>
      </div>
    );
  }

  return (
    <div className="column">
      <p className="eyebrow">Trends</p>
      <h1>How you've been sounding.</h1>

      {weeks.map((week) => (
        <WeekRow key={week.weekStart} week={week} />
      ))}
    </div>
  );
}

function WeekRow({ week }: { week: WeeklyTrend }) {
  const label = new Date(week.weekStart).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });

  return (
    <div className="card">
      <p className="hit__path">
        Week of {label} · {week.reviewCount} spoken answer{week.reviewCount === 1 ? '' : 's'}
      </p>
      <div className="trend-grid">
        <Metric label="Pace" value={`${week.wpm} wpm`} />
        <Metric label="Fillers" value={`${week.fillerRate} / 100 words`} />
        <Metric label="Hedges" value={`${week.hedgeRate} / 100 words`} />
        <Metric label="Searching pauses" value={String(week.midclausePauses)} />
        {week.shapeScore !== null && <Metric label="Shape" value={`${week.shapeScore} / 3`} />}
      </div>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="trend-metric">
      <p className="faint">{label}</p>
      <p className="trend-value">{value}</p>
    </div>
  );
}
