import Anthropic from '@anthropic-ai/sdk';

/*
 * Reads a photographed prescription and proposes a schedule.
 *
 * Providers:
 *   groq      - free tier, OpenAI-compatible, no SDK needed
 *   anthropic - paid, markedly better on handwriting
 *
 * Whichever key is present wins; set AI_PROVIDER to force one.
 */

const GROQ_KEY = process.env.GROQ_API_KEY;
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

// Groq rotates its line-up, so the model is resolved at startup against the
// account's own /models list rather than hard-coded. Override in .env.
const GROQ_MODEL_OVERRIDE = process.env.GROQ_MODEL;
const GROQ_VISION_CANDIDATES = [
  'qwen/qwen3.6-27b',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'meta-llama/llama-4-scout-17b-16e-instruct',
];

export const provider =
  process.env.AI_PROVIDER
  || (GROQ_KEY ? 'groq' : ANTHROPIC_KEY ? 'anthropic' : null);

export const aiEnabled = Boolean(
  (provider === 'groq' && GROQ_KEY) || (provider === 'anthropic' && ANTHROPIC_KEY),
);

const anthropic = provider === 'anthropic' && ANTHROPIC_KEY ? new Anthropic() : null;

let groqModel = GROQ_MODEL_OVERRIDE || GROQ_VISION_CANDIDATES[0];

