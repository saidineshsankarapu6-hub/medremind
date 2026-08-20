import { groqChat, aiEnabled } from './prescription.js';

/*
 * What a tablet looks like.
 *
 * WHY THIS IS A DESCRIPTION AND NOT A PICTURE
 *
 * The obvious version of this feature generates a photograph of the medicine.
 * Nothing here can do that — the model reads images, it does not make them —
 * and the version that could would be the more dangerous of the two. A
 * convincing photograph of a white round tablet, shown beside a real medicine
 * name, is an instruction to look for a white round tablet. If the model was
 * wrong, a person who cannot read the name has been told to take the wrong
 * thing by the one part of the screen they can understand.
 *
 * So the model is asked for what it actually knows: shape, colour, whether it
 * is scored, what the strip looks like. The app draws that as a plain diagram —
 * visibly a drawing, never mistakable for a photograph of the packet in
 * somebody's hand. It is enough to tell a white round tablet from a yellow
 * capsule, which is the distinction that matters, and it does not pretend to
 * more precision than it has.
 *
 * A photograph the patient took themselves always wins. It is the only image
 * in this app that is certainly of their medicine.
 */

export const SHAPES = ['round', 'oval', 'capsule', 'oblong', 'square', 'triangle', 'drop', 'other'];
export const PACKAGING = ['blister', 'bottle', 'sachet', 'tube', 'vial', 'other'];

/** Colours a drawing can honestly show, mapped to what to fill the shape with. */
export const COLOURS = {
  white: '#f8fafc',
  'off-white': '#f4f1ea',
  yellow: '#fde68a',
  orange: '#fdba74',
  red: '#fca5a5',
  pink: '#f9a8d4',
  purple: '#d8b4fe',
  blue: '#93c5fd',
  green: '#a7f3d0',
  brown: '#d6bfa8',
  grey: '#e2e8f0',
  black: '#94a3b8',
  clear: '#eef2f7',
};

export const APPEARANCE_CAVEAT =
  'This is a drawing based on the medicine name, not a photograph of your packet. '
  + 'Always check the name on the strip before taking it.';

const SYSTEM = `You describe what a medicine physically looks like, for a drawing
in a reminder app used by people who cannot read the label.

You are given a medicine name and strength. Describe the most common commercially
available form.

RULES
- Describe only what you actually know. If several manufacturers make it in
  different colours, say the most common and lower your confidence.
- "confidence" is your own certainty that a patient holding this medicine would
  recognise your description. Use "high" only for medicines with a widely
  recognised, consistent appearance. Use "low" freely — a wrong description is
  worse than an uncertain one, because it will be drawn and shown to somebody
  who cannot read the name to check it.
- "simple" is one short sentence, under 12 everyday words, describing the
  tablet as a person would say it out loud. It will be read aloud. No jargon,
  no measurements, no manufacturer names.
- If you do not know, set confidence "low" and describe the most typical form
  for that kind of medicine.

Reply with JSON only:
{
  "shape": "round" | "oval" | "capsule" | "oblong" | "square" | "triangle" | "drop" | "other",
  "colour": "white" | "off-white" | "yellow" | "orange" | "red" | "pink" | "purple" | "blue" | "green" | "brown" | "grey" | "black" | "clear",
  "secondColour": "same list, or null if it is one colour",
  "scored": true | false,
  "markings": "letters or numbers stamped on it, or an empty string",
  "packaging": "blister" | "bottle" | "sachet" | "tube" | "vial" | "other",
  "simple": "under 12 everyday words",
  "confidence": "high" | "medium" | "low"
}`;

const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

/**
 * Ask what a medicine looks like.
 *
 * Returns null rather than a guess when there is no AI configured or the call
 * fails: an absent drawing is honest, and a placeholder shape would be a
 * picture of nothing presented as a picture of something.
 */
export async function describeAppearance({ name, dosage, form }) {
  if (!aiEnabled || !name?.trim()) return null;

  try {
    const reply = await groqChat(
      [
        { role: 'system', content: SYSTEM },
        {
          role: 'user',
          content: `Medicine: ${name.trim()}${dosage ? `\nStrength: ${dosage}` : ''}${form ? `\nForm: ${form}` : ''}`,
        },
      ],
      { json: true, maxTokens: 400 },
    );

    const p = JSON.parse(reply);
    const colour = oneOf(p.colour, Object.keys(COLOURS), 'white');
    const second = Object.keys(COLOURS).includes(p.secondColour) ? p.secondColour : null;

    return {
      shape: oneOf(p.shape, SHAPES, 'round'),
      colour,
      // A capsule is the only form where two colours are the norm; elsewhere a
      // second colour is usually the model padding the answer.
      secondColour: second && second !== colour ? second : null,
      scored: p.scored === true,
      markings: String(p.markings ?? '').slice(0, 20),
      packaging: oneOf(p.packaging, PACKAGING, 'blister'),
      simple: String(p.simple ?? '').slice(0, 120),
      confidence: oneOf(p.confidence, ['high', 'medium', 'low'], 'low'),
      caveat: APPEARANCE_CAVEAT,
    };
  } catch (err) {
    console.error(`[appearance] could not describe ${name}:`, err.message);
    return null;
  }
}
