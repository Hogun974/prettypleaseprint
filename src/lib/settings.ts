import { z } from "zod";

import { offeredLocales, warnOnce } from "@/i18n/catalogue";
import { SOURCE_LOCALE, type Locale } from "@/i18n/locales";
import { db } from "@/lib/db";
import { IMPORT_SOURCES, enabledSources, type ImportSource } from "@/lib/import-source";
import { DEFAULT_SLICER, SLICER_IDS, isSlicer, type SlicerId } from "@/lib/slicers";
import { BUILT_IN_THEME, THEME_CHOICES, isThemeChoice, type ThemeChoice } from "@/lib/theme";

/**
 * The instance's settings: what the owner can change on /admin/settings, and
 * the one place that decides what each of them currently is (#104).
 *
 * Three sources, in this order, for every field:
 *
 *   env      the environment variable is set. It wins, and the page shows the
 *            field locked, "set by X" — nobody's existing `.env` changes
 *            meaning, and an operator can still pin a value from outside.
 *   db       the owner saved one, in the single `instanceSettings` row.
 *   default  neither — and the default is exactly what the app did before
 *            this page existed.
 *
 * What "set" means is per variable, and is decided by what the variable meant
 * before this page existed — the principle being that no `.env` changes
 * meaning:
 *
 *   IMPORT_SOURCES   set if present at all. `IMPORT_SOURCES=""` meant "off"
 *                    and nobody inside the app could change that, so it still
 *                    pins importing off.
 *   MAIL_FROM        set if present at all, for the same reason: whatever it
 *                    said was sent, even an empty string. Where it is a bare
 *                    address the owner may add a name (see below).
 *   PASSKEY_RP_NAME  set if present and not the empty string. The passkey
 *                    plugin treated `""` as "no name given" and used the
 *                    default, which is what an unset variable means here too.
 *   DEFAULT_LOCALE   set if present and not blank, as it was read before this
 *                    page had a field for it (`DEFAULT_LOCALE=""` meant no
 *                    default). Set, it wins even when it names a language the
 *                    build has no file for: it is then ignored, with one line
 *                    in the log, and the field stays locked — English applies,
 *                    as it did, rather than a row the page could not show as
 *                    in force.
 *   DEFAULT_SLICER   new with its field (#102), and read the way DEFAULT_LOCALE
 *                    is, so the two variables behave alike: set if present
 *                    and not blank; set to an id src/lib/slicers.ts does not
 *                    have, it is ignored with one line in the log and still
 *                    locks the field — PrusaSlicer applies, what the button
 *                    said before there was a choice. Trimmed, as
 *                    DEFAULT_LOCALE is, but not case-folded: the helper's
 *                    PPP_SLICER_PROFILE is case-sensitive, and `Orca` is not
 *                    quietly read as `orca` here when the helper would refuse
 *                    it there.
 *   DEFAULT_THEME    the same rule as DEFAULT_LOCALE, for the same reason —
 *                    and, as that one is canonicalised, read without regard
 *                    to case —
 *                    every field on this page can be pinned from outside, so
 *                    an operator who keeps instances alike keeps doing it in
 *                    one file. Set to a theme this build does not have, it is
 *                    ignored with one line in the log and still locks the
 *                    field: the diner applies, not a row the page would show
 *                    as overridden. There was no variable before this one, so
 *                    no `.env` changes meaning by it.
 *
 * Read per call, from the database, with no cache in between: a save applies
 * on the very next request without a restart, and there is no second copy to
 * fall out of step. It is one primary-key lookup.
 *
 * A stored value is validated again on the way out, with the same schema the
 * form is held to. The form is not the only way a row can be written — a
 * restored backup, a hand-edited row, a later version's value after a rollback
 * — and the mail display name goes into a header, so "it was checked when it
 * was saved" is not enough. An invalid stored value is ignored (the default
 * applies) and said so in the log.
 *
 * Not `server-only`, unlike most of `src/lib`: `email.ts` reads the sender
 * from here, and the suites import `email.ts` in process. Nothing in here is a
 * secret, and the database client is already importable from scripts.
 */

export const SETTINGS_ID = "instance";

export const DEFAULT_PRODUCT_NAME = "Pretty Please Print";
/** What mail was sent as before MAIL_FROM existed in an `.env`, exactly. */
const DEFAULT_SENDER = "Pretty Please Print <printer@example.org>";
const DEFAULT_MAIL_ADDRESS = "printer@example.org";

