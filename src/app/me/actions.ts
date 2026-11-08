"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";

import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { requireAdmin, requireUser } from "@/lib/authz";
import { requireFreshAuth } from "@/lib/reauth";
import { record } from "@/lib/audit";
import { OIDC_PROVIDER_ID, authMethods, oidcConfig } from "@/lib/auth-methods";
import { offeredLocales } from "@/i18n/catalogue";
import { isSlicer } from "@/lib/slicers";
import { isThemeChoice } from "@/lib/theme";

/**
 * Your own language, from the picker on /me: a code from messages/, or empty
 * for "Follow my browser", stored as null.
 *
 * Yours only: the id comes from the session, never from the form. And only a
 * language this build offers — the same `offeredLocales` the picker lists — so
 * a value the page never offered is refused whole, nothing saved, rather than
 * stored to be passed over on every request after. That is a crafted request,
 * or a page left open across an upgrade that removed the language; either way
 * the page says nothing changed.
 *
 * Not on the audit trail, unlike switching emails off: it changes how pages
 * read to the one person who chose it, and nothing about who can do what or
 * where their data goes.
 */
export async function setLanguageAction(formData: FormData): Promise<void> {
  const user = await requireUser("/me");
  const value = formData.get("locale");
  if (typeof value !== "string" || (value !== "" && !offeredLocales().includes(value))) {
    redirect("/me?language=refused#language");
  }
  await db.user.update({ where: { id: user.id }, data: { preferredLocale: value === "" ? null : value } });
  revalidatePath("/me");
  // Back to the picker, which the next render reads in the language just
  // chosen — that is the confirmation.
  redirect("/me#language");
}

/**
 * Your own slicer, from the picker on /me (#102): an id from
 * src/lib/slicers.ts, or empty for "Same as this instance", stored as null.
 *
 * Held to the language's rules, for the same reasons. Yours only: the id
 * comes from the session, never from the form. Only a slicer on the list —
 * trimmed, as the settings page trims, but not case-folded, as the helper
 * reads its profile — so a value the page
 * never offered is refused whole and nothing is saved. PrusaSlicer is stored
 * when it is picked, unlike on the settings page: here it means "PrusaSlicer,
 * whatever the instance's default becomes", which null would not.
 *
 * Not on the audit trail and no fresh sign-in: it changes the words on one
 * person's own buttons, and nothing about who can do what, what the server
 * fetches, or where anybody's data goes.
 */
export async function setSlicerAction(formData: FormData): Promise<void> {
  const user = await requireUser("/me");
  const raw = formData.get("slicer");
  const value = typeof raw === "string" ? raw.trim() : raw;
  if (typeof value !== "string" || (value !== "" && !isSlicer(value))) {
    redirect("/me?slicer=refused#slicer");
  }
  await db.user.update({ where: { id: user.id }, data: { preferredSlicer: value === "" ? null : value } });
  revalidatePath("/me");
  // Back to the picker, which opens on what was just chosen.
  redirect("/me#slicer");
}

/**
 * Your own theme, from the picker on /me (#105): a theme's id, `auto` for
 * "follow the system", or empty for the instance's default, stored as null.
 *
 * The language's rules, for the language's reasons: yours only, the id from
 * the session and never from the form; a value the picker does not offer is
 * refused whole, nothing saved; and not on the audit trail, nor behind a
 * fresh sign-in, because it changes how pages look to the one person who
 * chose it and nothing about who can do what.
 *
 * The theme is written on <html> by the root layout, so every page changes,
 * not only this one: the whole cache is revalidated, not just /me, or a page
 * the browser already holds would come back in the old theme.
 */
export async function setThemeAction(formData: FormData): Promise<void> {
  const user = await requireUser("/me");
  const value = formData.get("theme");
  if (typeof value !== "string" || (value !== "" && !isThemeChoice(value))) {
    redirect("/me?theme=refused#theme");
  }
  await db.user.update({ where: { id: user.id }, data: { preferredTheme: value === "" ? null : value } });
  revalidatePath("/", "layout");
  redirect("/me#theme");
}

/**
 * Connect the single sign-on provider to the printer owner's account.
 *
 * The owner is never linked implicitly (`linkRule` in src/lib/auth.ts), so
 * this is the one way the provider comes to open their account: on purpose,
 * from a fresh sign-in, through Better Auth's `/link-social` — which then asks
 * the provider for a fresh login and attaches only an identity whose verified
 * address is the owner's own. The gate in `hooks.before` holds for a direct
 * request as well; this is the button.
 */
export async function connectSsoAction(): Promise<void> {
  await requireAdmin();
  if (!oidcConfig()) redirect("/me");
  await requireFreshAuth("/me");
  let url: string;
  try {
    const res = await auth.api.linkSocialAccount({
      headers: await headers(),
      body: {
        provider: OIDC_PROVIDER_ID,
        callbackURL: "/me?sso=connected",
        errorCallbackURL: "/me?sso=failed",
        disableRedirect: true,
      },
    });
    url = res.url;
  } catch (error) {
    // Refused before the provider is reached — it cannot be read just now
    // (503), or the gate said no (already connected, the session aged out
    // between the check above and this). Said on /me, not as an error page.
    console.error("connecting single sign-on did not start", error);
    redirect("/me?sso=unavailable");
  }
  redirect(url);
}

/**
 * Disconnect it again. Not where passwords are off: it would be the owner's
 * only way in, and taking it away from this page would lock them out.
 */
export async function disconnectSsoAction(): Promise<void> {
  const admin = await requireAdmin();
  await requireFreshAuth("/me");
  if (!authMethods().local) redirect("/me?sso=kept");
  const { count } = await db.account.deleteMany({ where: { userId: admin.id, providerId: OIDC_PROVIDER_ID } });
  if (count > 0) {
    await record({
      action: "auth.sso_unlinked",
      actor: admin,
      subject: admin.email,
      detail: { provider: oidcConfig()?.issuer ?? null, role: "admin" },
    });
  }
  revalidatePath("/me");
  redirect("/me?sso=disconnected");
}
