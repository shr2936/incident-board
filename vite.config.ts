import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'src/client',
  plugins: [react()],
  build: { outDir: '../../dist/client', emptyOutDir: true },
  server: {
    port: 8142,
    strictPort: true,
    // Object form on purpose: the string shorthand enables changeOrigin, which rewrites Host and
    // makes the server's same-origin check reject every write.
    proxy: { '/api': { target: 'http://localhost:8140' }, '/ws': { target: 'ws://localhost:8140', ws: true } },
  },
});
