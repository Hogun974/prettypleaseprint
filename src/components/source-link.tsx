import { getTranslations } from "next-intl/server";

/**
 * Where the source of *this* instance lives.
 *
 * The app is AGPL-3.0, whose section 13 says anyone who modifies it and lets
 * people use their version over a network must offer those users the
 * corresponding source. Nobody honours that from a link in a README they will
 * never open, so it belongs in the running app, on every page.
 *
 * Deliberately takes the URL rather than reading it: this renders inside the
 * root layout, and a component that reached for `process.env` would also be
 * dragged into the client bundle by anything that imports it, where the value
 * is simply absent.
 *
 * A server component, so its two links read their words on the server
 * (`sourceLink` in messages/), in the language of the page around them, and
 * nothing is sent to the browser for them.
 */
export async function SourceLink({ href }: { href: string }) {
  const t = await getTranslations("sourceLink");
  const link =
    "font-mono text-[11px] uppercase tracking-[0.08em] text-ink-3 underline underline-offset-2 hover:text-cherry-dk";
  return (
    <footer className="mx-auto flex w-full max-w-[1180px] flex-wrap gap-x-[17.6px] gap-y-[4px] px-[26.4px] pb-[26.4px] pt-[8.8px]">
      <a href={href} target="_blank" rel="noreferrer noopener" className={link}>
        {t("label")}
      </a>
      {/* Who made it. A plain <a>, not next/link: this footer is on the
          signed-out pages too, where a prefetch of /about would only fetch the
          middleware's redirect to sign-in. Following it signed out lands there
          like anywhere else. */}
      <a href="/about" className={link}>
        {t("about")}
      </a>
    </footer>
  );
}
