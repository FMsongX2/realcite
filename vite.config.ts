import { defineConfig } from 'vite';

// Relative base so the build works under any GitHub Pages path.
export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022' },
});