/**
 * Characters a display name may not hold. Line breaks (C0, C1, U+2028/9)
 * would start a mail header of somebody else's choosing; `"` `\` end or escape
 * a quoted name and `<` `>` open an address. Format characters (`\p{Cf}`) —
 * bidi overrides, zero-width joiners and spaces, the byte-order mark — let a
 * name read differently from what it is, which is exactly what a sender name
 * and an authenticator's label must not do. The Hangul fillers (U+115F,
 * U+1160, U+3164, U+FFA0) are letters to Unicode and blank to the eye, so
 * they are refused by name.
 */
const UNSAFE_NAME = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u115f\u1160\u3164\uffa0"<>\\\p{Cf}]/u;

/**
 * A name may not open with a combining mark \u2014 which also refuses one made of
 * nothing else. A mark with no letter before it lands on whatever is printed
 * next to the name (a quote, an address), or on nothing at all.
 */
const LEADING_MARK = /^\p{M}/u;

/**
 * A name shown to people: by their authenticator when they add a passkey, and
 * as the sender of the instance's mail.
 */
export const DisplayName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((s) => !UNSAFE_NAME.test(s) && !LEADING_MARK.test(s), { message: "unsafe characters" });

const ImportSources = z
  .array(z.enum(IMPORT_SOURCES))
  .transform((list) => IMPORT_SOURCES.filter((s) => list.includes(s)));

/**
 * A language the build offers — a file in messages/ (src/i18n/catalogue.ts),
 * read when the value is checked, so a language added or removed by a new
 * image is what is accepted, with no list here. English is not stored: it is
 * what an unset field means already.
 */
const OfferedLocale = z
  .string()
  .refine((code) => code !== SOURCE_LOCALE && offeredLocales().includes(code), { message: "not a language this build offers" });

/**
 * A slicer the button can name (src/lib/slicers.ts). PrusaSlicer is not
 * stored, as English is not: it is what an unset field means already, so
 * saving it would only turn the default into a value that outlives a change of
 * default.
 */
const KnownSlicer = z
  .string()
  .trim()
  .refine((id): id is SlicerId => id !== DEFAULT_SLICER && isSlicer(id), { message: "not a slicer the helper has a profile for" });
/**
 * A theme the build has (src/lib/theme.ts), or `auto`. The diner is not
 * stored, for the reason English is not: it is what an unset field means
 * already, and a stored copy of it would outlive a change of built-in default.
 */
const StoredTheme = z
  .string()
  .refine((id) => id !== BUILT_IN_THEME && isThemeChoice(id), { message: "not a theme this build has" });

/** What the owner may save. A field left out is left as it is. */
export const SettingsInput = z
  .object({
    passkeyRpName: DisplayName.nullable(),
    importSources: ImportSources,
    mailFromName: DisplayName.nullable(),
    defaultLocale: OfferedLocale.nullable(),
    defaultSlicer: KnownSlicer.nullable(),
    defaultTheme: StoredTheme.nullable(),
  })
  .partial()
  .strict();
export type SettingsInput = z.infer<typeof SettingsInput>;

export type SettingKey = keyof z.infer<typeof SettingsInput>;
export const SETTING_KEYS: readonly SettingKey[] = [
  "passkeyRpName",
  "importSources",
  "mailFromName",
  "defaultLocale",
  "defaultSlicer",
  "defaultTheme",
];

export type Source = "env" | "db" | "default";
export type Effective<T> = { value: T; source: Source; envVar: string };

export type EffectiveSettings = {
  passkeyRpName: Effective<string>;
  importSources: Effective<ImportSource[]>;
  /** `null`: no name — mail goes out under the address alone. */
  mailFromName: Effective<string | null>;
  /** The sender as the transports are given it. */
  mailFrom: MailSender;
  /**
   * The language for whoever has not chosen one and whose browser asks for
   * none the app has, and for mail to them (src/i18n/request.ts, `voiceFor`).
   * `null`: English, the built-in default.
   */
  defaultLocale: Effective<Locale | null>;
  /**
   * The slicer the ticket's button names for whoever has not chosen one on
   * /me (`slicerFor`, src/components/open-in-slicer.tsx). `null`: PrusaSlicer,
   * the built-in default.
   */
  defaultSlicer: Effective<SlicerId | null>;
  /**
   * The theme for whoever has not chosen one on /me, and for pages nobody is
   * signed in to (src/lib/viewer-preferences.ts). `null`: the diner, the
   * built-in default.
   */
  defaultTheme: Effective<ThemeChoice | null>;
};

