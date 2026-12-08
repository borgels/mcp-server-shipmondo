/** The longest each kind of text written outside Shipmondo may be in an answer (src/shipmondo/forms.ts). */
export const EXTERNAL_LIMITS = {
  name: 100,
  address: 100,
  zipcode: 20,
  city: 60,
  email: 200,
  phone: 30,
  instruction: 200,
  note: 300,
  itemName: 200,
  sku: 100,
  tag: 60,
  code: 60,
} as const;

/** A text from outside Shipmondo: control characters removed, on one line, cut to `max` characters; null when empty. */
export function externalText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const clean = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

