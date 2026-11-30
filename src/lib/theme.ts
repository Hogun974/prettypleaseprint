/**
 * Themes (#105): the list of them, and the rule for which one a page is drawn
 * in.
 *
 * A theme is a set of colour tokens and nothing more. The diner's are the
 * `@theme` blocks in src/app/globals.css; every other theme is a file in
 * src/app/themes/ that redefines some of them under its own `data-theme`
 * value, and the root layout writes that value on <html>. Components never
 * ask which theme they are in — "Signs and the counter" in globals.css is how
 * the colour rule survives a dark counter without them knowing.
 *
 * This is the one list. A theme added here and not in CSS draws as the diner
 * — `npm run check:contrast` refuses that — and one in CSS but not here can
 * never be chosen. Its name is in messages/*.json under `themes`, keyed by
 * `THEME_KEY`; check:contrast fails a choice with no name in English, which
 * the pickers would otherwise show as its key.
 *
 * Pure, with no `server-only`: the suites and check:contrast import it. The
 * request side — whose preference, which instance default — is
 * src/lib/viewer-preferences.ts.
 */

export const THEMES = [
  {
    id: "diner",
    name: "Diner",
    description: "Cream counter, enamel signs, the lights on.",
  },
  {
    id: "after-hours",
    name: "Diner after hours",
    description: "The same diner at night: a dark counter, the neon still lit.",
  },
  // Fork only: see-through panels over a colourful room (src/app/themes/glass.css).
  {
    id: "glass",
    name: "Glass",
    description: "See-through liquid glass over a bright, colourful room.",
  },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];

/**
 * What a person or an instance can choose: a theme, or `auto`, which follows
 * the system's light or dark setting — the diner by day, after hours by
 * night. `auto` is resolved by the browser (a media query in
 * src/app/themes/after-hours.css), not here: the server never learns the
 * system's setting, and it can change while the page is open. Written as
 * `data-theme="auto"`, it is still decided before the first paint.
 */
export type ThemeChoice = ThemeId | "auto";

export const THEME_CHOICES: readonly ThemeChoice[] = [...THEMES.map((t) => t.id), "auto"];

/** Where everyone starts, and what nothing chosen anywhere means. */
export const BUILT_IN_THEME = "diner" satisfies ThemeId;

/**
 * Each choice's key in the `themes` message group, where the names a person
 * picks from are translated. `name` above is the English one, for the docs
 * and the scripts; a message key cannot hold a hyphen as an id can.
 */
export const THEME_KEY = {
  diner: "diner",
  "after-hours": "afterHours",
  glass: "glass",
  auto: "auto",
} as const satisfies Record<ThemeChoice, string>;

export function isThemeChoice(value: unknown): value is ThemeChoice {
  return typeof value === "string" && (THEME_CHOICES as readonly string[]).includes(value);
}

/**
 * Which theme: the person's own choice, then the instance's default, then
 * the diner — in that order, and decided here and nowhere else.
 *
 * Pure, so the order can be held to without a request. A value that is not a
 * theme this build has — one since removed, a row edited by hand — is passed
 * over for the next one down, rather than drawing a page in no palette: a
 * stale choice only decides how pages look to whoever made it, so it is not
 * worth an error, and the next save of the form replaces it.
 */
export function resolveTheme(sources: { preference: unknown; instanceDefault: unknown }): ThemeChoice {
  if (isThemeChoice(sources.preference)) return sources.preference;
  if (isThemeChoice(sources.instanceDefault)) return sources.instanceDefault;
  return BUILT_IN_THEME;
}