export type MailSender =
  /** Sent exactly as written — MAIL_FROM, or the old default — as before this page existed. */
  | { kind: "verbatim"; header: string }
  /** An address from MAIL_FROM (or the default), and a name the owner saved. */
  | { kind: "named"; name: string; address: string };

/** The row as stored; `null` when the owner has never saved. */
export type SettingsRow = {
  passkeyRpName: string | null;
  importSources: string[];
  mailFromName: string | null;
  /** Optional so a row from before the field was read (or a test's) still types. */
  defaultLocale?: string | null;
  defaultSlicer?: string | null;
  /** Optional for the same reason. */
  defaultTheme?: string | null;
} | null;

type Env = Record<string, string | undefined>;

/**
 * A line in the log once per message, not once per request — the default
 * theme is read on every page. The language's own warnings go through the
 * catalogue's `warnOnce`, which says `[i18n]`; a theme is not a language.
 */
const warned = new Set<string>();
function warnSettingOnce(message: string) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[settings] ${message}`);
}

/** The stored value if it passes the schema, otherwise nothing (and a log line). */
function stored<T>(schema: z.ZodType<T>, value: unknown, field: string): T | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  console.error(`[settings] ignoring the stored ${field}: it does not pass validation; the default applies`);
  return undefined;
}

/** Stored import sources this version knows, in a fixed order. */
export function knownSources(list: readonly string[] | null | undefined): ImportSource[] {
  return IMPORT_SOURCES.filter((s) => (list ?? []).includes(s));
}

/**
 * Split MAIL_FROM into a display name and an address, where it has the plain
 * shape `Name <address>`, `"Name" <address>`, `<address>` or a bare
 * `address`. Anything else is `null` — and is sent verbatim, exactly as before
 * this page existed, rather than reinterpreted.
 */
export function parseMailFrom(raw: string): { name: string | null; address: string } | null {
  const value = raw.trim();
  const bare = /^[^\s<>"@]+@[^\s<>"@]+$/;
  if (bare.test(value)) return { name: null, address: value };
  const named = /^(?:"([^"\\]*)"|([^"<>]*?))\s*<([^\s<>"@]+@[^\s<>"@]+)>$/.exec(value);
  if (!named) return null;
  const name = (named[1] ?? named[2] ?? "").trim();
  return { name: name || null, address: named[3]! };
}

/**
 * The rule itself, pure: a stored row and an environment in, the effective
 * settings out. Exported so the suites can hold every combination to it
 * without standing a server up once per environment.
 */
export function resolveSettings(
  row: SettingsRow,
  env: Env = process.env,
  offered: readonly Locale[] = offeredLocales(),
): EffectiveSettings {
  // --- the name an authenticator shows when a passkey is added
  const rpEnv = env.PASSKEY_RP_NAME;
  const rpStored = stored(DisplayName, row?.passkeyRpName, "passkeyRpName");
  const passkeyRpName: Effective<string> =
    rpEnv !== undefined && rpEnv !== ""
      ? { value: rpEnv, source: "env", envVar: "PASSKEY_RP_NAME" }
      : rpStored !== undefined
        ? { value: rpStored, source: "db", envVar: "PASSKEY_RP_NAME" }
        : { value: DEFAULT_PRODUCT_NAME, source: "default", envVar: "PASSKEY_RP_NAME" };

  // --- importing from a link. Present at all, the variable decides — empty
  // means off, as it always did — and keeps its loud validation: a misspelt
  // IMPORT_SOURCES throws by name rather than quietly meaning "off".
  const importEnv = env.IMPORT_SOURCES;
  let importSources: Effective<ImportSource[]>;
  if (importEnv !== undefined) {
    importSources = { value: enabledSources(importEnv), source: "env", envVar: "IMPORT_SOURCES" };
  } else {
    // A stored name this version does not know (one a later version wrote,
    // then rolled back) is ignored rather than refused: a rollback must not
    // stop the app.
    const known = knownSources(row?.importSources);
    if (known.length !== (row?.importSources ?? []).length) {
      console.error("[settings] ignoring stored import sources this version does not know");
    }
    importSources = known.length
      ? { value: known, source: "db", envVar: "IMPORT_SOURCES" }
      : { value: [], source: "default", envVar: "IMPORT_SOURCES" };
  }

  // --- the sender. The address stays with the transport, in MAIL_FROM; only
  // the name is the owner's, and only where MAIL_FROM does not give one. Until
  // the owner names a sender, mail goes out exactly as it did before.
  const mailEnv = env.MAIL_FROM;
  const nameStored = stored(DisplayName, row?.mailFromName, "mailFromName");
  let mailFromName: Effective<string | null>;
  let mailFrom: MailSender;
  if (mailEnv === undefined) {
    if (nameStored !== undefined) {
      mailFromName = { value: nameStored, source: "db", envVar: "MAIL_FROM" };
      mailFrom = { kind: "named", name: nameStored, address: DEFAULT_MAIL_ADDRESS };
    } else {
      mailFromName = { value: DEFAULT_PRODUCT_NAME, source: "default", envVar: "MAIL_FROM" };
      mailFrom = { kind: "verbatim", header: DEFAULT_SENDER };
    }
  } else {
    const parsed = parseMailFrom(mailEnv);
    if (parsed === null || parsed.name !== null) {
      // MAIL_FROM names its sender, or is something this cannot read: it is
      // sent as written, and the name is not the owner's to change.
      mailFromName = { value: parsed?.name ?? mailEnv.trim(), source: "env", envVar: "MAIL_FROM" };
      mailFrom = { kind: "verbatim", header: mailEnv };
    } else if (nameStored !== undefined) {
      mailFromName = { value: nameStored, source: "db", envVar: "MAIL_FROM" };
      mailFrom = { kind: "named", name: nameStored, address: parsed.address };
    } else {
      // A bare address meant mail with no name. It still does.
      mailFromName = { value: null, source: "default", envVar: "MAIL_FROM" };
      mailFrom = { kind: "verbatim", header: mailEnv };
    }
  }

  // --- the instance's default language (#103). Every value names a file in
  // messages/ or is passed over: a language a later image dropped, or a row
  // restored from one that had it, must not stop the app or blank its pages.
  // One warning each, not one per request, since this is read on every page.
  const localeEnv = env.DEFAULT_LOCALE?.trim();
  let defaultLocale: Effective<Locale | null>;
  if (localeEnv) {
    let code: string | undefined;
    try {
      code = Intl.getCanonicalLocales(localeEnv)[0];
    } catch {
      code = undefined;
    }
    const known = code !== undefined && offered.includes(code);
    if (!known) {
      warnOnce(
        `DEFAULT_LOCALE="${localeEnv}" is ignored: ` +
          (code ? `this build has no messages/${code}.json.` : "it is not a language tag.") +
          ` It offers ${offered.join(", ")}.`,
      );
    }
    defaultLocale = { value: known ? code! : null, source: "env", envVar: "DEFAULT_LOCALE" };
  } else {
    const saved = row?.defaultLocale ?? null;
    if (saved !== null && !offered.includes(saved)) {
      warnOnce(
        `the default language saved on the settings page, "${saved}", is ignored: this build has no ` +
          `messages/${saved}.json. It offers ${offered.join(", ")}.`,
      );
    }
    defaultLocale =
      saved !== null && offered.includes(saved)
        ? { value: saved, source: "db", envVar: "DEFAULT_LOCALE" }
        : { value: null, source: "default", envVar: "DEFAULT_LOCALE" };
  }

  // --- the slicer the ticket's button names (#102). The same shape as the
  // language: a value the list does not have is passed over, once in the log,
  // never shown as a name the helper has no profile for — and never fatal,
  // since a later version's slicer can be in a row this version reads.
  const slicerEnv = env.DEFAULT_SLICER?.trim();
  let defaultSlicer: Effective<SlicerId | null>;
  if (slicerEnv) {
    if (!isSlicer(slicerEnv)) {
      warnSettingOnce(
        `DEFAULT_SLICER="${slicerEnv}" is ignored: it is not a slicer this build knows, so the button names ` +
          `PrusaSlicer. Known: ${SLICER_IDS.join(", ")}.`,
      );
    }
    defaultSlicer = { value: isSlicer(slicerEnv) ? slicerEnv : null, source: "env", envVar: "DEFAULT_SLICER" };
  } else {
    const saved = row?.defaultSlicer ?? null;
    if (saved !== null && !isSlicer(saved)) {
      warnSettingOnce(
        `the default slicer saved on the settings page, "${saved}", is ignored: it is not a slicer this build ` +
          `knows. Known: ${SLICER_IDS.join(", ")}.`,
      );
    }
    defaultSlicer = isSlicer(saved)
      ? { value: saved, source: "db", envVar: "DEFAULT_SLICER" }
      : { value: null, source: "default", envVar: "DEFAULT_SLICER" };
  }

  // --- the instance's default theme (#105). As for the language: every value
  // names a theme this build has or is passed over, with one warning, so a
  // theme a later version dropped cannot blank a page or stop the app.
  // Read without regard to case, as DEFAULT_LOCALE is canonicalised: a
  // variable someone typed as "After-Hours" means what it says. Theme ids are
  // lower case, so lowering it is the whole of the canonical form.
  const themeRaw = env.DEFAULT_THEME?.trim();
  const themeEnv = themeRaw?.toLowerCase();
  const themes = THEME_CHOICES.join(", ");
  let defaultTheme: Effective<ThemeChoice | null>;
  if (themeEnv) {
    const known = isThemeChoice(themeEnv);
    if (!known) warnSettingOnce(`DEFAULT_THEME="${themeRaw}" is ignored: this build has no such theme. It has ${themes}.`);
    defaultTheme = { value: known ? (themeEnv as ThemeChoice) : null, source: "env", envVar: "DEFAULT_THEME" };
  } else {
    const saved = row?.defaultTheme ?? null;
    const known = saved !== null && isThemeChoice(saved);
    if (saved !== null && !known) {
      warnSettingOnce(`the default theme saved on the settings page, "${saved}", is ignored: this build has no such theme. It has ${themes}.`);
    }
    defaultTheme = known
      ? { value: saved as ThemeChoice, source: "db", envVar: "DEFAULT_THEME" }
      : { value: null, source: "default", envVar: "DEFAULT_THEME" };
  }

  return { passkeyRpName, importSources, mailFromName, mailFrom, defaultLocale, defaultSlicer, defaultTheme };
}

/** Prisma's "the table does not exist" and "the column does not exist". */
const MISSING_SCHEMA = new Set(["P2021", "P2022"]);
let warnedMissing = false;

/**
 * The settings in force for this request.
 *
 * If the table cannot be read because it is not there — the migration has
 * not run, or a later version's column is missing — every value is its
 * default, said once in the log, rather than every page that sends mail,
 * registers a passkey or lists the catalogue answering 500. The defaults are
 * today's behaviour, so importing stays off unless IMPORT_SOURCES says
 * otherwise. Any other database error is not swallowed.
 */
export async function effectiveSettings(): Promise<EffectiveSettings> {
  let row: SettingsRow;
  try {
    row = await db.instanceSettings.findUnique({
      where: { id: SETTINGS_ID },
      select: { passkeyRpName: true, importSources: true, mailFromName: true, defaultLocale: true, defaultSlicer: true, defaultTheme: true },
    });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string" || !MISSING_SCHEMA.has(code)) throw error;
    if (!warnedMissing) {
      warnedMissing = true;
      console.error(
        `[settings] the instanceSettings table cannot be read (${code}) — has the migration run? ` +
          "Using the defaults and the environment until it can.",
      );
    }
    row = null;
  }
  return resolveSettings(row);
}

/**
 * The instance's default language, from wherever it is set — DEFAULT_LOCALE,
 * then this page, then nothing (English) — for src/i18n/request.ts and for
 * mail to somebody who has not chosen (`voiceFor` in email.ts).
 */
export async function instanceLocale(): Promise<Locale | null> {
  return (await effectiveSettings()).defaultLocale.value;
}

/**
 * The slicer the button names for anybody who has not chosen one, from
 * wherever it is set — DEFAULT_SLICER, then this page, then nothing
 * (PrusaSlicer) — for `slicerFor` in src/components/open-in-slicer.tsx.
 */
export async function instanceSlicer(): Promise<SlicerId | null> {
  return (await effectiveSettings()).defaultSlicer.value;
}

/** The import sources switched on, from wherever they are set. */
export async function importSources(): Promise<ImportSource[]> {
  return (await effectiveSettings()).importSources.value;
}

/**
 * A sender as one header value, for a transport that takes a string. The
 * name is quoted; `DisplayName` has already refused everything that could end
 * the quotes or the line.
 */
export function senderHeader(sender: MailSender): string {
  return sender.kind === "verbatim" ? sender.header : `"${sender.name}" <${sender.address}>`;
}

/** The fields the environment has pinned, which the page shows locked. */
export function lockedFields(settings: EffectiveSettings): Set<SettingKey> {
  return new Set(SETTING_KEYS.filter((key) => settings[key].source === "env"));
}
