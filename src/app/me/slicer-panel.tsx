import { getTranslations } from "next-intl/server";

import { SLICERS, isSlicer, slicerName, type SlicerId } from "@/lib/slicers";
import { Notice } from "@/components/ui";
import { setSlicerAction } from "./actions";

/**
 * The person's own slicer, on /me (#102): "Same as this instance (…)", or one
 * of the slicers the helper has a profile for (src/lib/slicers.ts), each by
 * its own name, and "Another slicer" for one it opens under a profile of a
 * different name.
 *
 * Per person and not only per instance, because the slicer is on each
 * person's own machine, not on the server: the owner may slice in PrusaSlicer
 * at the printer while a member who also prints uses Bambu Studio at home. The
 * instance's default is named in the first option, so choosing "the same"
 * says what that is today — and keeps following it when the owner changes it,
 * which picking that slicer by name would not.
 *
 * Shaped like the language panel beside it, and for its reasons: a plain
 * server-rendered form that works with JavaScript off, no client component and
 * no messages sent to the browser. A stored id this build no longer has shows
 * as "Same as this instance", which is what the person then gets
 * (`resolveSlicer` passes over it).
 *
 * The lead says what the choice does not do. It changes the button's words;
 * which program opens is the helper's to decide, from its own slicer.conf —
 * and somebody who picks OrcaSlicer here and never told their helper is better
 * off being told now than finding out from a PrusaSlicer window.
 */
export async function SlicerPanel({
  preference,
  instanceDefault,
  status,
}: {
  preference: string | null;
  /** The slicer the instance names for anybody who has not chosen. */
  instanceDefault: SlicerId;
  status?: string;
}) {
  const [t, notice] = await Promise.all([getTranslations("me.slicer"), getTranslations("auth.notice")]);
  const current = isSlicer(preference) ? preference : "";
  const named = (id: SlicerId) => slicerName(id) ?? t("other");
  const mono = (chunks: React.ReactNode) => <span className="font-mono">{chunks}</span>;

  return (
    <section
      id="slicer"
      aria-labelledby="slicer-heading"
      className="mt-[35.2px] max-w-[780px] rounded-panel border-[3px] border-ink bg-porcelain p-[22px] shadow-stamp"
    >
      <h2 id="slicer-heading" className="m-0 mb-[6px] font-display text-[22px] text-ink">
        {t("heading")}
      </h2>
      {status === "refused" && (
        <div className="mb-[13.2px]">
          <Notice tone="warn" label={notice("holdOn")}>{t("refused")}</Notice>
        </div>
      )}
      <p className="m-0 mb-[13.2px] text-[15px] leading-[1.5] text-ink-2">{t.rich("lead", { mono })}</p>
      <form action={setSlicerAction} className="flex flex-wrap items-center gap-[13.2px]">
        <select
          name="slicer"
          defaultValue={current}
          aria-labelledby="slicer-heading"
          className="cursor-pointer rounded-card border-[3px] border-ink bg-cream-2 px-[12px] py-[10px] text-[15px] text-ink"
        >
          {/* Mid-sentence, so "another slicer" in lower case. */}
          <option value="">{t("sameAsInstance", { name: slicerName(instanceDefault) ?? t("otherInSentence") })}</option>
          {SLICERS.map((s) => (
            <option key={s.id} value={s.id}>
              {named(s.id)}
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
