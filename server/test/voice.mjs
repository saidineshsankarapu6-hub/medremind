/*
 * Is the spoken reminder actually intelligible?
 *
 * Speech cannot be listened to from a test, but the two things that decide
 * whether it can be followed are inspectable: how fast it is read, and whether
 * it arrives as one unbroken run of words or as separate sentences with a
 * pause between. The second matters more — a listener needs a moment to take
 * in an unfamiliar drug name before the next clause starts, and the engine
 * gives them none of its own.
 *
 * The browser globals are stubbed so what the app *asks* to be said can be
 * recorded, which is the part worth asserting.
 */

let pass = 0; let fail = 0;
const check = (n, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

const spoken = [];
const store = new Map();

class FakeUtterance {
  constructor(text) { this.text = text; this.rate = 1; this.pitch = 1; this.volume = 1; }
}

globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
// Node 22 defines navigator as a getter-only global, so it has to be replaced
// rather than assigned.
Object.defineProperty(globalThis, 'navigator', {
  value: { language: 'en-GB' }, configurable: true, writable: true,
});
globalThis.SpeechSynthesisUtterance = FakeUtterance;
/*
 * cancel() has to actually cancel. Left as a no-op, sentences queued by a
 * previous message kept firing into the next one's recording — which is also
 * what a real engine would do if the app forgot to call it, so modelling it
 * properly is the point rather than a convenience.
 */
let pending = [];

globalThis.window = {
  SpeechSynthesisUtterance: FakeUtterance,
  speechSynthesis: {
    getVoices: () => [{ name: 'Test', lang: 'en-GB', localService: true }],
    speak(u) {
      spoken.push({ text: u.text, rate: u.rate, at: Date.now() });
      pending.push(setTimeout(() => u.onend?.(), 5));
    },
    cancel() {
      pending.forEach(clearTimeout);
      pending = [];
    },
    addEventListener() {},
  },
  addEventListener() {},
};
globalThis.window.localStorage = globalThis.localStorage;

const {
  speak, doseSentence, voiceRate, setVoiceRate, RATE_RANGE,
} = await import('../../client/src/voice.js');

// Long enough for four sentences at a 420ms gap to all have been spoken.
const settle = () => new Promise((r) => setTimeout(r, 2200));

try {
  section('What a dose reminder says');
  const sentence = doseSentence({
    medicineName: 'Metformin', dosage: '500 mg', instructions: 'After food',
  });
  console.log(`        "${sentence}"`);

  spoken.length = 0;
  speak(sentence, { force: true });
  await settle();

  console.log(`        spoken as: ${JSON.stringify(spoken.map((s) => s.text))}`);
  check('it is broken into separate sentences, not one long run',
    spoken.length >= 3, `${spoken.length} utterances`);
  check('the medicine name comes first',
    /Metformin/.test(spoken[0]?.text ?? ''), spoken[0]?.text);
  check('and is repeated at the end, for anyone half-listening',
    /Metformin/.test(spoken.at(-1)?.text ?? ''), spoken.at(-1)?.text);
  check('the dose is its own short sentence',
    spoken.some((s) => /500 mg/.test(s.text) && s.text.split(/\s+/).length <= 7),
    JSON.stringify(spoken.map((s) => s.text)));
  check('no sentence is long enough to lose the listener',
    spoken.every((s) => s.text.split(/\s+/).length <= 12),
    JSON.stringify(spoken.map((s) => s.text.split(/\s+/).length)));

  section('How fast it is read');
  check('slower than the engine default',
    spoken.every((s) => s.rate < 1), JSON.stringify(spoken.map((s) => s.rate)));
  check('slow enough to follow an unfamiliar drug name',
    spoken.every((s) => s.rate <= 0.8), JSON.stringify(spoken.map((s) => s.rate)));
  check('but not so slow it distorts',
    spoken.every((s) => s.rate >= 0.55), JSON.stringify(spoken.map((s) => s.rate)));

  section('The pause between sentences');
  const gaps = spoken.slice(1).map((s, i) => s.at - spoken[i].at);
  console.log(`        gaps: ${JSON.stringify(gaps)}ms`);
  check('there is a real gap, not back-to-back speech',
    gaps.length > 0 && gaps.every((g) => g >= 300), JSON.stringify(gaps));

  section('The speed can be changed for whoever is listening');
  check('it starts at the slower default', voiceRate() <= 0.8, String(voiceRate()));

  setVoiceRate(1.0);
  spoken.length = 0;
  speak('One. Two.', { force: true });
  await settle();
  check('a faster setting is used', spoken.every((s) => s.rate === 1),
    JSON.stringify(spoken.map((s) => s.rate)));

  check('an absurd speed is clamped rather than obeyed',
    setVoiceRate(9) === RATE_RANGE.max && setVoiceRate(0) === RATE_RANGE.min,
    `${setVoiceRate(9)} / ${setVoiceRate(0)}`);
  setVoiceRate(0.72);

  section('A medicine with no dose or instructions');
  spoken.length = 0;
  speak(doseSentence({ medicineName: 'Vitamin D' }), { force: true });
  await settle();
  console.log(`        ${JSON.stringify(spoken.map((s) => s.text))}`);
  check('still names it, twice', spoken.length === 2
    && spoken.every((s) => /Vitamin D/.test(s.text)),
    JSON.stringify(spoken.map((s) => s.text)));

  section('Voice turned off');
  store.set('medremind.voice', 'off');
  spoken.length = 0;
  const said = speak('Should stay silent.');
  await settle();
  check('nothing is spoken', said === false && spoken.length === 0,
    JSON.stringify(spoken));
  check('unless it is forced, as the Hear it button does',
    speak('Forced.', { force: true }) === true);
} finally {
  // Nothing to clean up: no accounts, no network, no database.
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
