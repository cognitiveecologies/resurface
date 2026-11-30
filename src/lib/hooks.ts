import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from './api.ts';

/**
 * Which optional capabilities are wired up. Keys don't change while the app is
 * open.
 */
export function useHealth() {
  return useQuery({ queryKey: ['health'], queryFn: api.health, staleTime: 30_000 });
}

export function useStats() {
  return useQuery({ queryKey: ['stats'], queryFn: api.stats });
}

/** Debounced by the caller — an empty query is disabled rather than sent. */
export function useSearch(query: string) {
  return useQuery({
    queryKey: ['search', query],
    queryFn: () => api.search(query),
    enabled: query.trim().length > 1,
    staleTime: 60_000,
  });
}

/**
 * Polls only while an ingest is actually running. A first ingest of a real
 * vault takes minutes, so this is the progress readout rather than a spinner
 * on a blocked request.
 */
export function useIngestStatus() {
  return useQuery({
    queryKey: ['ingest'],
    queryFn: api.ingestStatus,
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 700 : false),
  });
}

export function useStartIngest() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.startIngest,
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ['ingest'] });
    },
  });
}

export function useReadwiseStatus() {
  return useQuery({
    queryKey: ['readwise'],
    queryFn: api.readwiseStatus,
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 700 : false),
  });
}

export function useStartReadwiseIngest() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.startReadwiseIngest,
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ['readwise'] });
    },
  });
}

/** Everything a finished ingest invalidates, in one place. */
export function useInvalidateCorpus() {
  const client = useQueryClient();
  return () => {
    client.invalidateQueries({ queryKey: ['stats'] });
    client.invalidateQueries({ queryKey: ['search'] });
    client.invalidateQueries({ queryKey: ['sources'] });
  };
}
