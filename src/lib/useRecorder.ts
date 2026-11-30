import { useCallback, useRef, useState } from 'react';

/**
 * A push-to-talk recorder built on `MediaRecorder`.
 *
 * Deliberately minimal: one mic permission per recording rather than held
 * open across a whole session, because a stream left open in the background
 * is the kind of thing that quietly drains a laptop battery and surprises
 * people.
 *
 * iOS Safari's standalone PWA context has had recurring `getUserMedia` bugs
 * across versions — this is flagged here rather than assumed to work; the
 * caller should offer a typed fallback when `start()` rejects.
 */

export type RecorderState = 'idle' | 'recording' | 'processing';

export function useRecorder() {
  const [state, setState] = useState<RecorderState>('idle');
  const [error, setError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);

  const start = useCallback(async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];

      const recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };

      recorderRef.current = recorder;
      startedAtRef.current = Date.now();
      recorder.start();
      setState('recording');
    } catch (err) {
      setError(
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'Microphone access was denied.'
          : 'Could not start recording. Try typing the answer instead.',
      );
      setState('idle');
    }
  }, []);

  /** Resolves with the recorded audio and how long the recording actually ran. */
  const stop = useCallback((): Promise<{ blob: Blob; durationMs: number }> => {
    return new Promise((resolve, reject) => {
      const recorder = recorderRef.current;
      if (!recorder) { reject(new Error('Not recording.')); return; }

      setState('processing');
      recorder.onstop = () => {
        const durationMs = Date.now() - startedAtRef.current;
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        resolve({ blob: new Blob(chunksRef.current, { type: 'audio/webm' }), durationMs });
      };
      recorder.stop();
    });
  }, []);

  const cancel = useCallback(() => {
    recorderRef.current?.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setState('idle');
  }, []);

  return { state, error, start, stop, cancel, setProcessingDone: () => setState('idle') };
}
