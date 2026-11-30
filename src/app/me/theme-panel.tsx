import { getTranslations } from "next-intl/server";

import { THEME_CHOICES, THEME_KEY, isThemeChoice, resolveTheme } from "@/lib/theme";
import { viewerPreferences } from "@/lib/viewer-preferences";
import { Notice } from "@/components/ui";
import { setThemeAction } from "./actions";

/**
 * The person's own theme, on /me (#105): the instance's default, named, or
 * one of the themes, or "follow the system" (`auto`).
 *
 * Built as the language panel beside it is: a plain server-rendered form, so
 * it works with JavaScript off, and no client component, so no messages go to
 * the browser for it. The choice reaches the page through the root layout's
 * `data-theme`, written on the server: the page that comes back after a save
 * is drawn in the new theme from its first paint, and that is the
 * confirmation.
 *
 * The empty option names what the instance serves today rather than saying
 * "default", so nobody has to guess what leaving it means. The select opens
 * on what is stored; a stored value this build has no theme for shows as the
 * empty option, which is what the person is then getting (`resolveTheme`
 * passes over it).
 */
export async function ThemePanel({ status }: { status?: string }) {
  const [t, themes, notice, { preferredTheme, settings }] = await Promise.all([
    getTranslations("me.theme"),
    getTranslations("themes"),
    getTranslations("auth.notice"),
    viewerPreferences(),
  ]);
  const current = isThemeChoice(preferredTheme) ? preferredTheme : "";
  const house = resolveTheme({ preference: null, instanceDefault: settings.defaultTheme.value });

  return (
    <section
      id="theme"
      aria-labelledby="theme-heading"
      className="mt-[35.2px] max-w-[780px] rounded-panel border-[3px] border-ink bg-porcelain p-[22px] shadow-stamp"
    >
      <h2 id="theme-heading" className="m-0 mb-[6px] font-display text-[22px] text-ink">
        {t("heading")}
      </h2>
      {status === "refused" && (
        <div className="mb-[13.2px]">
          <Notice tone="warn" label={notice("holdOn")}>{t("refused")}</Notice>
        </div>
      )}
      <p className="m-0 mb-[13.2px] text-[15px] leading-[1.5] text-ink-2">{t("lead")}</p>
      <form action={setThemeAction} className="flex flex-wrap items-center gap-[13.2px]">
        <select
          name="theme"
          defaultValue={current}
          aria-labelledby="theme-heading"
          className="cursor-pointer rounded-card border-[3px] border-ink bg-cream-2 px-[12px] py-[10px] text-[15px] text-ink"
        >
          <option value="">{t("house", { name: themes(THEME_KEY[house]) })}</option>
          {/* The diner is a choice like the others here, unlike on the
              settings page: somebody whose instance is after hours by
              default may want the day. */}
          {THEME_CHOICES.map((id) => (
            <option key={id} value={id}>
              {themes(THEME_KEY[id])}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className="stamp cursor-pointer rounded-chip border-[3px] border-ink bg-porcelain px-[20px] py-[11px] text-[15px] font-semibold text-ink hover:bg-cream-2"
        >
          {t("save")}
        </button>
      </form>
    </section>
  );
}
