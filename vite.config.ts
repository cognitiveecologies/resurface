import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API_PORT = Number(process.env.API_PORT ?? 5378);

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.PORT ?? 5373),
    // Listen on all interfaces so the digest is readable from a phone on the
    // same Wi-Fi while the Mac is awake.
    host: true,
    proxy: {
      '/api': `http://localhost:${API_PORT}`,
    },
  },
  test: {
    // A test must never spawn a real Claude call (it would spend subscription
    // quota). Tests that exercise the model path inject a classifier or mock it.
    env: { RESURFACE_AI: 'off' },
    // Some tests embed text with the local model, which a fresh checkout
    // downloads (~130 MB) on first use. Give that first download room.
    testTimeout: 120_000,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
