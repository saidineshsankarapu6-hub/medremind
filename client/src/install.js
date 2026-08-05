/*
 * Install and notification-permission state.
 *
 * Reminders are the whole point of this app, so the permission ask cannot be
 * left buried in Settings — but it also must not fire the browser prompt the
 * moment someone signs in. A prompt shown without context gets denied, and a
 * denied permission is close to permanent: the browser will not ask again, and
 * the user has to dig through site settings to undo it. So the app explains
 * first and only calls requestPermission() from a real button press.
 */

let deferredInstall = null;
const listeners = new Set();

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    // Chrome fires this instead of showing its own bar; holding it lets the
    // app offer installation at a moment that makes sense.
    e.preventDefault();
    deferredInstall = e;
    listeners.forEach((fn) => fn());
  });

  window.addEventListener('appinstalled', () => {
    deferredInstall = null;
    listeners.forEach((fn) => fn());
  });
}

export function onInstallStateChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function canInstall() {
  return deferredInstall !== null;
}

/** Shows the browser's install dialog. Returns true if the user accepted. */
export async function promptInstall() {
  if (!deferredInstall) return false;
  deferredInstall.prompt();
  const { outcome } = await deferredInstall.userChoice;
  deferredInstall = null;
  listeners.forEach((fn) => fn());
  return outcome === 'accepted';
}

/** True when running from a home-screen icon rather than a browser tab. */
export function isInstalled() {
  if (typeof window === 'undefined') return false;
  return window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
}

export function isIOS() {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    // iPadOS reports as a Mac, but a Mac has no touch screen.
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/**
 * Why reminders cannot be switched on yet, if that is the case.
 *
 * iOS is the awkward one: Safari refuses push to a normal tab entirely, so
 * "add to Home Screen" is a hard prerequisite rather than a nicety, and
 * telling someone to allow notifications before that just wastes the attempt.
 */
export function pushBlocker() {
  if (typeof window === 'undefined') return 'unsupported';
  const hasApi = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  if (isIOS() && !isInstalled()) return 'ios-not-installed';
  if (!hasApi) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return null;
}
