// Voice reminders via the browser's built-in speech synthesis.
// Free, offline, no API key — but only usable from a page, not a service worker.

const PREF_KEY = 'medremind.voice';

export function voiceSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

export function voiceEnabled() {
  return voiceSupported() && localStorage.getItem(PREF_KEY) !== 'off';
}

export function setVoiceEnabled(on) {
  localStorage.setItem(PREF_KEY, on ? 'on' : 'off');
  if (!on) window.speechSynthesis?.cancel();
}

/**
 * Speak a reminder. Kept slow and slightly low-pitched — this is read aloud to
 * someone who may be older or across the room, not a UI chime.
 */
export function speak(text, { force = false } = {}) {
  if (!voiceSupported() || !text) return false;
  if (!force && !voiceEnabled()) return false;

  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 0.9;
  utterance.pitch = 1;
  utterance.volume = 1;

  // Prefer a natural local voice when the browser offers one.
  const voices = window.speechSynthesis.getVoices();
  const preferred = voices.find((v) => v.localService && v.lang.startsWith(navigator.language.slice(0, 2)))
    ?? voices.find((v) => v.lang.startsWith('en'));
  if (preferred) utterance.voice = preferred;

  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utterance);
  return true;
}

export function stopSpeaking() {
  window.speechSynthesis?.cancel();
}

/** Build the sentence read aloud for a due dose. */
export function doseSentence(dose) {
  const parts = [`Time to take your ${dose.medicineName}`];
  if (dose.dosage) parts.push(dose.dosage);
  const sentence = `${parts.join(', ')}.`;
  return dose.instructions ? `${sentence} ${dose.instructions}.` : sentence;
}

// Chrome populates getVoices() asynchronously; touching it early warms the list.
if (voiceSupported()) {
  window.speechSynthesis.getVoices();
  window.speechSynthesis.addEventListener?.('voiceschanged', () => window.speechSynthesis.getVoices());
}
