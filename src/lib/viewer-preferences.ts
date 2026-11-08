import "server-only";
import { cache } from "react";

import { currentUser } from "@/lib/authz";
import { db } from "@/lib/db";
import { effectiveSettings, type EffectiveSettings } from "@/lib/settings";
import { resolveTheme, type ThemeChoice } from "@/lib/theme";

/**
 * What the person reading this page chose on /me, and the instance's settings
 * for everyone who did not: the inputs the root layout's theme and
 * next-intl's language (src/i18n/request.ts) hand to their rules.
 *
 * `cache`d for the request, as `currentUser` is: the layout asks for the
 * theme and next-intl for the language, and between them that is one session
 * read, one user row and one settings row, not two of each. A theme costs no
 * query of its own. It is React's per-request cache, not a copy kept between
 * requests, so a save on /me or /admin/settings is in force from the next page
 * — the settings rule ("read per call", src/lib/settings.ts) holds.
 *
 * The two columns are read here rather than put on the session: Better Auth's
 * session carries only the fields it is told about, and these would then be on
 * its JSON endpoints too, for one primary-key lookup saved. The values are
 * the stored text, unchecked; each rule passes over one this build does not
 * have (`resolveLocale`, `resolveTheme`).
 *
 * Nobody signed in — the sign-in page, a reset link — reads as no choice, so
 * those pages are drawn in the instance's default theme.
 */
export const viewerPreferences = cache(
  async (): Promise<{
    preferredLocale: string | null;
    preferredTheme: string | null;
    settings: EffectiveSettings;
  }> => {
    const [user, settings] = await Promise.all([currentUser(), effectiveSettings()]);
    const row = user
      ? await db.user.findUnique({ where: { id: user.id }, select: { preferredLocale: true, preferredTheme: true } })
      : null;
    return { preferredLocale: row?.preferredLocale ?? null, preferredTheme: row?.preferredTheme ?? null, settings };
  },
);

/**
 * The theme this request is drawn in: the value of `data-theme` on <html>,
 * written by the root layout on the server so the first paint is already in
 * it. A theme applied by a script after load would flash the diner first;
 * `auto` is written as it is, and resolved by a media query in CSS, so it
 * needs no script either.
 */
export async function themeForRequest(): Promise<ThemeChoice> {
  const { preferredTheme, settings } = await viewerPreferences();
  return resolveTheme({ preference: preferredTheme, instanceDefault: settings.defaultTheme.value });
}