/** Resolve a model that actually exists on this account. Best effort. */
async function resolveGroqModel() {
  if (GROQ_MODEL_OVERRIDE) return;
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${GROQ_KEY}` },
    });
    if (!res.ok) return;
    const ids = new Set((await res.json()).data.map((m) => m.id));
    const found = GROQ_VISION_CANDIDATES.find((m) => ids.has(m));
    if (found) groqModel = found;
    console.log(`[prescription] using Groq model ${groqModel}`);
  } catch {
    // Keep the default; a bad model surfaces as a clear error on first scan.
  }
}
if (provider === 'groq' && GROQ_KEY) resolveGroqModel();

export function activeModel() {
  return provider === 'groq' ? groqModel : 'claude-opus-5';
}

const SUPPORTED_MEDIA = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

/* ------------------------------------------------------------------ *
 * Prompts
 * ------------------------------------------------------------------ */

// Pass 1. Small models are far more accurate transcribing than they are
// transcribing *and* structuring in one shot, so the two jobs are separated.
const TRANSCRIBE_PROMPT = `You are reading a photograph of a medical prescription.

Write out every line of medication you can see, exactly as written, one per line.
Include the drug name, strength, how often it is taken, and the duration if shown.
Keep the original abbreviations - do not expand or interpret them yet.

If a word is unclear, write your best guess followed by (?).
If you cannot read the image at all, reply with exactly: UNREADABLE

Do not add commentary, headings, or medicines that are not on the page.`;

const RULES = `You convert a transcribed prescription into a medication reminder schedule.

Rules:
- Use only what is in the transcription. Never invent a medicine, dose, or duration.
- If a field is missing, use an empty string (or 0 for durationDays) and add a note to "warnings" naming the missing field.
- Expand shorthand: OD/once daily = 1 dose, BD/BID = 2, TDS/TID = 3, QDS/QID = 4, HS/nocte = 1 at bedtime, SOS/PRN = as needed (use timesPerDay 1 and warn that it is as-needed).
- Space the times across waking hours: 1/day = 09:00; 2/day = 09:00, 21:00; 3/day = 08:00, 14:00, 20:00; 4/day = 08:00, 12:00, 16:00, 20:00. Move to mealtimes when it says with or after food. Bedtime doses go at 22:00.
- suggestedTimes must hold exactly timesPerDay entries in 24-hour HH:MM form.
- Anything marked (?) in the transcription gets confidence "low" and a warning.
- Err towards "low" confidence. A wrong dose is worse than an admitted guess.

You are a transcription aid, not a prescriber. Never add medicines, adjust doses, or give medical advice.`;

const JSON_SHAPE = `Reply with JSON only - no prose, no markdown fences - in exactly this shape:
{
  "readable": true,
  "notes": "",
  "warnings": ["Dose for Amoxicillin was unclear"],
  "medicines": [
    {
      "name": "Metformin",
      "dosage": "500 mg",
      "form": "tablet",
      "instructions": "After food",
      "durationDays": 30,
      "timesPerDay": 2,
      "suggestedTimes": ["09:00", "21:00"],
      "confidence": "high"
    }
  ]
}
"form" is one of: tablet, capsule, syrup, injection, drops, inhaler, cream, other.
"confidence" is one of: high, medium, low.
Use 0 for durationDays when no course length is stated.`;

// Anthropic can enforce this; Groq's JSON mode cannot, so output is re-validated.
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['readable', 'medicines', 'warnings', 'notes'],
  properties: {
    readable: { type: 'boolean' },
    notes: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } },
    medicines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'dosage', 'form', 'instructions', 'durationDays', 'timesPerDay', 'suggestedTimes', 'confidence'],
        properties: {
          name: { type: 'string' },
          dosage: { type: 'string' },
          form: { type: 'string', enum: ['tablet', 'capsule', 'syrup', 'injection', 'drops', 'inhaler', 'cream', 'other'] },
          instructions: { type: 'string' },
          durationDays: { type: 'integer' },
          timesPerDay: { type: 'integer' },
          suggestedTimes: { type: 'array', items: { type: 'string' } },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
      },
    },
  },
};

/* ------------------------------------------------------------------ *
 * Entry point
 * ------------------------------------------------------------------ */

export async function readPrescription(imageBuffer, mediaType) {
  if (!aiEnabled) return { error: 'AI prescription reading is not configured on this server.' };
  if (!SUPPORTED_MEDIA.includes(mediaType)) {
    return {
      error: `Unsupported image type "${mediaType}". Use JPEG, PNG or WebP `
        + '(iPhone HEIC photos need converting first — screenshotting the photo works).',
    };
  }

  const base64 = imageBuffer.toString('base64');
  // Groq caps base64 payloads at 4 MB; the client downscales, this is a backstop.
  if (provider === 'groq' && base64.length > 3.9 * 1024 * 1024) {
    return { error: 'That photo is too large. Try again — the app will shrink it automatically.' };
  }

  try {
    const out = provider === 'groq'
      ? await readWithGroq(base64, mediaType)
      : await readWithAnthropic(base64, mediaType);

    if (out.error) return out;
    return { result: normalise(out.parsed), provider, model: activeModel(), transcript: out.transcript };
  } catch (err) {
    // Surface the real reason rather than a shrug — this is what was hiding
    // behind the old generic message.
    console.error('[prescription] failed:', err);
    if (err.name === 'AbortError' || err.name === 'TimeoutError') {
      return { error: 'The AI service took too long to respond. Try again, or add the medicines manually.' };
    }
    return { error: `Could not read the prescription (${err.message}). Please add the medicines manually.` };
  }
}

/* ------------------------------------------------------------------ *
 * Groq — two passes: transcribe, then structure
 * ------------------------------------------------------------------ */

/**
 * One Groq call.
 *
 * Two settings here are load-bearing on the free tier, which allows only
 * 8000 tokens per minute:
 *   - reasoning_effort "none". Qwen is a reasoning model; left on, it both
 *     burns the budget and leaks raw <think> text into the answer, which
 *     breaks JSON parsing.
 *   - a tight max_completion_tokens. Groq counts the *requested* completion
 *     against the per-minute budget, so reserving 8k tokens fails the request
 *     before it starts.
 */
export async function groqChat(messages, { json = false, maxTokens = 1500, retries = 2 } = {}) {
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${GROQ_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: groqModel,
      temperature: 0,
      max_completion_tokens: maxTokens,
      reasoning_effort: 'none',
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      messages,
    }),
    signal: AbortSignal.timeout(90_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`[prescription] Groq ${res.status}: ${body.slice(0, 400)}`);

    if (res.status === 401) throw new Error('the Groq API key was rejected — check GROQ_API_KEY in server/.env');
    if (res.status === 404 || /decommission|does not exist/i.test(body)) {
      throw new Error(`the model "${groqModel}" is unavailable — set GROQ_MODEL in server/.env`);
    }
    if (res.status === 429 || res.status === 413) {
      // Groq tells us exactly how long to wait; sit it out once rather than
      // making the user retry by hand.
      const wait = Number(body.match(/try again in ([\d.]+)s/i)?.[1]);
      if (retries > 0 && wait && wait < 65) {
        console.log(`[prescription] rate limited, waiting ${Math.ceil(wait)}s (${retries} left)`);
        await new Promise((r) => setTimeout(r, (wait + 2) * 1000));
        return groqChat(messages, { json, maxTokens, retries: retries - 1 });
      }
      throw new Error(
        'the free Groq tier allows about one scan per minute — wait a moment and try again',
      );
    }
    throw new Error(`Groq responded ${res.status}`);
  }

  const payload = await res.json();
  const choice = payload.choices?.[0];
  const text = stripThinking(choice?.message?.content ?? '');

  if (!text) {
    if (choice?.finish_reason === 'length') {
      throw new Error('the model ran out of room — try photographing fewer medicines at a time');
    }
    throw new Error('the model returned an empty response');
  }
  return text;
}

/** Belt and braces: drop any <think> block if reasoning ever comes back on. */
function stripThinking(text) {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim();
}

async function readWithGroq(base64, mediaType) {
  // Pass 1 — read the page.
  const transcript = await groqChat([
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}` } },
        { type: 'text', text: TRANSCRIBE_PROMPT },
      ],
    },
  ], { maxTokens: 1200 });

  if (/^UNREADABLE/i.test(transcript.trim())) {
    return { parsed: { readable: false, medicines: [], warnings: [], notes: '' }, transcript };
  }

  // Pass 2 — turn the text into a schedule. No image, so all of the budget
  // goes on structuring, which is where one-shot extraction was falling over.
  const structured = await groqChat([
    { role: 'system', content: `${RULES}\n\n${JSON_SHAPE}` },
    { role: 'user', content: `Prescription transcription:\n\n${transcript}\n\nProduce the schedule JSON.` },
  ], { json: true, maxTokens: 1600 });

  return { parsed: JSON.parse(stripFences(structured)), transcript };
}

