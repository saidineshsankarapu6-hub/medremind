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

/*
 * How this is spoken, and why.
 *
 * The default rate raced through a medicine name and a dose in one breath,
 * which is fine for someone who already knows what was said and useless for
 * everyone else. This is read to a person who may be older, hard of hearing,
 * unable to read the screen, or hearing an unfamiliar drug name for the first
 * time — none of whom get a second chance at a sentence that has already gone
 * past.
 *
 * Slower is only half of it. Speech synthesis runs sentences together with
 * almost no gap, so the listener gets no moment to take one in before the next
 * begins. Each sentence is spoken separately with a real pause between, which
 * does more for comprehension than the rate alone.
 */
const RATE_KEY = 'medremind.voice.rate';
const DEFAULT_RATE = 0.72;
const PAUSE_BETWEEN_SENTENCES_MS = 420;

/*
 * Adjustable, because "clear enough" is not the same for everyone. Someone
 * hard of hearing wants it slower than the default; someone who has heard the
 * same reminder for a year finds slow patronising. The range stops at 0.55 —
 * below that the engine distorts and clarity gets worse, not better.
 */
export const RATE_RANGE = { min: 0.55, max: 1.1, step: 0.05 };

export function voiceRate() {
  const stored = Number(localStorage.getItem(RATE_KEY));
  return stored >= RATE_RANGE.min && stored <= RATE_RANGE.max ? stored : DEFAULT_RATE;
}

export function setVoiceRate(rate) {
  /*
   * `Number(rate) || DEFAULT_RATE` looked equivalent and was not: zero is
   * falsy, so asking for the slowest possible speed silently reset to the
   * default instead of clamping to the minimum.
   */
  const asked = Number(rate);
  const clamped = Number.isFinite(asked)
    ? Math.min(RATE_RANGE.max, Math.max(RATE_RANGE.min, asked))
    : DEFAULT_RATE;
  localStorage.setItem(RATE_KEY, String(clamped));
  return clamped;
}

/** Split on sentence ends, keeping the punctuation so intonation survives. */
function sentences(text) {
  return String(text)
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function pickVoice() {
  const voices = window.speechSynthesis.getVoices();
  const lang = navigator.language.slice(0, 2);
  /*
   * A local voice is preferred: it works offline, and a network voice can
   * arrive late or not at all, which for a reminder is the same as silence.
   */
  return voices.find((v) => v.localService && v.lang.startsWith(lang))
    ?? voices.find((v) => v.lang.startsWith(lang))
    ?? voices.find((v) => v.lang.startsWith('en'))
    ?? null;
}

/**
 * Speak a reminder, one sentence at a time.
 *
 * Queued rather than fired all at once so the pause between sentences is real
 * rather than whatever the engine happens to insert.
 */
export function speak(text, { force = false } = {}) {
  if (!voiceSupported() || !text) return false;
  if (!force && !voiceEnabled()) return false;

  const parts = sentences(text);
  if (parts.length === 0) return false;

  const voice = pickVoice();
  const rate = voiceRate();
  window.speechSynthesis.cancel();

  const sayFrom = (i) => {
    if (i >= parts.length) return;

    const utterance = new SpeechSynthesisUtterance(parts[i]);
    utterance.rate = rate;
    utterance.pitch = 1;
    utterance.volume = 1;
    if (voice) utterance.voice = voice;

    utterance.onend = () => {
      if (i + 1 < parts.length) setTimeout(() => sayFrom(i + 1), PAUSE_BETWEEN_SENTENCES_MS);
    };
    /*
     * Without this a single failed sentence would silently end the message
     * halfway, which is worse than not speaking at all: the listener has no
     * way to know there was more.
     */
    utterance.onerror = () => {
      if (i + 1 < parts.length) setTimeout(() => sayFrom(i + 1), PAUSE_BETWEEN_SENTENCES_MS);
    };

    window.speechSynthesis.speak(utterance);
  };

  sayFrom(0);
  return true;
}

export function stopSpeaking() {
  window.speechSynthesis?.cancel();
}

/**
 * What is read aloud for a due dose.
 *
 * One idea per sentence, because the pause between sentences is what gives the
 * listener a moment to take each in. Run together as "Time to take your
 * Metformin, 500 mg, after food" it arrives as a single unbroken phrase, and
 * the name — the part that actually matters — is the easiest bit to miss.
 *
 * The name is also said twice, at the start and the end. Someone half-listening
 * catches one of them, and by the second they know to pay attention.
 */
export function doseSentence(dose) {
  const parts = [`It is time to take your ${dose.medicineName}.`];
  if (dose.dosage) parts.push(`The dose is ${dose.dosage}.`);
  if (dose.instructions) parts.push(`${dose.instructions}.`);
  parts.push(`That is ${dose.medicineName}.`);
  return parts.join(' ');
}

// Chrome populates getVoices() asynchronously; touching it early warms the list.
if (voiceSupported()) {
  window.speechSynthesis.getVoices();
  window.speechSynthesis.addEventListener?.('voiceschanged', () => window.speechSynthesis.getVoices());
}
