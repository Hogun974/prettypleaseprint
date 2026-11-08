import { headers } from "next/headers";
import { getRequestConfig } from "next-intl/server";

import { viewerPreferences } from "@/lib/viewer-preferences";
import { catalogueFor, offeredLocales, pageMessageHandling } from "./catalogue";
import { resolveLocale } from "./locales";

/**
 * next-intl's per-request configuration: which language, and its messages.
 *
 * Found by the plugin in next.config.ts. There is no locale in the URL and no
 * next-intl middleware — every link, redirect and `next=` parameter in the app
 * stays exactly what it was — so the language is decided here, for each
 * request, by the one function that knows the order of preference
 * (`resolveLocale`, ./locales.ts): the person's choice, their browser's, the
 * instance's, English. The root layout's `<html lang>`, every
 * `getTranslations`, and next-intl's date, number and plural formatting all
 * read the locale returned here, so they cannot disagree.
 *
 * The person's choice and the instance's default come from
 * `viewerPreferences` (src/lib/viewer-preferences.ts): the page's own session
 * (`currentUser` is cached for the request, so this and the page's
 * `requireUser` are one session read), one read of the person's row and the
 * settings row's primary-key lookup, read beside the session rather than after
 * it. The root layout's theme reads the same, cached for the request, so the
 * language and the theme between them cost those reads once. The settings are
 * read per request like every setting, so a change on /admin/settings applies
 * to the next page.
 *
 * A message that fails to format shows English, never its key
 * (`pageMessageHandling`, ./catalogue.ts) — and a translated one that cannot
 * be formatted at all was already replaced by English when the catalogue was
 * loaded, so it is formatted with the page's values like any other English.
 *
 * Reading `headers()` makes the root layout dynamic. Every page already was:
 * middleware.ts mints a CSP nonce per request, and Next stamps it onto its own
 * inline scripts, which no static page could carry.
 */
export default getRequestConfig(async () => {
  const [{ preferredLocale, settings }, requestHeaders] = await Promise.all([viewerPreferences(), headers()]);
  const chosen = resolveLocale({
    preference: preferredLocale,
    acceptLanguage: requestHeaders.get("accept-language"),
    instanceDefault: settings.defaultLocale.value,
    offered: offeredLocales(),
  });
  // The locale the catalogue turned out to be, not the one asked for: if a
  // file fails to load, the page is English and must say so in `lang`.
  const { locale, messages } = await catalogueFor(chosen);
  return { locale, messages, ...pageMessageHandling };
});
