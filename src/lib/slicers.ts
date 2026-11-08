/**
 * The slicers the ticket's "Open in …" button can name (#102), and which one
 * it names for a given person.
 *
 * The list is the helper's, not the app's. What opens on a person's machine is
 * decided there, by `PPP_SLICER_PROFILE` in their `slicer.conf`
 * (scripts/prusa-open.sh), because only that machine knows where its slicer is
 * installed. So these are exactly the helper's profiles, under its ids and its
 * display names, and the app never claims a slicer the helper cannot open:
 *
 *   prusa    PrusaSlicer — the default, the only one the helper finds by itself
 *   orca     OrcaSlicer
 *   elegoo   ElegooSlicer, an OrcaSlicer derivative (tested on Windows 11)
 *   bambu    Bambu Studio
 *   cura     UltiMaker Cura
 *   other    any other slicer the helper is pointed at with PPP_SLICER or
 *            PPP_SLICER_PATH under one of the profiles above — SuperSlicer
 *            under `prusa`, a vendor's Orca build under `orca`. The button
 *            then says "your slicer" rather than name the wrong one. It is not
 *            a helper profile, and the helper still refuses `other`.
 *
 * Unlike the languages, which are the files in messages/, this is a list in
 * code, and on purpose: a slicer is only worth naming here once the helper has
 * a profile for it, and that is a change to scripts/prusa-open.sh in the same
 * repository — so the two lists move together, in one commit, and a slicer
 * the helper has never heard of cannot reach the button.
 *
 * Only the words follow the choice. The link is `ppp://slice/<id>?t=<token>`
 * whichever slicer is named — the helper reads the id and the credential from
 * it and nothing else (its "parse the link" section). A slicer in the link
 * would either be ignored by every helper installed so far or, if a helper
 * obeyed it, let any page that can write a link pick which program runs on
 * the reader's machine, with no path to it for any profile but the one
 * configured there. The label is the only thing the server needs to know.
 *
 * Pure, like src/i18n/locales.ts, so the suites and the screenshot script can
 * import it without the request machinery. The request side — reading the
 * person's choice and the instance's — is `slicerFor` in
 * src/components/open-in-slicer.tsx.
 */

export const SLICERS = [
  { id: "prusa", name: "PrusaSlicer" },
  { id: "orca", name: "OrcaSlicer" },
  { id: "elegoo", name: "ElegooSlicer" },
  { id: "bambu", name: "Bambu Studio" },
  { id: "cura", name: "UltiMaker Cura" },
  // No name: the button says "your slicer".
  { id: "other", name: null },
] as const;

export type SlicerId = (typeof SLICERS)[number]["id"];

export const SLICER_IDS: readonly SlicerId[] = SLICERS.map((s) => s.id);

/** What the button named before there was a choice, and still names by default. */
export const DEFAULT_SLICER: SlicerId = "prusa";

/**
 * An id from the list, as written — no case folding, since the helper's
 * PPP_SLICER_PROFILE is case-sensitive and `Orca` is refused there. Surrounding
 * whitespace is the caller's to trim, and every way in does (DEFAULT_SLICER,
 * the settings form, /me), as DEFAULT_LOCALE and the settings form's other
 * fields are trimmed: a space can never be part of an id, and refusing
 * ` orca` over it would only be unkind.
 */
export function isSlicer(value: unknown): value is SlicerId {
  return typeof value === "string" && (SLICER_IDS as readonly string[]).includes(value);
}

/** The display name, or null for `other`. */
export function slicerName(id: SlicerId): string | null {
  return SLICERS.find((s) => s.id === id)!.name;
}

/**
 * Which slicer the button names: the person's own choice on /me, then the
 * instance's default (DEFAULT_SLICER, else /admin/settings), then
 * PrusaSlicer — the same order as the language, for the same reason: the
 * person chose for themselves, the instance for everyone who did not.
 *
 * The person's value comes straight from their row, so it is checked here: one
 * no version of this list has (a hand-edited row, a later version's slicer
 * after a rollback) is passed over as "no choice", never shown as a name the
 * helper has no profile for. The instance's has already been checked on its way
 * out of src/lib/settings.ts.
 */
export function resolveSlicer(sources: { preference: unknown; instanceDefault: SlicerId | null }): SlicerId {
  return isSlicer(sources.preference) ? sources.preference : (sources.instanceDefault ?? DEFAULT_SLICER);
}

/**
 * What the ticket calls the slicer: its name, or "your slicer". English, with
 * the rest of the ticket page, which has not moved onto the catalogue yet
 * (docs/i18n.md) — a French button on an English ticket would be the one
 * French phrase on the screen. The names themselves are the products' own and
 * are the same in every language.
 */
export function slicerWords(id: SlicerId): string {
  return slicerName(id) ?? "your slicer";
}

/** The button's label: "Open in PrusaSlicer", "Open in your slicer". */
export function openInLabel(id: SlicerId): string {
  return `Open in ${slicerWords(id)}`;
}
