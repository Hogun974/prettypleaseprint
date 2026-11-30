import Link from "next/link";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";

import { authMethods, oidcConfig } from "@/lib/auth-methods";
import { readResetToken } from "@/lib/password-reset";
import { AuthShell, H1, Kicker, Lead, Notice } from "@/components/ui";
import { SetPasswordForm } from "./set-password-form";
import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { getClientMessages } from "@/i18n/server";

export const dynamic = "force-dynamic";

/**
 * Where a set-password link lands.
 *
 * Reachable without a session on purpose — the whole point is that somebody
 * who cannot get in can get back in. It is not an authenticated surface and
 * grants nothing on its own: the token is checked here only to decide what to
 * render, and checked again for real when the form is submitted.
 */
export default async function SetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;
  const shell = await getTranslations("authShell");

  // Passwords are off for this deployment, so there is none to set — and the
  // endpoint this form posts to refuses. Say so, rather than take a password
  // from somebody and then fail to save it.
  if (!authMethods().local) {
    const t = await getTranslations("setPassword.ssoOnly");
    const waysIn = await getTranslations("waysIn");
    return (
      <AuthShell sign={shell("sign")}>
        <Kicker>{t("kicker")}</Kicker>
        <H1>{t("title")}</H1>
        <Lead>{t("lead", { name: oidcConfig()?.name ?? waysIn("sso.defaultName") })}</Lead>
        <Link
          href="/signin"
          className="font-bold text-[15px] text-cherry-dk underline underline-offset-2 hover:text-cherry"
        >
          {t("toSignin")}
        </Link>
      </AuthShell>
    );
  }

  const resolved = token ? await readResetToken(token) : null;
  const [t, auth] = await Promise.all([getTranslations("setPassword"), getTranslations("auth")]);

  if (!resolved) {
    return (
      <AuthShell sign={shell("sign")}>
        <Kicker>{t("kicker")}</Kicker>
        <H1>{t("spentTitle")}</H1>
        <Lead>{t("spentBody")}</Lead>
        <Link
          href="/signin"
          className="font-bold text-[15px] text-cherry-dk underline underline-offset-2 hover:text-cherry"
        >
          {auth("goSignIn")}
        </Link>
      </AuthShell>
    );
  }

  const { user } = resolved;
  const needsUsername = !user.username;

  return (
    <AuthShell sign={shell("sign")}>
      <Kicker>{t("kicker")}</Kicker>
      <H1>
        {needsUsername ? t("titleSetUp") : t("titlePick", { name: user.name.split(" ")[0]! })}
      </H1>
      <Lead>{needsUsername ? t("leadSetUp") : t("leadPick")}</Lead>

      {/* Its refusals come back from the `setPassword` action already in the
          reader's language (src/lib/auth-refusals.ts). */}
      <NextIntlClientProvider messages={await getClientMessages(CLIENT_GROUPS.setPassword)} timeZone="UTC">
        <SetPasswordForm token={token!} needsUsername={needsUsername} />
      </NextIntlClientProvider>

      <div className="mt-[22px]">
        <Notice label={auth("notice.note")}>{t("notice")}</Notice>
      </div>
    </AuthShell>
  );
}
