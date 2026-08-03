import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Dev server proxies to the API so the app is same-origin in both modes,
    // which the service worker and push subscription both depend on.
    proxy: { '/api': 'http://localhost:4000' },
  },
});
