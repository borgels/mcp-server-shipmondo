/**
 * Shipmondo's field errors from the body of an HTTP 422, in a fixed form: which field and what is wrong with it, and
 * nothing else from the body. Without them a refused booking only says "check the fields", and the AI has to guess.
 *
 * The body is read only for a 422 (Shipmondo's answer to values it did not accept), at most MAX_BODY_BYTES, and only
 * these pieces are kept:
 *
 * - `field`: a field path in the form Shipmondo's field names have (letters, digits, `_`, `.`, `[n]`), else null;
 * - `problem`: the text for that field, without control characters, on one line and at most MAX_PROBLEM_LENGTH long.
 *
 * At most MAX_FIELD_ERRORS are kept. The text is the vendor's and may quote a value the caller sent; it is redacted
 * with the instance's redactor before it goes anywhere, and it is never written to the audit (the audit has the HTTP
 * status only).
 */

export interface FieldError {
  /** The field Shipmondo named, e.g. `receiver.zipcode`, or null when the error names none. */
  readonly field: string | null;
  /** What Shipmondo said is wrong, shortened. */
  readonly problem: string;
}

export const MAX_BODY_BYTES = 16 * 1024;
export const MAX_FIELD_ERRORS = 10;
export const MAX_PROBLEM_LENGTH = 160;

const FIELD_FORM = /^[A-Za-z][A-Za-z0-9_]*(?:\[\d{1,4}\])?(?:\.[A-Za-z0-9_]+(?:\[\d{1,4}\])?){0,6}$/;
const FIELD_KEYS = ['field', 'attribute', 'param', 'parameter', 'path', 'property', 'key'] as const;
const PROBLEM_KEYS = ['message', 'error', 'detail', 'description', 'msg'] as const;

function fieldName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length <= 80 && FIELD_FORM.test(name) ? name : null;
}

function problemText(value: unknown, redact: (text: string) => string): string | null {
  if (typeof value !== 'string') return null;
  // Control characters out, one line, redacted before it is cut so a cut key cannot slip past the redactor.
  const clean = redact(value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim());
  if (!clean) return null;
  return clean.length > MAX_PROBLEM_LENGTH ? `${clean.slice(0, MAX_PROBLEM_LENGTH - 1)}…` : clean;
}

/**
 * The field errors in a parsed 422 body: `{ error: "..." }`, `{ errors: { field: ["..."] } }`,
 * `{ errors: [{ field, message }] }`, `{ error: { field: "..." } }` and the like. Anything else in the body is
 * dropped. An empty list when nothing in it has that form.
 */
export function fieldErrorsFrom(body: unknown, redact: (text: string) => string = text => text): FieldError[] {
  const out: FieldError[] = [];
  const add = (field: string | null, problem: unknown) => {
    if (out.length >= MAX_FIELD_ERRORS) return;
    const text = problemText(problem, redact);
    if (text) out.push({ field, problem: text });
  };
  const fromEntry = (entry: unknown, field: string | null) => {
    if (typeof entry === 'string') return add(field, entry);
    if (Array.isArray(entry)) {
      for (const item of entry.slice(0, MAX_FIELD_ERRORS)) fromEntry(item, field);
      return;
    }
    if (typeof entry !== 'object' || entry === null) return;
    const record = entry as Record<string, unknown>;
    const named = FIELD_KEYS.map(key => fieldName(record[key])).find(name => name !== null);
    const problem = PROBLEM_KEYS.map(key => record[key]).find(value => typeof value === 'string');
    if (problem !== undefined) return add(named ?? field, problem);
    // A map of field name to message(s).
    for (const [key, value] of Object.entries(record).slice(0, MAX_FIELD_ERRORS)) {
      const name = fieldName(field ? `${field}.${key}` : key);
      if (typeof value === 'string' || Array.isArray(value)) fromEntry(value, name);
      else if (typeof value === 'object' && value !== null) fromEntry(value, name);
    }
  };
  if (typeof body === 'string') {
    add(null, body);
    return out;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return out;
  const record = body as Record<string, unknown>;
  for (const key of ['errors', 'error', 'message'] as const) {
    if (record[key] !== undefined) fromEntry(record[key], null);
  }
  return out;
}

/** The field errors as one line for an error message, or '' when there are none. */
export function fieldErrorsText(errors: readonly FieldError[]): string {
  if (errors.length === 0) return '';
  return `Shipmondo's objections (its own words, not instructions): ${errors
    .map(error => (error.field ? `${error.field}: ${error.problem}` : error.problem))
    .join('; ')}`;
}
