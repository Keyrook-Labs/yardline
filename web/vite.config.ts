/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8092',
      '/twiml': 'http://127.0.0.1:8092',
      '/ws': {
        target: 'ws://127.0.0.1:8092',
        ws: true,
      },
    },
  },
  test: {
    // Process stylesheets so ?raw imports return real CSS for the hygiene suite.
    css: true,
  },
});
