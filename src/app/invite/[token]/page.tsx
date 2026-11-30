import Link from "next/link";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { checkInviteToken } from "@/lib/invites";
import { AuthShell, H1, Kicker, Lead, Notice } from "@/components/ui";
import { ClaimForm } from "./claim-form";
import { authMethods, oidcConfig } from "@/lib/auth-methods";
import { OrRule, SsoButton } from "@/components/sso-button";
import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { getClientMessages } from "@/i18n/server";

export const dynamic = "force-dynamic";

export default async function InvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const check = await checkInviteToken(decodeURIComponent(token));
  const [t, auth, shell] = await Promise.all([
    getTranslations("invite"),
    getTranslations("auth"),
    getTranslations("authShell"),
  ]);

  if (!check.ok) {
    // `check.reason` is one of `InviteRejection`, each with a title and a body
    // under `invite.rejected` — the typecheck holds the two lists together.
    return (
      <AuthShell sign={shell("sign")}>
        <Kicker>{t("kicker")}</Kicker>
        <H1>{t(`rejected.${check.reason}.title`)}</H1>
        <Lead>{t(`rejected.${check.reason}.body`)}</Lead>
        <Link
          href="/signin"
          className="font-bold text-[15px] text-cherry-dk underline underline-offset-2 hover:text-cherry"
        >
          {auth("goSignIn")}
        </Link>
      </AuthShell>
    );
  }

  const waysIn = await getTranslations("waysIn");
  const methods = authMethods();
  const sso = oidcConfig();
  const ssoName = sso ? (sso.name ?? waysIn("sso.defaultName")) : null;

  const inviter = await db.user.findUnique({
    where: { id: check.invite.invitedById },
    select: { name: true },
  });

  return (
    <AuthShell sign={shell("sign")}>
      <Kicker>{t("kicker")}</Kicker>
      <H1>{t("title", { name: inviter?.name ?? t("someone") })}</H1>
      <Lead>
        {t.rich("intro", { mono: (chunks) => <span className="font-mono">{chunks}</span> })}{" "}
        {methods.local
          ? t("leadLocal")
          : t("leadSso", { name: ssoName ?? waysIn("sso.defaultName") })}
      </Lead>

      {/* One provider for the screen's client components: the single sign-on
          button and the registration form (CLIENT_GROUPS.invite). */}
      <NextIntlClientProvider messages={await getClientMessages(CLIENT_GROUPS.invite)} timeZone="UTC">
        {/* The invitation is for an address, and the provider vouches for one.
            Signing in with it as {email} opens the account with nothing to
            choose — see `mayProvision` for why that needs no link of its own. */}
        {ssoName && (
          <div className="mb-[22px] flex flex-col gap-[22px]">
            <div>
              <SsoButton label={t("withSso", { name: ssoName })} next="/board" />
              <p className="m-0 mt-[8.8px] text-[13.5px] leading-[1.5] text-ink-2">
                {t.rich("ssoFor", {
                  email: check.invite.email,
                  strong: (chunks) => <strong>{chunks}</strong>,
                })}
              </p>
            </div>
            {methods.local && <OrRule />}
          </div>
        )}

        {methods.local && (
          <>
            <ClaimForm
              token={decodeURIComponent(token)}
              email={check.invite.email}
              suggestedName={check.invite.name ?? ""}
            />

            <div className="mt-[22px]">
              <Notice label={auth("notice.note")}>{t("notice")}</Notice>
            </div>
          </>
        )}
      </NextIntlClientProvider>
    </AuthShell>
  );
}