/* ------------------------------------------------------------------ *
 * Anthropic — one pass, schema-enforced
 * ------------------------------------------------------------------ */

async function readWithAnthropic(base64, mediaType) {
  const response = await anthropic.messages.create({
    model: 'claude-opus-5',
    max_tokens: 16000,
    system: `${TRANSCRIBE_PROMPT}\n\nThen:\n\n${RULES}`,
    output_config: { format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
        { type: 'text', text: 'Read this prescription and produce the medication schedule. Flag anything you had to guess.' },
      ],
    }],
  });

  if (response.stop_reason === 'refusal') {
    return { error: 'The model declined to process this image. Please enter the medicines manually.' };
  }
  if (response.stop_reason === 'max_tokens') {
    return { error: 'The prescription was too long to process in one pass. Try photographing it in sections.' };
  }

  const text = response.content.find((b) => b.type === 'text')?.text;
  if (!text) return { error: 'The model returned no result. Please enter the medicines manually.' };
  return { parsed: JSON.parse(stripFences(text)) };
}

/* ------------------------------------------------------------------ *
 * Validation — nothing from a model is trusted
 * ------------------------------------------------------------------ */

/** Models often wrap JSON in ```json fences despite being told not to. */
function stripFences(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : text).trim();
  // Some models prepend a sentence; fall back to the outermost JSON object.
  if (body.startsWith('{')) return body;
  const brace = body.indexOf('{');
  return brace >= 0 ? body.slice(brace, body.lastIndexOf('}') + 1) : body;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const FORMS = ['tablet', 'capsule', 'syrup', 'injection', 'drops', 'inhaler', 'cream', 'other'];

function normalise(parsed) {
  const warnings = Array.isArray(parsed?.warnings)
    ? parsed.warnings.filter((w) => typeof w === 'string') : [];

  const medicines = (Array.isArray(parsed?.medicines) ? parsed.medicines : [])
    .filter((m) => typeof m?.name === 'string' && m.name.trim())
    .map((m) => {
      const timesPerDay = Math.min(Math.max(Math.round(Number(m.timesPerDay)) || 1, 1), 6);
      let times = [...new Set(
        (Array.isArray(m.suggestedTimes) ? m.suggestedTimes : [])
          .filter((t) => typeof t === 'string' && TIME_RE.test(t)),
      )];

      if (times.length !== timesPerDay) {
        warnings.push(`Reminder times for ${m.name} were set to ${timesPerDay} per day — please check them.`);
        times = defaultTimes(timesPerDay);
      }

      // A name the model flagged as a guess keeps the marker out of the saved
      // record but carries the doubt into the warnings.
      const guessed = /\(\?\)/.test(m.name) || /\(\?\)/.test(m.dosage ?? '');
      const name = String(m.name).replace(/\s*\(\?\)/g, '').trim().slice(0, 100);
      if (guessed) warnings.push(`"${name}" was hard to read — check it against the prescription.`);

      const duration = Math.round(Number(m.durationDays));
      const durationDays = duration > 0 && duration <= 365 ? duration : null;

      /*
       * How many units the course amounts to: "twice daily for 30 days" is 60
       * tablets. Without a number here the medicine has no stock at all, so
       * nothing can work out when it runs out and the patient is never told to
       * see their doctor for a repeat — the one thing a scanned prescription
       * most obviously implies. Only derived when the prescription actually
       * states a duration; a guess would be worse than nothing, because a
       * wrong count produces confidently wrong warnings.
       */
      const stockCount = durationDays ? durationDays * times.length : null;

      return {
        name,
        dosage: cleanField(m.dosage, 60),
        form: FORMS.includes(m.form) ? m.form : 'tablet',
        instructions: cleanField(m.instructions, 200),
        durationDays,
        stockCount,
        confidence: guessed ? 'low' : ['high', 'medium', 'low'].includes(m.confidence) ? m.confidence : 'low',
        schedules: times.sort().map((time) => ({ time, daysMask: 127, quantity: 1 })),
      };
    });

  return {
    readable: parsed?.readable !== false && medicines.length > 0,
    medicines,
    warnings,
    notes: typeof parsed?.notes === 'string' ? parsed.notes.slice(0, 500) : '',
  };
}

function cleanField(value, max) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\s*\(\?\)/g, '').trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

function defaultTimes(n) {
  return {
    1: ['09:00'],
    2: ['09:00', '21:00'],
    3: ['08:00', '14:00', '20:00'],
    4: ['08:00', '12:00', '16:00', '20:00'],
    5: ['08:00', '12:00', '16:00', '20:00', '22:00'],
    6: ['06:00', '10:00', '14:00', '18:00', '22:00', '23:00'],
  }[n] ?? ['09:00'];
}
