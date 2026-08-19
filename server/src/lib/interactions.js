import { groqChat, aiEnabled } from './prescription.js';

/*
 * Drug interaction checking.
 *
 * WHAT THIS IS, AND WHAT IT IS NOT
 *
 * A language model is not a drug database. It knows the well-documented
 * interactions well and the obscure ones unreliably, and it cannot know the
 * patient's kidney function, their other conditions, or what their doctor was
 * balancing when they prescribed both. So this is built to raise a question,
 * never to settle one.
 *
 * That shapes three decisions:
 *
 *   1. Confidence travels with every finding. The model is asked to say how
 *      certain it is, and anything short of certain is phrased as "check
 *      before taking" rather than stated as fact. A hedge presented as a
 *      warning teaches people to ignore warnings.
 *
 *   2. It never tells anyone to stop. A medicine on this list was prescribed
 *      by someone who examined the patient; an app that says "do not take
 *      these together" is overruling that from a phone. Where separating the
 *      doses in time is the real-world answer, it says how many hours.
 *
 *   3. Silence is not safety. "No interactions found" from a model that may
 *      simply not know is dangerous phrasing, so the absence of findings is
 *      reported as nothing *known*, with the pharmacist still named.
 */

/** Wording the UI must not soften, and the reason it exists. */
export const DISCLAIMER =
  'This is an automated check and can be wrong or incomplete. '
  + 'It does not replace your pharmacist or doctor. '
  + 'Never stop a prescribed medicine because of this warning — ask first.';

export const SEVERITIES = ['severe', 'moderate', 'minor'];
export const CONFIDENCES = ['high', 'medium', 'low'];

const SYSTEM = `You are a clinical pharmacology reference used inside a medicine reminder app.

You are given a list of medicines one person is taking. Identify pairs that
interact in a way that matters to that person.

RULES
- Report a pair only if the interaction is real and documented. Do not invent
  one to seem useful, and do not report trivial pairs.
- State your own certainty honestly in "confidence". Use "high" only for
  interactions you are sure are well documented. If you are unsure whether an
  interaction exists, or unsure of its importance, say "low" — do not omit it
  and do not overstate it.
- Never advise stopping a medicine. These are prescribed. Where spacing the
  doses apart is the accepted handling, put the number of hours in
  "separationHours"; otherwise use null.
- "whatHappens" is one plain sentence a non-medical person can read. No jargon
  without explaining it. No hedging words like "may possibly potentially".
- "advice" is the practical next step, in one sentence.
- "simple" is the same warning for someone who reads with difficulty, or who is
  having it read aloud to them. This is the most important field you write.
  * Under 15 words. One idea only.
  * Everyday words a child would know. Never "gastrointestinal", "hemorrhage",
    "absorption", "anticoagulant", "concurrent", "monitor", "efficacy".
    Say "bleeding", "stomach", "your body cannot use it", "blood thinner".
  * Say the thing to DO, not the biology. "Do not take these together — ask
    your doctor" beats any explanation of why.
  * Name the medicines plainly, and if there is a safe gap, say the gap.
  * It will be spoken aloud, so write it to be heard: no brackets, no slashes,
    no abbreviations, no "e.g.".
- If two medicines are simply the same drug under different names, report that
  as a severe duplicate.
- Return an empty array if you know of nothing. Do not pad.

Reply with JSON only:
{
  "pairs": [
    {
      "a": "exact medicine name as given",
      "b": "exact medicine name as given",
      "severity": "severe" | "moderate" | "minor",
      "confidence": "high" | "medium" | "low",
      "whatHappens": "one plain sentence",
      "simple": "under 15 everyday words, to be read aloud",
      "separationHours": 4,
      "advice": "one plain sentence"
    }
  ],
  "notes": "anything the list as a whole raises, or an empty string"
}`;

/**
 * Trim to what the model needs: names and doses, nothing identifying.
 *
 * The name is labelled and kept on its own from the dose and timing. Run
 * together as one sentence, the model echoed the whole descriptor back as the
 * medicine's name — "Warfarin 5 mg (tablet)" — and every finding was then
 * discarded for naming a medicine that appeared to be unknown.
 */
function describe(medicines) {
  return medicines
    .map((m, i) => {
      const times = (m.schedules ?? []).map((s) => s.time).join(', ');
      const detail = [
        m.dosage ? `dose ${m.dosage}` : '',
        m.form ? `form ${m.form}` : '',
        times ? `taken at ${times}` : '',
        m.instructions ? `instructions: ${m.instructions}` : '',
      ].filter(Boolean).join('; ');
      return `${i + 1}. NAME: ${m.name}${detail ? `\n   (${detail})` : ''}`;
    })
    .join('\n');
}

/**
 * Map whatever the model called a medicine back to the name we sent.
 *
 * Exact matching is too brittle to rely on: models re-punctuate, expand
 * abbreviations, and append the dose. A finding about a real interaction is
 * worth keeping even when the label came back untidy — so an exact match is
 * tried first, then a containment match in either direction.
 */
function resolveName(reply, names) {
  const said = String(reply ?? '').trim().toLowerCase();
  if (!said) return null;

  const exact = names.find((n) => n.toLowerCase() === said);
  if (exact) return exact;

  // "Warfarin 5 mg (tablet)" contains "Warfarin". Longest wins, so that
  // "Calcium" cannot claim a finding meant for "Calcium carbonate".
  const contained = names
    .filter((n) => said.includes(n.toLowerCase()) || n.toLowerCase().includes(said))
    .sort((a, b) => b.length - a.length);
  return contained[0] ?? null;
}

