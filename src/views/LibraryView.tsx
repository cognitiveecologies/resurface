import { useEffect, useRef, useState } from 'react';

import {
  useHealth,
  useIngestStatus,
  useInvalidateCorpus,
  useReadwiseStatus,
  useSearch,
  useStartIngest,
  useStartReadwiseIngest,
  useStats,
} from '../lib/hooks.ts';
import { PassageText } from '../components/PassageText.tsx';
import type { SearchHit } from '../../shared/types.ts';

/**
 * Everything ingested, searchable by meaning. This is the surface that makes
 * the app useful before any drilling exists — and it is deliberately a search
 * box rather than a browsable list, because a list of everything you've ever
 * read is the exact overwhelming artefact this app is trying not to be.
 */
export function LibraryView() {
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');

  const { data: health } = useHealth();
  const { data: stats } = useStats();
  const { data: ingest } = useIngestStatus();
  const startIngest = useStartIngest();
  const { data: readwise } = useReadwiseStatus();
  const startReadwise = useStartReadwiseIngest();
  const invalidateCorpus = useInvalidateCorpus();
  const { data: hits, isFetching } = useSearch(debounced);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  // Refresh the corpus counts on the transition out of "running", rather than
  // on every poll.
  const wasRunning = useRef(false);
  useEffect(() => {
    const running = ingest?.status === 'running';
    if (wasRunning.current && !running) invalidateCorpus();
    wasRunning.current = running;
  }, [ingest?.status, invalidateCorpus]);

  const wasReadwiseRunning = useRef(false);
  useEffect(() => {
    const running = readwise?.status === 'running';
    if (wasReadwiseRunning.current && !running) invalidateCorpus();
    wasReadwiseRunning.current = running;
  }, [readwise?.status, invalidateCorpus]);

  const running = ingest?.status === 'running';
  const readwiseRunning = readwise?.status === 'running';

  return (
    <div className="column">
      <p className="eyebrow">Library</p>
      <h1>Everything you've read, searchable by meaning.</h1>

      <input
        className="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Ask it something — “why does struggling help you learn?”"
        autoFocus
      />

      {debounced.trim().length > 1 && (
        <p className="faint">
          {isFetching ? 'Searching…' : `${hits?.length ?? 0} passage${hits?.length === 1 ? '' : 's'}`}
        </p>
      )}

      {hits?.map((hit) => <Hit key={hit.passage.id} hit={hit} />)}

      {debounced.trim().length > 1 && !isFetching && hits?.length === 0 && (
        <p className="dim">
          Nothing close enough to be worth showing. Near-misses are left out on purpose — a
          padded result list is harder to read than a short one.
        </p>
      )}

      <div className="card" style={{ marginTop: 32 }}>
        <h2>Your corpus</h2>
        {stats && (
          <p className="dim">
            {stats.passages} passage{stats.passages === 1 ? '' : 's'} from {stats.sources} source
            {stats.sources === 1 ? '' : 's'}.
          </p>
        )}

        {running && (
          <p className="faint">
            Reading{ingest?.progress ? ` ${ingest.progress.index + 1}/${ingest.progress.total} — ${ingest.progress.file}` : '…'}
          </p>
        )}

        {!running && ingest?.last && (
          <p className="faint">
            Last run: {ingest.last.notesChanged} new or changed, {ingest.last.skipped} unchanged.
          </p>
        )}

        {!running && ingest?.error && <p className="faint warn">{ingest.error}</p>}

        <button
          className="button"
          onClick={() => startIngest.mutate()}
          disabled={running || !health?.obsidianVault}
        >
          {running ? 'Reading your vault…' : 'Read the vault'}
        </button>

        {!health?.obsidianVault && (
          <p className="card__source">
            Set <code>OBSIDIAN_VAULT_PATH</code> in <code>.env</code> and restart the server.
          </p>
        )}
      </div>

      <div className="card">
        <h2>Readwise</h2>
        <p className="dim">Highlights from the last two weeks — safe to run as often as you like.</p>

        {readwiseRunning && (
          <p className="faint">
            Reading
            {readwise?.progress
              ? ` ${readwise.progress.index + 1}/${readwise.progress.total} — ${readwise.progress.book}`
              : '…'}
          </p>
        )}

        {!readwiseRunning && readwise?.last && (
          <p className="faint">
            Last run: {readwise.last.highlightsChanged} new or changed,{' '}
            {readwise.last.skipped} unchanged.
          </p>
        )}

        {!readwiseRunning && readwise?.error && <p className="faint warn">{readwise.error}</p>}

        <button
          className="button"
          onClick={() => startReadwise.mutate()}
          disabled={readwiseRunning || !health?.readwise}
        >
          {readwiseRunning ? 'Reading Readwise…' : 'Read Readwise'}
        </button>

        {!health?.readwise && (
          <p className="card__source">
            Set <code>READWISE_TOKEN</code> in <code>.env</code> and restart the server.
          </p>
        )}
      </div>
    </div>
  );
}

function Hit({ hit }: { hit: SearchHit }) {
  const age = relativeAge(hit.passage.createdAt);

  return (
    <div className="card">
      <p className="hit__path">{hit.passage.headingPath ?? hit.source.title}</p>
      <PassageText text={hit.passage.text} />
      <p className="card__source">
        {hit.source.title}
        {age && ` · ${age}`}
      </p>
    </div>
  );
}

/** Deliberately coarse — the exact day is never the point when resurfacing. */
function relativeAge(iso: string): string | null {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return null;

  const days = Math.floor((Date.now() - then) / 86_400_000);
  if (days < 1) return 'today';
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 365) return `${Math.floor(days / 30)} months ago`;
  const years = (days / 365).toFixed(days < 730 ? 0 : 1);
  return `${years} year${days < 730 ? '' : 's'} ago`;
}
