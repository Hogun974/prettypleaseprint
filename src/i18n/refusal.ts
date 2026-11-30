/**
 * A refusal from the JSON API, said in the reader's language by a page that
 * called it — the request form, on /upload and "Print again".
 *
 * The API answers in English (`error`), and beside it sends the key of the
 * same sentence in the catalogue and its values (`errorKey`, `errorValues`:
 * `fail` in src/lib/api.ts). The form says the key, from the `problems` groups
 * its screens send it (CLIENT_GROUPS.upload). A refusal without a key, or with
 * one the form was not sent, is shown as the English sentence — what the form
 * did before translation — and so is one whose values do not fit.
 *
 * The server-side counterpart is `say` in ./spoken.ts, for a refusal a server
 * action turns into a toast. Pure, so a suite can call it with any catalogue.
 */
export type Refusal = { error?: unknown; errorKey?: unknown; errorValues?: unknown };

/**
 * The values a refusal sends as sizes, in bytes. The form writes them with
 * `formatBytes` (src/lib/upload-limits.ts) in its reader's units, as it writes
 * its own; in English that is exactly what the API's sentence says.
 */
export const SIZE_VALUES: readonly string[] = ["size", "limit"];

/** One group's translator, as `useTranslations` or `createTranslator` gives it. */
type Speaker = {
  (key: never, values?: never): string;
  has: (key: never) => boolean;
};

/**
 * What to show for a refusal: `speakers` are the translators of the groups
 * under `problems` the page was sent (`upload` for `problems.upload.…`), and
 * `bytes` writes a size the way the page writes one.
 */
export function sayRefusal(
  body: Refusal,
  fallback: string,
  speakers: Record<string, Speaker>,
  bytes: (n: number) => string,
): string {
  const english = typeof body.error === "string" ? body.error : fallback;
  if (typeof body.errorKey !== "string") return english;
  const [root, group, ...rest] = body.errorKey.split(".");
  const key = rest.join(".");
  const speak = root === "problems" && group && Object.hasOwn(speakers, group) ? speakers[group]! : null;
  if (!speak || !key || !speak.has(key as never)) return english;
  const values: Record<string, string | number> = {};
  if (typeof body.errorValues === "object" && body.errorValues !== null) {
    for (const [name, value] of Object.entries(body.errorValues)) {
      if (typeof value === "number" && SIZE_VALUES.includes(name)) values[name] = bytes(value);
      else if (typeof value === "string" || typeof value === "number") values[name] = value;
    }
  }
  try {
    return speak(key as never, values as never);
  } catch {
    return english;
  }
}