const clamp = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

/**
 * Check a set of medicines against each other.
 *
 * Returns { checked, pairs, notes, disclaimer } — or { unavailable: true }
 * when no AI provider is configured, which the UI reports plainly rather than
 * showing an all-clear nobody verified.
 */
/*
 * Answers, kept until the medicines change.
 *
 * The check runs whenever the medicines screen is opened, which is the right
 * moment to show it and the wrong moment to spend an AI call: the free tier
 * allows roughly one a minute, and opening the same screen twice would spend
 * two to print the same words. The answer depends only on the set of medicines
 * and their times, so that set is the key — change any of it and the cached
 * answer is no longer about the question being asked.
 */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();

function cacheKey(medicines) {
  return medicines
    .map((m) => [
      m.name.trim().toLowerCase(),
      (m.dosage ?? '').trim().toLowerCase(),
      (m.schedules ?? []).map((s) => s.time).sort().join(','),
    ].join('|'))
    .sort()
    .join('||');
}

/*
 * No invalidation hook, deliberately. The key is the medicine set itself, so
 * adding, editing or stopping one produces a different key and misses the
 * cache on its own. A hook would be a second thing to remember to call, and
 * forgetting it would serve an answer about medicines the patient no longer
 * takes.
 */

export async function checkInteractions(medicines) {
  const named = (medicines ?? []).filter((m) => m?.name?.trim());

  // One medicine cannot interact with itself, and the model would invent
  // something rather than return nothing.
  if (named.length < 2) {
    return { checked: named.length, pairs: [], notes: '', disclaimer: DISCLAIMER };
  }
  if (!aiEnabled) return { unavailable: true, checked: named.length, disclaimer: DISCLAIMER };

  const key = cacheKey(named);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.result;

  let parsed;
  try {
    const reply = await groqChat(
      [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `Medicines:\n${describe(named)}` },
      ],
      { json: true, maxTokens: 1200 },
    );
    parsed = JSON.parse(reply);
  } catch (err) {
    console.error('[interactions] check failed:', err.message);
    return { error: err.message, checked: named.length, disclaimer: DISCLAIMER };
  }

  const names = named.map((m) => m.name);

  const pairs = (Array.isArray(parsed?.pairs) ? parsed.pairs : [])
    .map((p) => {
      /*
       * Resolved back to the names we sent. Anything that cannot be resolved
       * names a medicine the patient is not taking, which means the model is
       * answering from imagination — and the rest of that finding cannot be
       * trusted either, so the whole pair goes.
       */
      const a = resolveName(p?.a, names);
      const b = resolveName(p?.b, names);
      if (!a || !b || a === b) return null;

      const hours = Number(p.separationHours);
      return {
        a,
        b,
        severity: clamp(p.severity, SEVERITIES, 'minor'),
        confidence: clamp(p.confidence, CONFIDENCES, 'low'),
        whatHappens: String(p.whatHappens ?? '').slice(0, 300),
        /*
         * The line that gets read aloud and shown largest. Falls back to
         * whatHappens rather than to nothing: a warning with no words is worse
         * than a warning in words that are too hard.
         */
        simple: String(p.simple || p.whatHappens || '').slice(0, 200),
        advice: String(p.advice ?? '').slice(0, 300),
        separationHours: hours > 0 && hours <= 24 ? Math.round(hours) : null,
      };
    })
    .filter(Boolean)
    .sort((x, y) => SEVERITIES.indexOf(x.severity) - SEVERITIES.indexOf(y.severity)
      || CONFIDENCES.indexOf(x.confidence) - CONFIDENCES.indexOf(y.confidence));

  const result = {
    checked: named.length,
    pairs,
    notes: typeof parsed?.notes === 'string' ? parsed.notes.slice(0, 400) : '',
    disclaimer: DISCLAIMER,
  };

  // Only successful answers are kept. A failure cached is a failure repeated
  // for six hours, and the next attempt might well succeed.
  cache.set(key, { at: Date.now(), result });
  return result;
}

/**
 * Do any two of these medicines share a dose time?
 *
 * Worked out here rather than asked of the model: it is arithmetic on data the
 * app already holds, and the answer changes the advice. Being told to separate
 * two medicines by four hours matters far more when they are currently both
 * set for 8am.
 */
export function sharedTimes(medicines, a, b) {
  const timesOf = (name) => new Set(
    (medicines.find((m) => m.name.toLowerCase() === name.toLowerCase())?.schedules ?? [])
      .map((s) => s.time),
  );
  const first = timesOf(a);
  return [...timesOf(b)].filter((t) => first.has(t)).sort();
}

/**
 * Turn "leave four hours" into two clock times.
 *
 * "Separate these by four hours" is an instruction that has to be worked out
 * before it can be followed, and arithmetic is exactly what someone struggling
 * with the rest of this screen should not be asked to do. Given the time they
 * already take the first medicine, this says when to take the second.
 *
 * Returns null when they do not currently clash, since there is nothing to
 * rearrange.
 */
export function suggestGap(clashAt, hours) {
  if (!clashAt || !hours) return null;

  const [h, m] = clashAt.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;

  const later = (h + hours) % 24;
  const wrapped = h + hours >= 24;

  return {
    first: clashAt,
    second: `${String(later).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
    // Worth saying out loud: a gap that lands after midnight is not a gap
    // anyone will keep, and the answer is to move the earlier dose instead.
    nextDay: wrapped,
  };
}
