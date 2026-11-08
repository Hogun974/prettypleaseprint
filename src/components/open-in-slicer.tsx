import { getTranslations } from "next-intl/server";

import { db } from "@/lib/db";
import { storyRef } from "@/lib/scope";
import { instanceSlicer } from "@/lib/settings";
import { mintSlicerToken } from "@/lib/slicer-token";
import { resolveSlicer, slicerName, type SlicerId } from "@/lib/slicers";

/**
 * The slicer the button names for this person (#102): their choice on /me,
 * then the instance's default, then PrusaSlicer (`resolveSlicer`).
 *
 * Read by the ticket page rather than inside the button, because the note
 * under a model too big to preview names the button too, and both should say
 * the same thing from one read. One more column of the viewer's row and the
 * settings row's primary-key lookup, read side by side; nothing is kept
 * between requests, so a choice made on /me is on the next ticket opened.
 */
export async function slicerFor(userId: string): Promise<SlicerId> {
  const [row, instanceDefault] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { preferredSlicer: true } }),
    instanceSlicer(),
  ]);
  return resolveSlicer({ preference: row?.preferredSlicer, instanceDefault });
}

/**
 * The slicer this opens, by its own name in every language. The 3D viewer's
 * notice on a model too large to preview names this control, so the ticket
 * page hands it the same name (src/components/model-too-large.tsx).
 */
export const SLICER_NAME = "PrusaSlicer";

/**
 * "Open in PrusaSlicer" — a link to the `ppp://` scheme a helper on the
 * viewer's own machine handles.
 *
 * Named for the slicer this viewer uses (`slicerFor`): "Open in OrcaSlicer",
 * or "Open in your slicer" for one the list has no name for. Only the words
 * change. The link, and the credential in it, are the same whichever slicer is
 * named, because the helper on the machine decides what opens, from its own
 * `slicer.conf` — see src/lib/slicers.ts for why the choice is not in the
 * link. A label naming ElegooSlicer while PrusaSlicer opened would be wrong
 * but harmless, and the panel on /me says which setting decides what opens.
 *
 * With PrusaSlicer — everybody, until somebody chooses — what is displayed is
 * unchanged, and this button's server markup is identical to what it was
 * before there was a choice: each changed text is one string, so React writes
 * no separator comment into it. (The page as a whole is not byte for byte the
 * same: the client model viewer's new label prop is in its RSC payload.)
 *
 * Why a bare `<a>` to a custom scheme rather than a download, a signed URL, or
 * PrusaSlicer's own `prusaslicer://open?file=` deep link:
 *
 *   - `prusaslicer://` only downloads from a hardcoded allowlist
 *     (printables.com, thingiverse.com, cults3d.com) and there is no setting
 *     to add to it — a self-hosted instance can never be on that list. See
 *     docs/prusaslicer.md.
 *   - So the file is fetched by a small helper the printer owner installs
 *     once (`scripts/prusa-open.sh`), which hands PrusaSlicer a *local* path.
 *     A local file has no domain to check, so the allowlist never applies —
 *     that is the design, not a loophole.
 *
 * This link therefore adds nothing to the server and needs no client bundle:
 * clicking it invokes the OS protocol handler, which is not a fetch, so the
 * CSP does not govern it and there is no JavaScript here. On a machine with no
 * helper installed the click simply does nothing — the copy says as much, and
 * links to the one-time setup.
 *
 * The link carries the ticket id **and a short-lived credential minted for the
 * person reading this page**. It used to carry only the id, with a bearer token
 * pasted once into the helper's config — but that token was the session token,
 * so shortening sessions to twenty idle minutes stopped it working and the
 * helper started answering `HTTP 401`. Putting the credential in the link
 * rather than on disk fixes that and retires a thirty-day, full-authority
 * secret in a file at the same time. See `src/lib/slicer-token.ts`.
 *
 * Minted per render, so it is as fresh as the page. It is good for half an
 * hour, for this model only, and it authorises nothing on its own — the route
 * re-checks the account and re-applies `storyScope`.
 *
 * `DownloadModel` sits beside this rather than inside it: the same bytes with
 * no helper at all, for the printer owner who is not at the machine with the
 * slicer on it. Putting it behind this disclosure would have hidden the plain
 * answer behind the clever one.
 *
 * Its words are `slicer` in messages/, with the slicer's name put in rather
 * than translated: it is a product's name. The helper itself, and everything
 * it prints, stays English (docs/i18n.md).
 */
export async function OpenInSlicer({
  storyId,
  userId,
  slicer,
}: {
  storyId: number;
  /** Who the link credential is minted for. */
  userId: string;
  /** Which slicer the words name — `slicerFor(userId)`. */
  slicer: SlicerId;
}) {
  const token = mintSlicerToken(userId, storyId);
  const t = await getTranslations("slicer");
  // The slicer by its name, or "your slicer" for one the list does not have.
  const words = slicerName(slicer) ?? t("yourSlicer");

  return (
    <details className="group mt-[13.2px]">
      <summary className="stamp inline-flex cursor-pointer list-none items-center gap-[8px] rounded-chip border-[3px] border-ink bg-porcelain px-[15px] py-[8px] text-[14px] font-bold text-ink hover:bg-sun">
        {/* An unadorned wedge, not a brand mark — nothing here claims to be Prusa's. */}
        <span aria-hidden className="font-mono text-[15px] leading-none">▸</span>
        {t("openIn", { slicer: words })}
      </summary>

      <div className="mt-[8.8px] rounded-card border-[3px] border-ink bg-cream-2 p-[13.2px]">
        <a
          href={`ppp://slice/${storyId}?t=${token}`}
          className="stamp inline-block cursor-pointer rounded-chip border-[3px] border-ink bg-cherry-dk px-[18px] py-[8px] text-[14px] font-bold text-cream hover:bg-cherry"
        >
          {t("send", { ref: storyRef(storyId) })}
        </a>
        <p className="m-0 mt-[8.8px] font-mono text-[11px] leading-[1.5] text-ink-2">
          {t.rich("help", {
            slicer: words,
            strong: (chunks) => <strong>{chunks}</strong>,
            setup: (chunks) => (
              <a
                href="https://github.com/danileau/prettypleaseprint/blob/main/docs/prusaslicer.md"
                target="_blank"
                rel="noreferrer noopener"
                className="underline underline-offset-2 hover:text-cherry-dk"
              >
                {chunks}
              </a>
            ),
          })}
        </p>
      </div>
    </details>
  );
}
