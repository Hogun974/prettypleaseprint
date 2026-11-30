import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";
import { requireUser } from "@/lib/authz";
import { authMethods } from "@/lib/auth-methods";
import { deviceLabel } from "@/lib/device-label";
import { AuthShell, H1, Kicker, Lead } from "@/components/ui";
import { CLIENT_GROUPS } from "@/i18n/client-groups";
import { getClientMessages } from "@/i18n/server";
import { PasskeyPrompt } from "./passkey-prompt";

export const dynamic = "force-dynamic";

export default async function WelcomePage() {
  const user = await requireUser("/welcome");
  // This page exists to offer a passkey. Where they are off there is nothing
  // to offer, and the board is where people are going anyway.
  if (!authMethods().local) redirect("/board");
  const ua = (await headers()).get("user-agent");
  const [t, shell] = await Promise.all([getTranslations("welcome"), getTranslations("authShell")]);

  return (
    <AuthShell sign={shell("sign")}>
      <Kicker>{t("kicker")}</Kicker>
      <H1>{t("title", { name: user.name.split(" ")[0]! })}</H1>
      <Lead>{t("lead")}</Lead>
      {/* The passkey's name stays English: it is stored, and shown back as
          written (src/lib/device-label.ts). */}
      <NextIntlClientProvider messages={await getClientMessages(CLIENT_GROUPS.welcome)} timeZone="UTC">
        <PasskeyPrompt deviceHint={deviceLabel(ua)} />
      </NextIntlClientProvider>
    </AuthShell>
  );
}
