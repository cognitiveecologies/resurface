import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { PassageText } from '../components/PassageText.tsx';
import { api } from '../lib/api.ts';
import { useHealth } from '../lib/hooks.ts';
import type { DigestEntry } from '../../shared/types.ts';

/**
 * The only screen that matters. One theme — three to five things resurfaced
 * because they rhyme with what the reader's been thinking about this week — then
 * one button into the drill. Nothing else competes for attention here: no
 * counts, no badges, no backlog, because the app can't make you feel behind
 * if it never shows you how far behind you are.
 */
export function TodayView() {
  const { data: digest, isLoading } = useQuery({
    queryKey: ['digest', 'today'],
    queryFn: api.todayDigest,
  });
  const { data: health } = useHealth();

  if (isLoading) return <div className="column"><p className="faint">Loading…</p></div>;

  return (
    <div className="column">
      <p className="eyebrow">Today</p>

      {digest ? (
        <>
          <h1>{digest.digest.themeTitle}</h1>
          {digest.digest.themeNote && <p className="dim">{digest.digest.themeNote}</p>}

          {digest.entries.map((entry) => (
            <Entry key={entry.passage.id} entry={entry} />
          ))}
        </>
      ) : (
        <>
          <h1>Nothing to resurface yet.</h1>
          <p className="dim">
            {health?.mindGarden || health?.obsidianVault
              ? "Nothing recent enough to build a theme from, or nothing old enough to call resurfaced. That's a real day, not a broken one — check back tomorrow."
              : 'Point Resurface at Mind Garden (or an Obsidian vault), then promote a few things worth staying fluent in.'}
          </p>
        </>
      )}

      {digest && (
        <Link to="/talk" className="button" style={{ display: 'inline-block', marginTop: 10 }}>
          Begin
        </Link>
      )}

      <StatusCard health={health} />
    </div>
  );
}

function Entry({ entry }: { entry: DigestEntry }) {
  return (
    <div className="card">
      <p className="hit__path">{entry.passage.headingPath ?? entry.source.title}</p>
      <PassageText text={entry.passage.text} />
      <p className="card__source">
        {entry.source.title}
      </p>
    </div>
  );
}

function StatusCard({
  health,
}: {
  health:
    | { mindGarden: boolean; obsidianVault: boolean; anthropic: boolean; deepgram: boolean; readwise: boolean }
    | undefined;
}) {
  return (
    <div className="card" style={{ marginTop: 32 }}>
      <h2>What's connected</h2>
      {health && (
        <div className="status">
          <Capability on={health.mindGarden} label="Mind Garden" />
          <Capability on={health.obsidianVault} label="Obsidian vault" />
          <Capability on={health.anthropic} label="Claude" />
          <Capability on={health.deepgram} label="Deepgram" />
          <Capability on={health.readwise} label="Readwise" />
        </div>
      )}
      <p className="card__source">
        Every one of these is optional. Missing ones cost you a feature, not the app.
      </p>
    </div>
  );
}

function Capability({ on, label }: { on: boolean; label: string }) {
  return (
    <span className={`status__item status__item--${on ? 'on' : 'off'}`}>
      {label}
    </span>
  );
}
