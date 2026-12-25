import { defineConfig } from 'vite';
import { resolve } from 'path';

const rootDir = __dirname;

export default defineConfig(({ command }) => ({
  // Use web/ as the single source of truth
  root: 'web',
  // Keep Vite/Vitest cache in root node_modules instead of creating web/node_modules
  cacheDir: resolve(rootDir, 'node_modules/.vite'),

  // Relative asset paths work cleanly on any static host or subpath
  base: command === 'build' ? './' : '/',

  build: {
    outDir: resolve(rootDir, 'dist'),
    emptyOutDir: true
  },
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp'
    }
  }
}));
