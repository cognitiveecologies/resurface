import { resolve } from 'node:path';
import { env, pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';

import { DATA_DIR } from '../db.ts';

/**
 * Local sentence embeddings. No API key, no per-call cost, no network after
 * the first run — which matters because every passage in the vault gets
 * embedded, and a hosted embedding call per chunk would be both slow and a
 * running bill for something that only ever serves one person.
 *
 * The first run downloads the model (~130MB) into `data/models/`, once.
 */

const MODEL = 'Xenova/bge-small-en-v1.5';
export const EMBEDDING_DIMS = 384;

/**
 * BGE models are trained asymmetrically: passages are embedded bare, but a
 * *query* has to carry this instruction or retrieval quality drops noticeably.
 * Getting this wrong is silent — you just get worse hits — so it lives here
 * rather than at the call sites.
 */
const QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

// Keep the model inside data/ (gitignored) rather than scattering it through
// node_modules, so a reinstall doesn't mean a re-download.
env.cacheDir = resolve(DATA_DIR, 'models');

let extractorPromise: Promise<FeatureExtractionPipeline> | null = null;

function getExtractor(): Promise<FeatureExtractionPipeline> {
  if (!extractorPromise) {
    extractorPromise = pipeline('feature-extraction', MODEL) as Promise<FeatureExtractionPipeline>;
  }
  return extractorPromise;
}

/** True once the model is resident — used to warn before a long first ingest. */
export function isModelLoaded(): boolean {
  return extractorPromise !== null;
}

async function encode(texts: string[]): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const extractor = await getExtractor();
  // BGE pools on the CLS token, not the mean. `normalize` makes cosine
  // similarity a plain dot product later on.
  const output = await extractor(texts, { pooling: 'cls', normalize: true });
  const rows = output.tolist() as number[][];
  return rows.map((row) => Float32Array.from(row));
}

/**
 * Embeds passages for storage. Batched because the whole vault goes through
 * here at once on a first ingest and one giant tensor is a memory spike for
 * no throughput gain.
 */
export async function embedPassages(texts: string[], batchSize = 32): Promise<Float32Array[]> {
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    out.push(...(await encode(texts.slice(i, i + batchSize))));
  }
  return out;
}

/** Embeds a search query — note the asymmetric prefix described above. */
export async function embedQuery(text: string): Promise<Float32Array> {
  const [vector] = await encode([QUERY_PREFIX + text]);
  return vector;
}

/**
 * Cosine similarity. Both vectors are already unit-normalized by the encoder,
 * so this is a dot product; it does not re-normalize, and passing an
 * un-normalized vector will quietly give you a wrong number.
 */
export function cosine(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** The mean of several unit vectors, re-normalized — the digest's theme seed. */
export function centroid(vectors: Float32Array[]): Float32Array | null {
  if (vectors.length === 0) return null;
  const dims = vectors[0].length;
  const sum = new Float32Array(dims);
  for (const vector of vectors) {
    for (let i = 0; i < dims; i++) sum[i] += vector[i];
  }
  let magnitude = 0;
  for (let i = 0; i < dims; i++) magnitude += sum[i] * sum[i];
  magnitude = Math.sqrt(magnitude);
  if (magnitude === 0) return null;
  for (let i = 0; i < dims; i++) sum[i] /= magnitude;
  return sum;
}
