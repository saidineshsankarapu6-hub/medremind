import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

/*
 * The API is proxied so the app is same-origin in local development, which the
 * service worker and push subscription both depend on.
 *
 * Both servers need it. `preview` serves the production build and does *not*
 * inherit `server.proxy` — leaving it out meant the built app silently could
 * not reach the API, which looks like a broken page rather than a missing
 * proxy. In production this does not apply: the app is served from Firebase
 * Hosting and VITE_API_URL points at the real API.
 */
const proxy = { '/api': 'http://localhost:4000' };

export default defineConfig(({ command, mode }) => {
  /*
   * Refuse to build a bundle that cannot reach its API.
   *
   * With VITE_API_URL unset the app calls /api on its own origin. That is
   * correct in development, where Vite proxies it, and correct in production
   * only if something rewrites /api to the API host. On plain Firebase
   * Hosting nothing does, so the build would deploy successfully and then
   * fail on every screen — the worst kind of failure, because `firebase
   * deploy` reports success.
   *
   * Failing here costs a minute. Finding out after deploying costs an
   * afternoon, so this is deliberately a hard error and not a warning.
   */
  if (command === 'build') {
    const env = loadEnv(mode, process.cwd(), 'VITE_');
    const apiUrl = (env.VITE_API_URL || '').trim();
    const sameOrigin = env.VITE_API_SAME_ORIGIN === 'true';

    if (!apiUrl && !sameOrigin) {
      throw new Error(
        '\n\nVITE_API_URL is not set, so this build would call /api on its own origin\n'
        + 'and fail everywhere once deployed to Firebase Hosting.\n\n'
        + 'Set it in client/.env to your deployed API, for example:\n'
        + '  VITE_API_URL=https://medremind-api.onrender.com\n\n'
        + 'If you genuinely serve the API from the same origin (a Hosting rewrite\n'
        + 'to Cloud Run, or a reverse proxy in front of both), set instead:\n'
        + '  VITE_API_SAME_ORIGIN=true\n',
      );
    }

    if (apiUrl && !/^https:\/\//.test(apiUrl) && !/^http:\/\/localhost/.test(apiUrl)) {
      // A page served over HTTPS cannot call a plain-HTTP API: the browser
      // blocks it as mixed content, and the only symptom is a network error.
      throw new Error(
        `\n\nVITE_API_URL is "${apiUrl}", which is not https.\n`
        + 'Firebase Hosting serves over HTTPS, and browsers block mixed content,\n'
        + 'so every API call would fail. Use the https:// address.\n',
      );
    }
  }

  return {
    plugins: [react()],
    server: { port: 5173, proxy },
    preview: { port: 4173, proxy },
  };
});
