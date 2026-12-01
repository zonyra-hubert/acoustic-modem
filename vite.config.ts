import basicSsl from '@vitejs/plugin-basic-ssl';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/** Emits sw.js with the list of built files, so the app works with no network after the first visit. */
function offline(): Plugin {
  const template = resolve(import.meta.dirname, 'src/sw.js');
  const publicFiles = ['manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'];
  return {
    name: 'offline',
    apply: 'build',
    generateBundle(_, bundle) {
      const files = ['./', ...Object.keys(bundle).filter((f) => f !== 'index.html'), ...publicFiles];
      const hash = createHash('sha256').update(files.join()).update(String((bundle['index.html'] as { source?: string })?.source ?? ''));
      const source = readFileSync(template, 'utf8')
        .replace('__FILES__', JSON.stringify(files))
        .replace('__VERSION__', hash.digest('hex').slice(0, 12));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: './',
  // `npm run dev:lan` serves over HTTPS: phones refuse microphone access on plain http.
  plugins: [react(), offline(), ...(mode === 'lan' ? [basicSsl()] : [])],
  worker: { format: 'es' as const },
  build: { target: 'es2022' },
  test: { testTimeout: 60_000, include: ['test/**/*.test.ts'] },
}));
