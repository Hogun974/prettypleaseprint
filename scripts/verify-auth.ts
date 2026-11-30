/**
 * End-to-end check of invite-only registration and username/password sign-in.
 *
 *   docker compose up -d db mailpit
 *   npm run build && npm start          # or npm run dev
 *   npm run verify:auth
 *
 * It drives the real HTTP surface — including submitting the server-action
 * forms exactly the way a browser with JavaScript disabled does — and reads
 * delivered mail out of Mailpit. Nothing is stubbed, so a pass means the
 * whole path works, not that the units agree with each other.
 *
 * DESTRUCTIVE: it wipes users, invites, tokens and the audit trail first.
 * Point it at a development database only.
 */
import "./_env";
import { readdirSync, readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { db } from "../src/lib/db";
import { createInvite, mailConfigured } from "../src/lib/invites";
import { issuePasswordSetupUrl } from "../src/lib/password-reset";
import { TEST_PASSWORD, ensureCredentials, signInWithPassword } from "./_accounts";

const APP = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
const MAILPIT = process.env.MAILPIT_URL ?? "http://localhost:8025";

const failures: string[] = [];

function check(name: string, ok: boolean, detail = "") {
  console.info(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `   [${detail}]`}`);
  if (!ok) failures.push(name);
}
const section = (t: string) => console.info(`\n== ${t} ==`);

/** Counters are per IP and every suite shares one; clear before each burst. */
const clearRateLimit = () => db.$executeRawUnsafe('DELETE FROM "rateLimit"');

// --- a cookie jar over fetch, so a "browser" persists between requests -----

class Browser {
  private jar = new Map<string, string>();

  get cookieNames(): string[] {
    return [...this.jar.keys()];
  }

  private store(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair!.indexOf("=");
      if (eq < 0) continue;
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      // A real browser drops Secure cookies on plain HTTP; over loopback we
      // keep them so a production build can still be smoke-tested locally.
      if (value === "" || line.includes("Max-Age=0")) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  private header(): Record<string, string> {
    // Better Auth rejects same-site-looking requests that carry no Origin
    // (MISSING_OR_NULL_ORIGIN) — its CSRF defence. A real browser always sends
    // one, so this client does too, otherwise we would be testing the error
    // path instead of the flow.
    const h: Record<string, string> = { origin: APP };
    if (this.jar.size > 0) {
      h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    return h;
  }

  /** Single request, redirects NOT followed. */
  async raw(url: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: { ...(init.headers ?? {}), ...this.header() },
    });
    this.store(res);
    return res;
  }

  /** Follows redirects, carrying cookies, like a browser address bar. */
  async go(url: string, init: RequestInit = {}): Promise<Response> {
    let res = await this.raw(url, init);
    for (let hop = 0; hop < 8; hop++) {
      const loc = res.headers.get("location");
      if (!loc || res.status < 300 || res.status >= 400) break;
      res = await this.raw(new URL(loc, url).toString());
    }
    return res;
  }

  /**
   * Submit a server-action form the way a browser without JavaScript does:
   * replay every hidden input React rendered, plus the visible values.
   */
  async submit(url: string, html: string, values: Record<string, string>, headers: Record<string, string> = {}) {
    const form = /<form\b[\s\S]*?<\/form>/.exec(html)?.[0] ?? "";
    const body = new FormData();
    for (const tag of form.match(/<input\b[^>]*>/g) ?? []) {
      if (!tag.includes('type="hidden"')) continue;
      const name = /name="([^"]*)"/.exec(tag)?.[1];
      const value = /value="([^"]*)"/.exec(tag)?.[1] ?? "";
      if (name) body.append(unescapeHtml(name), unescapeHtml(value));
    }
    for (const [k, v] of Object.entries(values)) body.set(k, v);
    return this.raw(url, { method: "POST", body, headers });
  }
}

const unescapeHtml = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
   .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const signedIn = (b: Browser) => b.cookieNames.some((c) => c.includes("session_token"));

// --- mailpit ---------------------------------------------------------------

async function mailLink(to: string, pattern: RegExp): Promise<string | null> {
  const list = await (await fetch(`${MAILPIT}/api/v1/messages?limit=100`)).json();
  for (const m of list.messages ?? []) {
    const addressed = (m.To ?? []).some(
      (a: { Address?: string }) => a.Address?.toLowerCase() === to,
    );
    if (!addressed) continue;
    const body = await (await fetch(`${MAILPIT}/api/v1/message/${m.ID}`)).json();
    const hit = pattern.exec(`${body.Text ?? ""} ${body.HTML ?? ""}`);
    if (hit) return hit[0].replace(/[.,]$/, "").replace(/&amp;/g, "&");
  }
  return null;
}

const CLAIM_LINK = /http:\/\/[^\s"'<]+\/invite\/[^\s"'<]+/;
const SET_PASSWORD_LINK = /http:\/\/[^\s"'<]+\/set-password\?token=[^\s"'<]+/;

/** Registration, as the sign-up endpoint sees it. */
function signUp(browser: Browser, body: Record<string, unknown>) {
  return browser.raw(`${APP}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// --- the run ---------------------------------------------------------------

async function main() {
  section("reset");
  await clearRateLimit();
  await db.verification.deleteMany();
  // The trail is append-only in the app, so a suite that asserts "exactly one
  // of these happened" has to start from an empty one.
  await db.auditEvent.deleteMany();
  await db.invite.deleteMany();
  await db.user.deleteMany({ where: { role: "client" } });
  await fetch(`${MAILPIT}/api/v1/messages`, { method: "DELETE" });

  const admin = await db.user.findFirst({ where: { role: "admin" } });
  if (!admin) throw new Error("No admin. Run `npm run db:seed` first.");
  console.info(`  admin: ${admin.name} <${admin.email}>`);

  // ------------------------------------------------------------------------
  section("1. an uninvited stranger cannot register");
  const STRANGER = "stranger@nowhere.test";
  const anon = new Browser();

  const uninvited = await signUp(anon, {
    email: STRANGER,
    name: "A Stranger",
    username: "stranger",
    password: TEST_PASSWORD,
  });
  check("sign-up with no pending invite is refused", uninvited.status === 403,
        `status ${uninvited.status}`);
  check("and it says why, without hinting at a way round it",
        (await uninvited.clone().text()).includes("invite"), "");
  check("no account was created",
        (await db.user.count({ where: { email: STRANGER } })) === 0);
  check("no session came back", !signedIn(anon));
  check("the refusal is in the audit trail",
        (await db.auditEvent.count({
          where: { action: "invite.rejected", subject: STRANGER },
        })) > 0);

  // ------------------------------------------------------------------------
  section("2. the admin invites someone through the UI");
  await ensureCredentials(APP, admin.id, "ruben");
  const ruben = new Browser();
  await clearRateLimit();
  await signInWithPassword(ruben, APP, "ruben");
  check("the admin has a session", signedIn(ruben));

  const AYLA = "ayla@office.example";
  const invitePage = await (await ruben.go(`${APP}/admin/invites`)).text();
  check("the admin can open the guest list", invitePage.includes("The guest list"));

  const sent = await ruben.submit(`${APP}/admin/invites`, invitePage, {
    email: AYLA,
    name: "Ayla B",
  });
  check("submitting the invite form is accepted", sent.status < 400, `status ${sent.status}`);
  check("an invite row exists", (await db.invite.count({ where: { email: AYLA } })) === 1);

  // ------------------------------------------------------------------------
  section("2b. an invited address is not the invitation");
  // The sign-up endpoint answers anybody. Before this was closed, posting an
  // invited address here with a password of your own choosing opened the
  // account and signed you in — no link, no mailbox. Knowing who had been
  // invited was enough.
  const thief = new Browser();
  const noLink = await signUp(thief, {
    email: AYLA,
    name: "Not Ayla",
    username: "notayla",
    password: TEST_PASSWORD,
  });
  check("signing up with an invited address but no link is refused", noLink.status === 403,
        `status ${noLink.status}`);
  check("no account was opened for it",
        (await db.user.count({ where: { email: AYLA } })) === 0);
  check("and no session came back", !signedIn(thief));
  check("the answer is the same one a stranger gets, so it does not say who is invited",
        (await noLink.clone().text()) === (await uninvited.clone().text()),
        (await noLink.clone().text()).slice(0, 120));
  check("the invitation is still there for the person it was sent to",
        (await db.invite.findFirst({ where: { email: AYLA } }))?.acceptedAt === null);
  const noLinkTrail = await db.auditEvent.findFirst({
    where: { action: "invite.rejected", subject: AYLA },
    orderBy: { at: "desc" },
  });
  check("the trail records it as an attempt without the link",
        (noLinkTrail?.detail as { reason?: string } | null)?.reason === "no_link",
        JSON.stringify(noLinkTrail?.detail));

  // ------------------------------------------------------------------------
  section("3. the invitation link registers the account");
  const claimUrl = await mailLink(AYLA, CLAIM_LINK);
  check("an invitation email with a claim link arrived", claimUrl !== null, `${claimUrl}`);
  if (!claimUrl) throw new Error("no claim link; cannot continue");

  const ayla = new Browser();
  const claimPage = await (await ayla.go(claimUrl)).text();
  check("the claim page renders", claimPage.includes("will print things for you"));
  check("it shows the address the invite is bound to", claimPage.includes(AYLA));
  check("it asks for a username and a password",
        claimPage.includes('name="username"') && claimPage.includes('name="password"'));

  // Typed with a capital, on purpose: it should be accepted, folded for the
  // identifier and kept as typed for display.
  const claimed = await ayla.submit(claimUrl, claimPage, {
    name: "Ayla Berg",
    username: "Ayla",
    password: TEST_PASSWORD,
  });
  check("registering redirects onward", claimed.status >= 300 && claimed.status < 400,
        `status ${claimed.status}`);
  check("and signs her in there and then", signedIn(ayla),
        "registration did not establish a session");

  // `/` redirects to the board, which is the client's home per the handoff.
  const home = await (await ayla.go(`${APP}/`)).text();
  check("she lands on an authenticated page", home.includes("The backlog"));
  // The client kicker names the printer owner directly, the admin one does
  // not — and the admin-only nav must be absent entirely.
  check("the page is scoped to a client, not the admin",
        home.includes(`Private to you and ${admin.name.split(" ")[0]}`) &&
        !home.includes("Admin view") &&
        !home.includes("Guest list") &&
        !home.includes("/admin/audit"));
  // Not even in the page source: the header's client menus are sent their
  // words as messages, and the owner's are never among them (client-groups.ts).
  check("and the owner's words are not in its source either",
        !home.includes("Printer owner") && !home.includes("New from the group"));

  const account = await db.user.findUnique({ where: { email: AYLA } });
  check("the account is stamped from the invite, not the request",
        account?.role === "client" &&
        account.initials === "AY" &&
        account.invitedById === admin.id &&
        account.emailVerified === true,
        JSON.stringify({ role: account?.role, initials: account?.initials }));
  check("the username she chose is stored, folded to lower case",
        account?.username === "ayla" && account.displayUsername === "Ayla",
        JSON.stringify({ username: account?.username,
                         displayUsername: account?.displayUsername }));
  check("the name she chose beat the one the admin guessed",
        account?.name === "Ayla Berg", account?.name);
  check("the invite is marked accepted",
        (await db.invite.findFirst({ where: { email: AYLA } }))?.acceptedAt !== null);
  check("a password was actually stored, and not in the clear",
        await passwordIsHashed(account!.id), "the account has no usable credential");

  // ------------------------------------------------------------------------
  section("4. the invitation link is single-use");
  const replay = await (await new Browser().go(claimUrl)).text();
  check("a second visit is refused", replay.includes("has been used"));

  // ------------------------------------------------------------------------
  section("5. signing in with a username and a password");
  await clearRateLimit();
  const returning = new Browser();
  const good = await signInWithPassword(returning, APP, "ayla");
  check("the right password is accepted", good.status === 200, `status ${good.status}`);
  check("and a session cookie is set", signedIn(returning));

  const mixedCase = new Browser();
  await signInWithPassword(mixedCase, APP, "AyLa");
  check("the username is matched case-insensitively", signedIn(mixedCase));

  const wrongPassword = new Browser();
  const bad = await signInWithPassword(wrongPassword, APP, "ayla", "not-the-password-x9");
  check("a wrong password is refused", bad.status === 401, `status ${bad.status}`);
  check("and no session is handed out", !signedIn(wrongPassword));

  const noSuchUser = await signInWithPassword(new Browser(), APP, "nobody-here", "not-the-password-x9");
  const badBody = await bad.clone().text();
  const missingBody = await noSuchUser.clone().text();
  check("an unknown username is answered exactly like a wrong password",
        noSuchUser.status === bad.status && missingBody === badBody,
        `${noSuchUser.status} ${missingBody} vs ${bad.status} ${badBody}`);

  // ------------------------------------------------------------------------
  section("6. a username is claimed once");
  const DUP = "dup@office.example";
  await createInvite({ email: DUP, invitedById: admin.id });
  await clearRateLimit();
  const dup = await signUp(new Browser(), {
    email: DUP, name: "Dup Licate", username: "AYLA", password: TEST_PASSWORD,
  });
  check("a username somebody already has is refused", dup.status === 400,
        `status ${dup.status}`);
  check("even spelled differently — the comparison is case-insensitive",
        (await dup.clone().text()).toUpperCase().includes("ALREADY"),
        (await dup.clone().text()).slice(0, 120));
  check("and no account was created",
        (await db.user.count({ where: { email: DUP } })) === 0);

  // ------------------------------------------------------------------------
  section("7. a breached password is refused");
  await clearRateLimit();
  const breached = await signUp(new Browser(), {
    email: DUP, name: "Dup Licate", username: "duplicate", password: "Password123!",
  });
  const breachedBody = await breached.clone().text();
  check("a password from a known breach corpus does not get through",
        breached.status === 400 && /breach|compromis/i.test(breachedBody),
        `status ${breached.status} ${breachedBody.slice(0, 120)}`);
  check("and still no account",
        (await db.user.count({ where: { email: DUP } })) === 0);

  // The same invite still works with a password that is not in the corpus,
  // which is what makes the refusal a refusal rather than a broken flow.
  // Through the link, because that is the only way an account opens: the two
  // refusals above are the endpoint's own validation and fire before the gate,
  // but a sign-up that would succeed has to be the redemption of an invite.
  const survivor = new Browser();
  const dupLink = await mailLink(DUP, CLAIM_LINK);
  if (!dupLink) throw new Error("no claim link for the duplicate invite");
  const dupPage = await (await survivor.go(dupLink)).text();
  const ok = await survivor.submit(dupLink, dupPage, {
    name: "Dup Licate", username: "duplicate", password: TEST_PASSWORD,
  });
  check("a password that is not breached goes straight through",
        ok.status >= 300 && ok.status < 400 && signedIn(survivor) &&
        (await db.user.count({ where: { email: DUP } })) === 1,
        `status ${ok.status}`);
  await db.user.deleteMany({ where: { email: DUP } });

  // ------------------------------------------------------------------------
  section("8. guessing is rate limited");
  await clearRateLimit();
  let limited = false;
  for (let i = 0; i < 25 && !limited; i++) {
    const r = await signInWithPassword(new Browser(), APP, "ayla", `guess-${i}-nope`);
    if (r.status === 429) limited = true;
  }
  check("repeated wrong passwords hit the limiter", limited,
        "25 attempts in a row were all answered normally");
  await clearRateLimit();

  // ------------------------------------------------------------------------
  section("9. a client cannot reach the admin surface");
  const denied = await ayla.go(`${APP}/admin/invites`);
  check("the guest list answers 404, not 403", denied.status === 404, `status ${denied.status}`);

  await ayla.submit(`${APP}/admin/invites`, invitePage, {
    email: "gatecrasher@nowhere.test",
  });
  check("posting the invite action as a client creates nothing",
        (await db.invite.count({ where: { email: "gatecrasher@nowhere.test" } })) === 0);

  // ------------------------------------------------------------------------
  section("10. privileged fields cannot be set over the wire");
  const BOB = "bob@office.example";
  await createInvite({ email: BOB, invitedById: admin.id });

  // `input: false` is not "quietly stripped": Better Auth refuses the whole
  // request. Loud is the right failure — a sign-up that half-worked would be
  // harder to notice than one that did not.
  for (const field of ["role", "initials", "invitedById"] as const) {
    await clearRateLimit();
    const spoof = await signUp(new Browser(), {
      email: BOB,
      name: "Bob Ross",
      username: "bob",
      password: TEST_PASSWORD,
      [field]: field === "role" ? "admin" : field === "initials" ? "XX" : admin.id,
    });
    check(`posting ${field} at sign-up is refused outright`, spoof.status === 400,
          `status ${spoof.status} ${(await spoof.clone().text()).slice(0, 90)}`);
  }
  check("and none of those attempts left an account behind",
        (await db.user.count({ where: { email: BOB } })) === 0);

  // The undeclared ones — `id`, `emailVerified` — used to reach the endpoint
  // and be overruled, and this check registered Bob to prove it. That it could
  // register him at all, with an invitation and no link, was the hole. The
  // stamping itself is asserted in section 3, on the account the link opened.
  await clearRateLimit();
  const bare = await signUp(new Browser(), {
    email: BOB,
    name: "Bob Ross",
    username: "bob",
    password: TEST_PASSWORD,
    id: "chosen-by-attacker",
    emailVerified: false,
  });
  check("a sign-up with no privileged fields, and no link, is refused too", bare.status === 403,
        `status ${bare.status}`);
  check("so Bob has no account until he uses his link",
        (await db.user.count({ where: { email: BOB } })) === 0);

  // ------------------------------------------------------------------------
  section("11. the admin can reset a forgotten password");
  await fetch(`${MAILPIT}/api/v1/messages`, { method: "DELETE" });
  const guestList = await (await ruben.go(`${APP}/admin/invites`)).text();
  check("members are listed with a recovery control",
        guestList.includes("Ayla Berg") && guestList.includes("Forgotten password?"));

  const resetForm = formContaining(guestList, `value="${account!.id}"`);
  check("the control targets the right member", resetForm !== null);
  const reset = await ruben.submit(`${APP}/admin/invites`, resetForm ?? "", {
    userId: account!.id,
  });
  check("triggering it is accepted", reset.status < 400, `status ${reset.status}`);
  check("it is audited as a request, by the admin who made it",
        (await db.auditEvent.count({
          where: { action: "password.reset_requested", actorId: admin.id },
        })) === 1);

  // Mail is configured in this run, so the link goes to her and NOT back to
  // the admin — the same rule invitations follow.
  const resetBody = await reset.clone().text();
  check("with mail working, the link is not handed back to the admin",
        !SET_PASSWORD_LINK.test(resetBody),
        "the admin was shown a link that had already been emailed");

  const setUrl = await mailLink(AYLA, SET_PASSWORD_LINK);
  check("a set-password email arrived", setUrl !== null, String(setUrl));
  if (!setUrl) throw new Error("no set-password link; cannot continue");

  const recovering = new Browser();
  const setPage = await (await recovering.go(setUrl)).text();
  check("the link opens a set-password form", setPage.includes('name="password"'));
  check("and it does NOT sign anybody in", !signedIn(recovering),
        "following a reset link established a session");

  // A breached password is refused here too — and, crucially, does not burn
  // the link on the way out.
  const refused = await recovering.submit(setUrl, setPage, { password: "Password123!" });
  check("a breached password is refused at the set-password form",
        /breach|compromis/i.test(await refused.clone().text()),
        "a corpus password was accepted");

  const NEW_PASSWORD = "ppp-suite-second-key-parked-outside";
  const stillGood = await (await recovering.go(setUrl)).text();
  check("the link survives a refused password", stillGood.includes('name="password"'),
        "being told to pick another password spent the link");

  const done = await recovering.submit(setUrl, stillGood, { password: NEW_PASSWORD });
  check("a good password is accepted", done.status >= 300 && done.status < 400,
        `status ${done.status}`);
  check("and it is audited as completed",
        (await db.auditEvent.count({
          where: { action: "password.reset_completed", subject: AYLA },
        })) === 1);

  await clearRateLimit();
  const oldTry = await signInWithPassword(new Browser(), APP, "ayla", TEST_PASSWORD);
  check("the old password stops working", oldTry.status === 401, `status ${oldTry.status}`);

  const newBrowser = new Browser();
  const newTry = await signInWithPassword(newBrowser, APP, "ayla", NEW_PASSWORD);
  check("the new one works", newTry.status === 200 && signedIn(newBrowser),
        `status ${newTry.status}`);

  const spent = await (await new Browser().go(setUrl)).text();
  check("and the link is spent once it has been used", spent.includes("spent"),
        "a used set-password link still opened the form");

  check("her earlier session was revoked with the password",
        (await (await ayla.raw(`${APP}/api/auth/get-session`)).text()).length < 5,
        "a session opened with the old password outlived it");

  // ------------------------------------------------------------------------
  section("12. reset tokens are not stored in a form anyone can replay");
  const rawToken = new URL(setUrl).searchParams.get("token")!;
  const rows = await db.verification.findMany();
  check("no verification row holds the raw token",
        rows.every((v) => v.identifier !== rawToken && !v.identifier.includes(rawToken)),
        "a raw set-password token was found in the verification table");

  // ------------------------------------------------------------------------
  section("mail is optional, not required");

  // With a transport configured the raw token stays inside the message: the
  // caller gets no handover URL, so the admin cannot replay the link.
  const withMail = await createInvite({
    email: "mailed@office.example",
    invitedById: admin.id,
  });
  check("with mail configured, the link is emailed and withheld from the caller",
        withMail.handoverUrl === undefined,
        "the raw token was handed back even though it was delivered");
  check("and it really was delivered",
        (await mailLink("mailed@office.example", CLAIM_LINK)) !== null);

  // With none, the same call hands the link back so it can be passed on.
  // Restored afterwards so the rest of the run is unaffected.
  const savedSmtp = process.env.SMTP_URL;
  const savedResend = process.env.RESEND_API_KEY;
  delete process.env.SMTP_URL;
  delete process.env.RESEND_API_KEY;
  check("mailConfigured() reflects the environment", mailConfigured() === false);

  const noMail = await createInvite({
    email: "handover@office.example",
    invitedById: admin.id,
  });
  check("with no transport, the admin gets a link to hand over",
        typeof noMail.handoverUrl === "string" &&
        noMail.handoverUrl.includes("/invite/"),
        String(noMail.handoverUrl));
  check("and nothing was sent",
        (await mailLink("handover@office.example", CLAIM_LINK)) === null,
        "a message went out with no transport configured");

  if (savedSmtp) process.env.SMTP_URL = savedSmtp;
  if (savedResend) process.env.RESEND_API_KEY = savedResend;
  check("the transport comes back when the environment does", mailConfigured() === true);

  // The handed-over link has to actually work, or the mode is theatre.
  const handoverBrowser = new Browser();
  const handoverPage = await (await handoverBrowser.go(noMail.handoverUrl!)).text();
  check("a handed-over invite link opens the claim page",
        handoverPage.includes("will print things for you"));

  await db.invite.deleteMany({
    where: { email: { in: ["mailed@office.example", "handover@office.example"] } },
  });

  // ------------------------------------------------------------------------
  section("14. the printer owner bootstraps from a printed link");

  // Exactly the state a fresh deploy is in: an admin row that nobody invited,
  // with no username and no password. The seed prints a link for this; here
  // the link is minted directly so the check does not depend on scraping
  // container logs.
  await db.account.deleteMany({ where: { userId: admin.id, providerId: "credential" } });
  await db.user.update({
    where: { id: admin.id },
    data: { username: null, displayUsername: null },
  });

  const bootstrapUrl = await issuePasswordSetupUrl(admin.id);
  const owner = new Browser();
  const bootstrapPage = await (await owner.go(bootstrapUrl)).text();
  check("an account with no username is asked for one",
        bootstrapPage.includes('name="username"') && bootstrapPage.includes('name="password"'),
        "the bootstrap link did not offer a username field");

  const OWNER_PASSWORD = "ppp-suite-owner-key-parked-outside";
  const bootstrapped = await owner.submit(bootstrapUrl, bootstrapPage, {
    username: "Ruben",
    password: OWNER_PASSWORD,
  });
  check("submitting it is accepted",
        bootstrapped.status >= 300 && bootstrapped.status < 400,
        `status ${bootstrapped.status}`);

  const ownerRow = await db.user.findUnique({ where: { id: admin.id } });
  check("the username is stored folded, with what was typed kept alongside",
        ownerRow?.username === "ruben" && ownerRow.displayUsername === "Ruben",
        JSON.stringify({ username: ownerRow?.username,
                         displayUsername: ownerRow?.displayUsername }));

  await clearRateLimit();
  const ownerIn = new Browser();
  const ownerSignIn = await signInWithPassword(ownerIn, APP, "ruben", OWNER_PASSWORD);
  check("and the printer owner can sign in with it",
        ownerSignIn.status === 200 && signedIn(ownerIn), `status ${ownerSignIn.status}`);

  const ownerHome = await (await ownerIn.go(`${APP}/admin/invites`)).text();
  check("as the admin, not as a client", ownerHome.includes("The guest list"));

  // --------------------------------------------------------------------------
  section("13. the database itself permits only one admin");
  check("exactly one admin exists",
        (await db.user.count({ where: { role: "admin" } })) === 1);
  // A client with logging off: the constraint violation below is the expected
  // result, and the shared client would print it as though something broke.
  const quiet = new PrismaClient({ log: [] });
  let rejected = false;
  try {
    await quiet.user.create({
      data: {
        email: "usurper@nowhere.test",
        name: "Usurper",
        initials: "US",
        role: "admin",
      },
    });
  } catch {
    rejected = true;
  } finally {
    await quiet.$disconnect();
  }
  check("a second admin row is rejected by the partial unique index", rejected);

  // ------------------------------------------------------------------------
  section("15. languages: English word for word, and every file in messages/ for whoever asks");
  // The sign-in page and the header read their words from messages/. English
  // is what every suite reads and what a request asking for nothing gets, so
  // the first job is to pin that its words did not change. The second is the
  // same for every language that ships — whatever files messages/ holds, none
  // named here: asked for by a browser, or chosen on /me, a language renders
  // its own words under its own `lang`, and leaks no more than English does.
  // These are the strings the server renders, so the ones a check on the HTML
  // can see.
  const signinIn = async (acceptLanguage?: string, query = "") => {
    const headers: Record<string, string> = acceptLanguage ? { "accept-language": acceptLanguage } : {};
    return (await new Browser().go(`${APP}/signin${query}`, { headers })).text();
  };
  const plain = await signinIn();
  // With single sign-on on beside passwords — as docker-compose.test.yml runs
  // the stack — the lead names the provider; verify:sso covers the rest of it.
  const ssoName = />\s*Sign in with ([^<{]+)</.exec(plain)?.[1]?.trim();
  const ENGLISH_SIGNIN = [
    "Open · come on in",
    "Members only · ask at the counter",
    "What’ll it be?",
    ssoName
      ? `Use ${ssoName}, the passkey on this device, or your username and password.`
      : "Use the passkey on this device, or your username and password.",
    "Username",
    "Password",
    "Sign in",
    "Pretty Please Print is invite-only — there is no sign-up. If you have not " +
      "been invited yet, or you have forgotten your password, ask whoever owns the printer.",
  ];

  const plainText = visibleText(plain);
  const missingEnglish = ENGLISH_SIGNIN.filter((s) => !plainText.includes(s));
  check("with no Accept-Language the page is English, word for word",
        missingEnglish.length === 0, `missing: ${missingEnglish.join(" | ")}`);
  check("and says so: <html lang=\"en\">", htmlLang(plain) === "en", `lang=${htmlLang(plain)}`);
  check("and its source carries none of the header's words — no menu, no owner's label",
        !["Sign out", "Printer owner", "New from the group", "Guest list", "Mark all read"].some((s) => plain.includes(s)));
  // English whatever else ships: English asked for, anything, a private-use
  // tag no catalogue can have (check:messages refuses a language Intl cannot
  // name), and garbage.
  for (const header of ["en-GB,en;q=0.9", "*", "qaa-ZZ, qaa;q=0.9", "x-klingon", "q=0.9;;,", "en;q=abc, ,;"]) {
    const page = await signinIn(header);
    const text = visibleText(page);
    check(`Accept-Language "${header}" renders exactly the same English text, under lang="en"`,
          text === plainText && htmlLang(page) === "en", firstDifference(plainText, text));
  }

  check("an error code is explained in English",
        visibleText(await signinIn(undefined, "?error=INVALID_TOKEN"))
          .includes("That link is no longer valid. Ask the printer owner for a fresh one."));
  check("an unknown code gets the generic sentence, even one that names a property",
        visibleText(await signinIn(undefined, "?error=toString"))
          .includes("That sign-in attempt did not go through."));

  // The header, as the printer owner: it carries most of the diner's words.
  const queue = async (acceptLanguage?: string) =>
    (await ownerIn.go(`${APP}/queue`, {
      headers: acceptLanguage ? { "accept-language": acceptLanguage } : {},
    })).text();
  const NAV = ["The pass", "The rail", "The books", "Materials", "By person", "Benefits", "Guest list", "Audit", "Activity"];
  const ownerHtml = await queue();
  const ownerText = visibleText(ownerHtml);
  check("the header's navigation is English", NAV.every((s) => ownerText.includes(s)), ownerText.slice(0, 300));
  check("and its labels for assistive technology too",
        ownerHtml.includes('aria-label="Pretty Please Print, home"') &&
          ownerHtml.includes(`aria-label="Account menu for ${admin.name}"`));

  // Every language there is, read off the directory the image was built from
  // — the same rule the app follows, and no code named here. What a language
  // shows for a key is its own string, or English where it has none yet: the
  // catalogues are laid over English key by key.
  const CODES = readdirSync("messages").filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length)).sort();
  const catalogue = (code: string) => JSON.parse(readFileSync(`messages/${code}.json`, "utf8")) as unknown;
  const at = (tree: unknown, path: string) =>
    path.split(".").reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined), tree);
  const words = (code: string, path: string) => {
    const own = at(catalogue(code), path);
    const text = typeof own === "string" && own !== "" ? own : (at(catalogue("en"), path) as string);
    return text.replace(/\s+/g, " ");
  };
  const OWNER_ONLY = ["header.role.owner", "header.feedTitle.owner", "header.nav.guestList", "header.nav.byPerson"];
  const HEADER_ONLY = ["header.account.signOut", "header.activity.markAllRead", ...OWNER_ONLY];
  const OWNER_NAV = ["pass", "rail", "books", "materials", "byPerson", "benefits", "guestList", "audit"].map((k) => `header.nav.${k}`);
  const MEMBER_NAV = ["rail", "orderUp", "myOrders", "history", "featureRequests"].map((k) => `header.nav.${k}`);
  // The owner's words on the print-request track, read off the catalogue
  // rather than listed: everything under `queue` (the pass) and
  // `ownerControls` (their panel on a ticket), and every `….owner` line the
  // rail and a ticket's conversation pick for the owner — the convention the
  // header's `feedTitle.owner` and `role.owner` already follow. Only those a
  // page could contain as they stand: a message with an argument or a tag is
  // a template, not text. Matched as whole words, so "Decline" is not found
  // in "Declined".
  const leavesOf = (path: string): string[] => {
    const node = at(catalogue("en"), path);
    return node && typeof node === "object" ? Object.keys(node).flatMap((k) => leavesOf(`${path}.${k}`)) : [path];
  };
  const TRACK_OWNER_ONLY = [
    ...leavesOf("queue"),
    ...leavesOf("ownerControls"),
    ...[...leavesOf("board"), ...leavesOf("conversation")].filter((k) => k.endsWith(".owner")),
  ];
  const readable = (code: string, key: string) => !/[{<]/.test(words(code, key));
  const appears = (source: string, text: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(source);
  const missingWords = (code: string, text: string, keys: string[]) => keys.filter((k) => !text.includes(words(code, k)));
  const leakedWords = (code: string, html: string, keys: string[]) => keys.filter((k) => html.includes(words(code, k)));
  check("messages/ holds English, the source", CODES.includes("en"), CODES.join(", "));

  const { offeredLocales, layOver, pageMessageHandling } = await import("../src/i18n/catalogue");
  const { instanceLocale } = await import("../src/lib/settings");
  const { resolveLocale, negotiate, languageName } = await import("../src/i18n/locales");
  const { previewLocaleQuery, voiceFor } = await import("../src/lib/email");
  check("the app offers exactly the files in messages/", JSON.stringify(offeredLocales()) === JSON.stringify(CODES),
        `${offeredLocales().join(", ")} against ${CODES.join(", ")}`);

  await clearRateLimit();
  const member = new Browser();
  await signInWithPassword(member, APP, "ayla", NEW_PASSWORD);
  check("a member is signed in for the language checks", signedIn(member));
  const aylaRow = await db.user.findUniqueOrThrow({ where: { email: AYLA } });
  const board = async (acceptLanguage: string) =>
    (await member.go(`${APP}/board`, { headers: { "accept-language": acceptLanguage } })).text();

  // The print-request track — the request form, the rail, a ticket, "Print
  // again", and the pass — reads its words from messages/ too. One ticket of
  // hers to look at, filed three hours ago so its time reads the same on
  // every request of this section; deleted again at the end of it.
  const trackStory = await db.story.create({
    data: {
      title: "Language suite: a bracket", uploaderId: aylaRow.id,
      material: "PETG", colorName: "Slate", colorHex: "#4a5d78", tip: "A beer",
      quantity: 1, filename: "part.stl", fileSize: 1234, mimeType: "model/stl",
      storageKey: "language-suite", dims: "10 × 10 × 10 mm",
      createdAt: new Date(Date.now() - 3 * 3_600_000),
    },
  });
  // Two more, for the lines a fresh request does not draw: one accepted and
  // flagged (a row on the rest of the pass, a flag, "Move to …"), one declined
  // and too large to preview (the notice that replaces the viewer, and the
  // time it was declined).
  const flaggedStory = await db.story.create({
    data: {
      title: "Language suite: a flagged clip", uploaderId: aylaRow.id, status: "Accepted",
      flagged: true, flagReason: "thin walls in two spots",
      material: "PETG", colorName: "Slate", colorHex: "#4a5d78", tip: "A beer",
      quantity: 2, filename: "flagged.stl", fileSize: 1234, mimeType: "model/stl",
      storageKey: "language-suite-flagged", dims: "10 × 10 × 10 mm",
      createdAt: new Date(Date.now() - 3 * 3_600_000),
    },
  });
  const bigStory = await db.story.create({
    data: {
      title: "Language suite: a scanned bust", uploaderId: aylaRow.id, status: "Declined",
      material: "PETG", colorName: "Slate", colorHex: "#4a5d78", tip: "A beer",
      quantity: 1, filename: "bust.stl", fileSize: 180 * 1024 * 1024, mimeType: "model/stl",
      storageKey: "language-suite-big", dims: "90 × 90 × 140 mm",
      createdAt: new Date(Date.now() - 3 * 3_600_000), updatedAt: new Date(Date.now() - 3 * 3_600_000),
    },
  });
  const trackRef = `PPP-${100 + trackStory.id}`;
  const printer = admin.name.trim().split(/\s+/)[0]!;
  const asMember = async (path: string, acceptLanguage?: string) =>
    (await member.go(`${APP}${path}`, { headers: acceptLanguage ? { "accept-language": acceptLanguage } : {} })).text();
  const asOwner = async (path: string, acceptLanguage?: string) =>
    (await ownerIn.go(`${APP}${path}`, { headers: acceptLanguage ? { "accept-language": acceptLanguage } : {} })).text();
  const waitingCount = await db.story.count({ where: { status: "Requested" } });
  // English, word for word, as these pages wrote it before they read a
  // catalogue — every sentence with its names and numbers in place, since a
  // word that moved inside a sentence is a change too.
  const ENGLISH_TRACK: Array<[string, () => Promise<string>, string[]]> = [
    ["the rail, a member's", () => asMember("/board"), [
      `Private to you and ${printer}`, "The backlog",
      `Every request is a ticket on the rail. Only you and ${printer} see yours — other people's stay theirs.`,
      "Order a print", "Requested", "Accepted", "Printing", "Delivery",
      "on the bed — nothing here", "come and get it — nothing here", "3 hours ago", "needs a look",
      "The rail carries what is still moving. My orders has everything, declined included.",
    ]],
    ["the rail, the owner's", () => asOwner("/board"), [
      "Admin view · every ticket, with who asked", "The backlog",
      "Every ticket from the group, wherever it sits on the rail. Open one to see what was asked for.",
      "Order a print", "Requested", "Accepted", "on the bed — nothing here", "come and get it — nothing here",
      `${aylaRow.name} · 3 hours ago`, "needs a look",
      "The rail carries what is still moving. The books has everything, declined included.",
    ]],
    ["the request form", () => asMember("/upload"), [
      "New order", "Pretty please print",
      // The two extensions are set in the typewriter face, so the text reads
      // with a space where each <span> closes: ".3mf ." is ".3mf." on screen.
      `Drop an .stl or .3mf . ${printer} gets a ping, and your order goes up on the rail as a ticket you can follow.`,
      "Drop your .stl or .3mf here", "or click to choose a file · 250.0 MB max", "What is it?",
      "Material you’d like", "How many do you need?", "or type a number", "How much does it matter?",
      "Low", "Medium", "High", `${printer} sees the urgent ones first. You can change it later.`,
      "Colour you’re hoping for", `${printer} confirms what’s actually on the spool.`,
      `And what’s in it for ${printer}?`, `Optional. Nobody is counting. ${printer} is counting a little.`,
      `Anything ${printer} should know`, "Print settings (optional)",
      `Comes with some files — saves a round of messages with ${printer}.`, `Send it to ${printer}`, "Cancel",
      "Pick a file to continue.",
    ]],
    ["a member's ticket", () => asMember(`/story/${trackStory.id}`), [
      "← Back to the rail", "Warming up the plate…", "10 × 10 × 10 mm", "1.2 KB", `Download ${trackRef}`,
      "part.stl — the file exactly as it was uploaded.", "Open in PrusaSlicer", `Send ${trackRef} to the slicer`,
      "Talk it over", "Nothing said yet", "Send", "Requested", "Asked by", "Quantity", "1 print", "Priority",
      "Medium", "Material", "Colour wish", "On offer", "Change priority", "Set", "Where it’s at", "now", "waiting",
      "Withdraw this request",
      `Removes ${trackRef} for good — the ticket, anything said on it, and the model file itself. There is no undo, and re-uploading is the only way back.`,
      "Yes, withdraw it", `Print ${trackRef} again`,
      "Opens a fresh request from the same file — no re-upload. You can change the material, colour, quantity and settings first.",
    ]],
    ["printing a ticket again", () => asMember(`/story/${trackStory.id}/again`), [
      `Print ${trackRef} again`, "Same again?",
      `This opens a fresh request from the file on ${trackRef}. It starts as you asked for it last time — change whatever should be different. ${trackRef} itself stays exactly as it is.`,
      `Same file as ${trackRef} — no re-upload`, "1.2 KB · change anything below, or send it as it was",
      `Send it to ${printer} again`,
    ]],
    ["the pass", () => asOwner("/queue"), [
      "Printer view · the machine by the window", `${printer}’s queue`,
      `${waitingCount} ${waitingCount === 1 ? "ticket is" : "tickets are"} waiting for a yes.`, "Waiting on you",
      "1 print · PETG · Slate · offers A beer", "Accept it", "Flag the model", "What is wrong with the model",
      "Flag it", "Decline", "Decline this one? It cannot be undone.", "Yes, decline", "Rest of the queue",
      `flagged.stl · ${aylaRow.name} · 3 hours ago`, "Accepted", "needs a look", "Move to Printing",
      "Change the flag", "Clear the flag",
    ]],
    ["the owner's copy of the ticket", () => asOwner(`/story/${trackStory.id}`), [
      "This one needs a yes", "Accept it", "Flag the model", "Decline", aylaRow.name, "Talk it over",
    ]],
    ["a flagged ticket, hers and the owner's", async () => (await asMember(`/story/${flaggedStory.id}`)) + (await asOwner(`/story/${flaggedStory.id}`)), [
      "flagged: thin walls in two spots", "2 prints", "cleared", "now", "waiting",
      "Move it along", "Move to Printing", "Change the flag", "Clear the flag",
    ]],
    ["a declined ticket too large to preview, hers and the owner's", async () => (await asMember(`/story/${bigStory.id}`)) + (await asOwner(`/story/${bigStory.id}`)), [
      "Preview skipped", "This one is too big to spin in a browser",
      "The viewer downloads the whole model and rebuilds every triangle of it on this machine. At 180.0 MB that is a long download and a tab that stops answering, so it is not started.",
      "A browser handles", "50.0 MB", "This model", "180.0 MB · 3.6×",
      "Nothing is wrong with the file. It is stored whole and it prints exactly as it would have. Download and Open in PrusaSlicer both work on it — a slicer is built for meshes this size and a browser is not.",
      "Declined", "This one was declined 3 hours ago.", "Move it along", "Declined — nothing further",
    ]],
  ];
  for (const [what, load, english] of ENGLISH_TRACK) {
    const page = await load();
    const text = visibleText(page);
    const missing = english.filter((s) => !text.includes(s));
    check(`${what}: with no Accept-Language, English word for word`, missing.length === 0,
          `missing: ${missing.join(" | ")}`);
  }
  // The pass with nothing waiting, when hers is the only request: moved on
  // for one look, and back.
  if (waitingCount === 1) {
    await db.story.update({ where: { id: trackStory.id }, data: { status: "Accepted" } });
    const quiet = visibleText(await asOwner("/queue"));
    await db.story.update({ where: { id: trackStory.id }, data: { status: "Requested" } });
    check("the pass with nothing waiting: English word for word", quiet.includes("Nothing waiting. Enjoy the quiet."));
  } else {
    console.info(`  skip  ${waitingCount} requests are waiting, so the pass cannot be seen empty here`);
  }
  // A count in English reads as String() wrote it before the catalogue —
  // "1000 prints", never "1,000 prints" — which is why English's plurals say
  // {count} where a translation may say # (Intl's "1 000" is right in French).
  // Rendered here, in process, against the code each message replaced.
  const { createTranslator } = await import("next-intl");
  const { quantityText } = await import("../src/lib/catalog");
  const englishCounts = createTranslator({ locale: "en", messages: catalogue("en") as never }) as unknown as
    (key: string, values: { count: number }) => string;
  const OLD_COUNTS: Array<[string, (n: number) => string]> = [
    ["ticket.quantity", quantityText],
    ["queue.waiting", (n) => `${n} ${n === 1 ? "ticket is" : "tickets are"} waiting for a yes.`],
    ["upload.form.otherFiles", (n) => `${n} other ${n === 1 ? "file" : "files"} there cannot be printed here`],
  ];
  const countsDiffer = OLD_COUNTS.flatMap(([key, old]) =>
    [0, 1, 2, 999, 1000, 12345]
      .filter((n) => englishCounts(key, { count: n }) !== old(n))
      .map((n) => `${key} at ${n}: "${englishCounts(key, { count: n })}" against "${old(n)}"`));
  check("English counts read exactly as before, thousands included (\"1000 prints\")",
        countsDiffer.length === 0, countsDiffer.join(" | "));
  // What the browser fills in by itself — placeholders and labels — is in
  // attributes, not in the text.
  const memberTicket = unescapeHtml(await asMember(`/story/${trackStory.id}`));
  const ownerTicket = unescapeHtml(await asOwner(`/story/${trackStory.id}`));
  check("and in its attributes: the member's reply box names the owner, the owner's asks a question",
        memberTicket.includes(`placeholder="Reply to ${printer}…"`) &&
          ownerTicket.includes('placeholder="Ask a question, or say what you changed…"') &&
          memberTicket.includes('aria-label="3D view of part.stl, 10 × 10 × 10 mm. Drag to rotate."'));
  const form = unescapeHtml(await asMember("/upload"));
  check("…and the form's: its placeholders and the names of its choices",
        ['placeholder="Hook for the monitor arm"', 'placeholder="No rush — needs to survive a bit of pulling."',
         'placeholder="Any specific slicer settings: layer height, infill, supports, temps…"',
         'aria-label="Material"', 'aria-label="Quantity"', 'aria-label="Priority"', 'filament"']
          .every((s) => form.includes(s)));
  for (const header of ["en-GB,en;q=0.9", "x-klingon"]) {
    const same = await Promise.all([
      asMember("/board", header), asMember("/upload", header), asMember(`/story/${trackStory.id}`, header), asOwner("/queue", header),
    ]);
    const plainTrack = await Promise.all([
      asMember("/board"), asMember("/upload"), asMember(`/story/${trackStory.id}`), asOwner("/queue"),
    ]);
    const differ = same.findIndex((page, i) => visibleText(page) !== visibleText(plainTrack[i]!) || htmlLang(page) !== "en");
    check(`Accept-Language "${header}": the rail, the form, a ticket and the pass read exactly the same English`,
          differ < 0, differ < 0 ? "" : firstDifference(visibleText(plainTrack[differ]!), visibleText(same[differ]!)));
  }
  // What the track says back: a server action's toast or refusal, and the
  // API's refusals the request form shows. The API answers in English, as it
  // always has, and sends the key of its sentence beside it (`errorKey`,
  // `errorValues`); a server action says its sentence in the reader's
  // language (src/i18n/spoken.ts), and the form says the API's key
  // (src/i18n/refusal.ts). First the English of each, word for word, and
  // that every key, rendered from en.json, is that English.
  const { sayRefusal } = await import("../src/i18n/refusal");
  type Refusal = import("../src/i18n/refusal").Refusal;
  const { formatBytes, MAX_UPLOAD_BYTES } = await import("../src/lib/upload-limits");
  const { REJECTION_COPY, rejectionSpoken } = await import("../src/lib/models");
  const { WISH_MESSAGES } = await import("../src/lib/catalog");
  type Said = ((key: string, values?: Record<string, string | number>) => string) & { has: (key: string) => boolean };
  const saidIn = (code: string, namespace?: string) =>
    createTranslator({ locale: code, messages: layOver(code, catalogue(code)) as never, ...(namespace ? { namespace } : {}) } as never) as unknown as Said;
  const PROBLEM_GROUPS = Object.keys((catalogue("en") as { problems: Record<string, unknown> }).problems);
  /** What the request form shows for an API refusal, in a language: its own code, run here. */
  const formSays = (code: string, body: Refusal) => {
    const units = saidIn(code, "units.bytes");
    const speakers = Object.fromEntries(PROBLEM_GROUPS.map((g) => [g, saidIn(code, `problems.${g}`)]));
    return sayRefusal(body, "", speakers as never, (n) => formatBytes(n, { locale: code, say: (unit, size) => units(unit, { size }) }));
  };
  const enSaid = saidIn("en");

  // The API, as the request form, a ticket's API client and the owner's call it.
  const refusalOf = async (b: Browser, path: string, init: RequestInit) =>
    (await (await b.raw(`${APP}${path}`, init)).json().catch(() => ({}))) as Refusal & { errorValues?: Record<string, unknown> };
  const asJson = (method: string, body: unknown): RequestInit =>
    ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const uploading = (fields: Record<string, string>): RequestInit => {
    const body = new FormData();
    body.set("file", new Blob([new Uint8Array(84)]), "part.stl");
    for (const [k, v] of Object.entries({ material: "PETG", colorName: "Slate", quantity: "1", tip: "A beer", ...fields })) body.set(k, v);
    return { method: "POST", body };
  };
  const wish = { material: "PETG", colorName: "Unobtainium", quantity: 1, tip: "A beer" };
  await db.story.update({ where: { id: trackStory.id }, data: { status: "Printing" } });
  const printingRefusal = await refusalOf(member, `/api/stories/${trackStory.id}`, { method: "DELETE" });
  await db.story.update({ where: { id: trackStory.id }, data: { status: "Requested" } });
  const importRefusal = await refusalOf(member, "/api/import/files", asJson("POST", { url: "not a link" }));
  const API_REFUSALS: Array<[string, Refusal & { errorValues?: Record<string, unknown> }, string, string, Record<string, unknown>?]> = [
    ["an upload from nobody", await refusalOf(new Browser(), "/api/upload", uploading({})),
     "Sign in first.", "problems.upload.signIn"],
    ["an upload of 99", await refusalOf(member, "/api/upload", uploading({ quantity: "99" })),
     "More than 24 is a production run — ask the printer owner first.", "problems.wish.productionRun"],
    ["a model page link that is not https", await refusalOf(member, "/api/upload", uploading({ modelPageUrl: "http://example.com/model" })),
     "The model page link must use https.", "problems.wish.modelPageHttps"],
    ["printing again in a colour off the shelf", await refusalOf(member, `/api/stories/${trackStory.id}/requeue`, asJson("POST", wish)),
     "PETG in Unobtainium is not on the shelf any more — pick from what is.", "problems.requeue.offShelf",
     { material: "PETG", colour: "Unobtainium" }],
    ["a link the import cannot read", importRefusal,
     importRefusal.errorKey === "problems.import.off"
       ? "Importing from a link is not switched on for this instance."
       : "That is not a link to a model on Printables.",
     importRefusal.errorKey === "problems.import.off" ? "problems.import.off" : "problems.import.notALink"],
    ["a priority that is not one", await refusalOf(member, `/api/stories/${trackStory.id}/priority`, asJson("POST", { priority: "urgent" })),
     "That is not a priority.", "problems.story.notAPriority"],
    ["an empty comment", await refusalOf(member, `/api/stories/${trackStory.id}/comments`, asJson("POST", { body: "  " })),
     "Say something first.", "problems.story.saySomething"],
    ["withdrawing a ticket already printing", printingRefusal,
     `${trackRef} is already printing — ask ${printer} instead.`, "problems.story.alreadyStarted",
     { ref: trackRef, status: "printing", owner: printer }],
    ["moving a declined ticket along", await refusalOf(ownerIn, `/api/stories/${bigStory.id}/advance`, { method: "POST" }),
     "Declined is the end of the line.", "problems.story.endOfLine", { status: "Declined" }],
    ["declining an accepted ticket", await refusalOf(ownerIn, `/api/stories/${flaggedStory.id}/decline`, { method: "POST" }),
     "Cannot decline a story that is already Accepted.", "problems.story.cannotDecline", { status: "Accepted" }],
  ];
  for (const [what, body, english, key, values] of API_REFUSALS) {
    check(`the API refuses ${what} in English, word for word, with the key of its sentence beside it`,
          body.error === english && body.errorKey === key &&
            (values === undefined || JSON.stringify(body.errorValues) === JSON.stringify(values)),
          JSON.stringify(body));
    check(`…and the key, said from en.json, is that English`, formSays("en", body) === english, formSays("en", body));
  }
  // The rest, in process: every sentence the wish schema and the inspection
  // can refuse with, and every toast an action writes, against the English
  // the code wrote before it had a key.
  const sizeRefusals: Refusal[] = [
    ...Object.entries(REJECTION_COPY).map(([reason, error]) => {
      const spoken = rejectionSpoken(reason as keyof typeof REJECTION_COPY);
      return { error, errorKey: spoken.key, errorValues: spoken.values };
    }),
    {
      error: `That file is ${formatBytes(300 * 1024 * 1024)} — the limit is ${formatBytes(MAX_UPLOAD_BYTES)}.`,
      errorKey: "problems.import.tooLarge", errorValues: { size: 300 * 1024 * 1024, limit: MAX_UPLOAD_BYTES },
    },
    ...Object.entries(WISH_MESSAGES).map(([name, error]) => ({ error, errorKey: `problems.wish.${name}` })),
  ];
  const sizesDiffer = sizeRefusals.filter((r) => formSays("en", r) !== r.error || !enSaid.has(r.errorKey as string));
  check(`every refusal of the wish and of the file reads from en.json exactly as the API writes it (${sizeRefusals.length})`,
        sizesDiffer.length === 0, sizesDiffer.map((r) => `${r.errorKey}: "${formSays("en", r)}"`).join(" | "));
  const STATUSES = ["Requested", "Accepted", "Printing", "Delivery", "Done", "Declined"];
  const OLD_SAID: Array<[string, Record<string, string>, string]> = [
    ...STATUSES.slice(0, 5).map((s): [string, Record<string, string>, string] =>
      ["story.toast.advanced", { title: "A bracket", status: enSaid(`ticket.status.${s}`), name: "Ayla" }, `“A bracket” → ${s} · Ayla notified`]),
    ["story.toast.declined", { name: "Ayla" }, "Declined · Ayla notified"],
    ["story.toast.flagged", { name: "Ayla" }, "Flagged · Ayla notified"],
    ["story.toast.flagCleared", { name: "Ayla" }, "Flag cleared · Ayla notified"],
    ["story.toast.withdrawn", { ref: "PPP-101" }, "PPP-101 withdrawn."],
    ["story.toast.commentSent", {}, "Sent"],
    ...["low", "medium", "high"].flatMap((p): Array<[string, Record<string, string>, string]> => [
      ["story.toast.priorityAlready", { to: p }, `Already ${p} priority.`],
      ["story.toast.priorityChanged", { to: p }, `Priority → ${p}.`],
    ]),
    ...["Done", "Declined"].map((s): [string, Record<string, string>, string] =>
      ["problems.story.endOfLine", { status: s }, `${s} is the end of the line.`]),
    ...STATUSES.map((s): [string, Record<string, string>, string] =>
      ["problems.story.cannotDecline", { status: s }, `Cannot decline a story that is already ${s}.`]),
    ...STATUSES.flatMap((from) => STATUSES.map((to): [string, Record<string, string>, string] =>
      ["problems.story.notAStep", { from, to }, `${from} → ${to} is not a step along the flow.`])),
    ...["printing", "delivery", "done"].map((s): [string, Record<string, string>, string] =>
      ["problems.story.alreadyStarted", { ref: "PPP-101", status: s, owner: "Ruben" }, `PPP-101 is already ${s} — ask Ruben instead.`]),
    ...["done", "declined"].map((s): [string, Record<string, string>, string] =>
      ["problems.story.nothingToPrioritise", { ref: "PPP-101", status: s }, `PPP-101 is ${s} — there is nothing left to prioritise.`]),
    ["problems.requeue.tipGone", { tip: "A beer" }, "“A beer” is not a benefit on offer any more — pick one from the list."],
    ["problems.import.printables.status", { status: "503" }, "Printables answered 503. Download the file and upload it here instead."],
    ["problems.import.printables.statusFile", { status: "404" }, "Printables answered 404 for the file. Download the file and upload it here instead."],
  ];
  const saidDiffer = OLD_SAID.filter(([key, values, old]) => enSaid(key, values) !== old);
  check(`every toast and every templated refusal reads from en.json exactly as the code wrote it (${OLD_SAID.length})`,
        saidDiffer.length === 0, saidDiffer.map(([key, values]) => `${key}: "${enSaid(key, values)}"`).join(" | "));

  // And the server actions, as forms with JavaScript off: the address they
  // send the browser back to carries the toast, and the page shows it.
  const formsOf = (html: string) => html.match(/<form\b[\s\S]*?<\/form>/g) ?? [];
  const ticketForms = async (acceptLanguage?: string) => {
    const forms = formsOf(await asMember(`/story/${trackStory.id}`, acceptLanguage));
    return {
      priority: forms.find((f) => f.includes('name="priority"')) ?? "",
      comment: forms.find((f) => f.includes('name="body"')) ?? "",
      withdraw: forms.find((f) => f.includes('name="storyId"') && !f.includes('name="body"') && !f.includes('name="priority"')) ?? "",
    };
  };
  const flagForm = async (acceptLanguage?: string) =>
    formsOf(await asOwner("/queue", acceptLanguage)).find((f) => f.includes(`id="reason-${trackStory.id}"`)) ?? "";
  const toldBy = async (b: Browser, path: string, form: string, values: Record<string, string>, acceptLanguage?: string) => {
    const res = await b.submit(`${APP}${path}`, form, values, acceptLanguage ? { "accept-language": acceptLanguage } : {});
    const at = new URL(res.headers.get("location") ?? "/", APP);
    return { status: res.status, at, said: at.searchParams.get("toast") ?? at.searchParams.get("error") };
  };
  /** The four a member and the owner can be told without changing anything. */
  const actionsSay = async (acceptLanguage?: string) => {
    const forms = await ticketForms(acceptLanguage);
    const unchanged = await toldBy(member, `/story/${trackStory.id}`, forms.priority, { priority: "medium" }, acceptLanguage);
    const empty = await toldBy(member, `/story/${trackStory.id}`, forms.comment, { body: "  " }, acceptLanguage);
    await db.story.update({ where: { id: trackStory.id }, data: { status: "Printing" } });
    const started = await toldBy(member, `/story/${trackStory.id}`, forms.withdraw, {}, acceptLanguage);
    await db.story.update({ where: { id: trackStory.id }, data: { status: "Requested" } });
    const flag = await toldBy(ownerIn, "/queue", await flagForm(acceptLanguage), { reason: "x" }, acceptLanguage);
    return [
      ["a priority set to what it was", unchanged, "story.toast.priorityAlready", { to: "medium" }, `/story/${trackStory.id}`],
      ["an empty comment", empty, "problems.story.saySomething", {}, `/story/${trackStory.id}`],
      ["withdrawing a ticket already printing", started, "problems.story.alreadyStarted",
       { ref: trackRef, status: "printing", owner: printer }, `/story/${trackStory.id}`],
      ["the owner's flag with no reason to speak of", flag, "problems.story.reasonTooShort", {}, "/queue"],
    ] as Array<[string, Awaited<ReturnType<typeof toldBy>>, string, Record<string, string>, string]>;
  };
  const ENGLISH_SAID = [
    "Already medium priority.", "Say something first.", `${trackRef} is already printing — ask ${printer} instead.`,
    "Say what is wrong with it — that is the whole point of a flag.",
  ];
  const englishActions = await actionsSay();
  englishActions.forEach(([what, told, key, values, path], i) => {
    check(`${what}: the action says it in English, word for word`,
          told.status >= 300 && told.status < 400 && told.at.pathname === path && told.said === ENGLISH_SAID[i] && enSaid(key, values) === told.said,
          `${told.status} ${told.at.pathname} "${told.said}"`);
  });
  const shown = visibleText(await (await member.go(englishActions[0]![1].at.toString())).text());
  check("and the page it lands on shows it", shown.includes("Already medium priority."), shown.slice(0, 200));

  // The feature-request board (/frr) — the board, a request, filing one, the
  // owner's triage — reads its words from messages/ too, and what its actions
  // say back is written in the reader's language before it goes in the
  // address. First the board with nothing of hers on it, then three requests
  // of hers, filed three hours ago like the tickets above: one waiting, with
  // a word from the owner; one being built; one declined. Deleted again at
  // the end of this section.
  const frrOfHers = await db.featureRequest.count({ where: { requesterId: aylaRow.id } });
  const frrEmpty = frrOfHers === 0 ? visibleText(await asMember("/frr")) : null;
  const frrAt = new Date(Date.now() - 3 * 3_600_000);
  const frrAsked = await db.featureRequest.create({
    data: {
      title: "Language suite: a dark mode", description: "For the late shift.", requesterId: aylaRow.id,
      priority: "medium", category: "ui", createdAt: frrAt, updatedAt: frrAt,
    },
  });
  const frrBuilding = await db.featureRequest.create({
    data: {
      title: "Language suite: an export", description: "A CSV of the books.", requesterId: aylaRow.id,
      status: "InProgress", priority: "medium", category: "api", createdAt: frrAt, updatedAt: frrAt,
    },
  });
  const frrDeclined = await db.featureRequest.create({
    data: {
      title: "Language suite: a jukebox", description: "Music by the window.", requesterId: aylaRow.id,
      status: "Declined", priority: "low", category: "bug", createdAt: frrAt, updatedAt: frrAt,
    },
  });
  await db.featureComment.create({
    data: { featureId: frrAsked.id, authorId: admin.id, body: "Which pages first?", createdAt: frrAt },
  });
  const FRR_IDS = [frrAsked.id, frrBuilding.id, frrDeclined.id];
  const frrRef = (id: number) => `FRR-${100 + id}`;
  if (frrEmpty === null) {
    console.info(`  skip  she already has ${frrOfHers} feature requests, so the board cannot be seen empty here`);
  } else {
    const missing = [
      "Feature requests", "What you've asked for", "+ New request", "Nothing here yet",
      "The first idea goes on the board the moment you file it.",
    ].filter((s) => !frrEmpty.includes(s));
    check("the feature board with nothing on it: English word for word", missing.length === 0, `missing: ${missing.join(" | ")}`);
  }
  const ENGLISH_FRR: Array<[string, () => Promise<string>, string[]]> = [
    ["the feature board, a member's", () => asMember("/frr"), [
      "Feature requests", "What you've asked for",
      `Ask for a change to Pretty Please Print, and follow it through the same stages a print goes through. ${printer} sees each one and moves it along.`,
      "+ New request", "Priority", "Any", "Low", "Medium", "High", "Status", "Requested", "Accepted", "In progress",
      "Shipped", "Done", "Declined", "Category", "UI", "API", "Bug", "Other", "Apply",
      "waiting on a yes", "agreed, queued", "being built", "released — go and check",
      frrRef(frrAsked.id), "Language suite: a dark mode", "3 hours ago", "Closed", "Language suite: a jukebox",
    ]],
    ["the feature board, filtered to nothing", () => asMember("/frr?status=Shipped"), [
      "Nothing matches those filters", "Clear the filters to see everything.", "Clear",
    ]],
    ["the feature board, the owner's", () => asOwner("/frr"), [
      "Everything asked for", "Triage", "+ New request", `${aylaRow.name} · 3 hours ago`,
    ]],
    ["filing a feature request", () => asMember("/frr/new"), [
      "← Back to requests", "New request", "Ask for a feature",
      `Say what you are hoping for and why. ${printer} sees it on the board and takes it from there.`,
      "Title", "What & why", "Priority", "Low", "Medium", "High", "Category", "UI", "API", "Bug", "Other",
      "File the request",
    ]],
    ["filing one, refused", () => asMember("/frr/new?error=Language+suite"), ["Hold on", "Language suite"]],
    ["a member's feature request, just filed", () => asMember(`/frr/${frrAsked.id}?sent=1`), [
      "← Back to requests", frrRef(frrAsked.id), "Requested", "Medium", "UI", "Language suite: a dark mode",
      "For the late shift.", "Asked by", aylaRow.name, "Priority", "Category", "Filed", "3 hours ago",
      "Change priority", "Low", "High", "Set", "Where it’s at", "Accepted", "In progress", "Shipped", "Done",
      "now", "waiting", "Withdraw this request",
      "This removes it and its conversation. Only while nobody has started on it.", "Yes, withdraw it",
      "Talk it over", `${admin.name} · the printer · 3 hours ago`, "Which pages first?",
      "Add to the conversation", "Send", `Filed · ${printer} has been notified`,
    ]],
    ["one being built, hers and the owner's", async () =>
      (await asMember(`/frr/${frrBuilding.id}`)) + (await asOwner(`/frr/${frrBuilding.id}`)), [
      "In progress", "API", "cleared", "now", "waiting", "Nothing said yet", "Move it along", "Move to Shipped",
    ]],
    ["a declined one, hers and the owner's", async () =>
      (await asMember(`/frr/${frrDeclined.id}`)) + (await asOwner(`/frr/${frrDeclined.id}`)), [
      "Declined", "Low", "Bug", "This one was declined 3 hours ago.", "Move it along", "Declined — nothing further",
    ]],
    ["the owner's copy of a request, with a refusal", () => asOwner(`/frr/${frrAsked.id}?error=Language+suite`), [
      "This one needs a yes", "Hold on", "Language suite", "Accept it", "Decline",
      "This closes it. The requester is told.", "Yes, decline it", "Talk it over",
    ]],
    ["the owner's triage", () => asOwner("/frr/queue"), [
      "Feature requests", "Requests to triage", "Priority", "Any", "Status", "Category", "Apply", "Waiting on you",
      frrRef(frrAsked.id), "Medium", "UI", "Language suite: a dark mode", "For the late shift.",
      `${aylaRow.name} · 3 hours ago`, "Accept it", "Decline", "This closes it. The requester is told.",
      "Yes, decline it", "In flight", frrRef(frrBuilding.id), "In progress", "Language suite: an export",
      "Move to Shipped",
    ]],
    ["the owner's triage, nothing in flight", () => asOwner("/frr/queue?status=Requested"), [
      "Waiting on you", "In flight", "Nothing accepted and in progress", "Clear",
    ]],
  ];
  for (const [what, load, english] of ENGLISH_FRR) {
    const text = visibleText(await load());
    const missing = english.filter((s) => !text.includes(s));
    check(`${what}: with no Accept-Language, English word for word`, missing.length === 0,
          `missing: ${missing.join(" | ")}`);
  }
  const frrMemberPage = unescapeHtml(await asMember(`/frr/${frrAsked.id}`));
  const frrOwnerPage = unescapeHtml(await asOwner(`/frr/${frrAsked.id}`));
  const frrForm = unescapeHtml(await asMember("/frr/new"));
  check("and in their attributes: the reply box names the owner or asks a question, the form's placeholders",
        frrMemberPage.includes(`placeholder="Reply to ${printer}…"`) &&
          frrOwnerPage.includes('placeholder="Ask a question, or say what you changed…"') &&
          frrForm.includes('placeholder="A short summary"') &&
          frrForm.includes(`placeholder="What you'd like, and what it would let you do."`));
  for (const header of ["en-GB,en;q=0.9", "x-klingon"]) {
    const paths: Array<[(p: string, h?: string) => Promise<string>, string]> = [
      [asMember, "/frr"], [asMember, "/frr/new"], [asMember, `/frr/${frrAsked.id}`], [asOwner, "/frr/queue"],
    ];
    const same = await Promise.all(paths.map(([as, p]) => as(p, header)));
    const plainFrr = await Promise.all(paths.map(([as, p]) => as(p)));
    const differ = same.findIndex((page, i) => visibleText(page) !== visibleText(plainFrr[i]!) || htmlLang(page) !== "en");
    check(`Accept-Language "${header}": the feature board, a request, the form and the triage read exactly the same English`,
          differ < 0, differ < 0 ? "" : firstDifference(visibleText(plainFrr[differ]!), visibleText(same[differ]!)));
  }

  // What the board's actions say back. They redirect with a sentence in the
  // address (`?toast=`, `?error=`), written in the language of whoever
  // pressed the button: a member's choice, or the owner's browser. Each form
  // is taken once off an English page — their hidden fields do not depend on
  // the language — and posted as a browser without JavaScript posts it. A
  // refusal is provoked by changing the id the form carries. Every change is
  // put back, and the notifications they raise are cleared, so the next
  // language sees the same thing.
  const frrForms = {
    priority: formContaining(frrMemberPage, 'name="priority"') ?? "",
    comment: formContaining(frrMemberPage, 'name="featureId"') ?? "",
    withdraw: formContaining(frrMemberPage, "Yes, withdraw it") ?? "",
    file: formContaining(frrForm, 'name="description"') ?? "",
    advance: formContaining(frrOwnerPage, "Accept it") ?? "",
    decline: formContaining(frrOwnerPage, "Yes, decline it") ?? "",
  };
  check("the board's forms are all there to post", Object.values(frrForms).every((f) => f !== ""),
        Object.entries(frrForms).filter(([, f]) => f === "").map(([k]) => k).join(", "));
  const frrPost = async (who: Browser, path: string, form: string, values: Record<string, string>, acceptLanguage?: string) => {
    const body = new FormData();
    for (const tag of form.match(/<input\b[^>]*>/g) ?? []) {
      if (!tag.includes('type="hidden"')) continue;
      const name = /name="([^"]*)"/.exec(tag)?.[1];
      const value = /value="([^"]*)"/.exec(tag)?.[1] ?? "";
      if (name) body.append(unescapeHtml(name), unescapeHtml(value));
    }
    for (const [k, v] of Object.entries(values)) body.set(k, v);
    const res = await who.raw(`${APP}${path}`, {
      method: "POST", body, headers: acceptLanguage ? { "accept-language": acceptLanguage } : {},
    });
    const query = new URLSearchParams((res.headers.get("location") ?? "").split("?")[1] ?? "");
    return query.get("toast") ?? query.get("error") ?? `(status ${res.status}, no sentence)`;
  };
  const frrSaysBack = async (memberAsks?: string, ownerAsks?: string) => {
    const said = {
      priority: await frrPost(member, `/frr/${frrAsked.id}`, frrForms.priority, { priority: "high" }, memberAsks),
      unchanged: await frrPost(member, `/frr/${frrAsked.id}`, frrForms.priority, { priority: "high" }, memberAsks),
      comment: await frrPost(member, `/frr/${frrAsked.id}`, frrForms.comment, { body: "Language suite: a reply" }, memberAsks),
      withdrawRefused: await frrPost(member, `/frr/${frrAsked.id}`, frrForms.withdraw, { id: String(frrBuilding.id) }, memberAsks),
      titleRefused: await frrPost(member, "/frr/new", frrForms.file,
        { title: "ab", description: "Language suite", priority: "medium", category: "other" }, memberAsks),
      advanced: await frrPost(ownerIn, `/frr/${frrAsked.id}`, frrForms.advance, {}, ownerAsks),
      declineRefused: "",
      declined: "",
    };
    await db.featureRequest.update({ where: { id: frrAsked.id }, data: { status: "Requested", priority: "medium" } });
    said.declineRefused = await frrPost(ownerIn, `/frr/${frrAsked.id}`, frrForms.decline, { id: String(frrBuilding.id) }, ownerAsks);
    said.declined = await frrPost(ownerIn, `/frr/${frrAsked.id}`, frrForms.decline, {}, ownerAsks);
    await db.featureRequest.update({ where: { id: frrAsked.id }, data: { status: "Requested", updatedAt: frrAt } });
    await db.featureComment.deleteMany({ where: { featureId: frrAsked.id, body: "Language suite: a reply" } });
    await db.notification.deleteMany({ where: { featureId: { in: FRR_IDS } } });
    return said;
  };
  // In English, byte for byte as the actions wrote it before.
  const frrEnglish = await frrSaysBack();
  const FRR_SAID_ENGLISH: Record<keyof typeof frrEnglish, string> = {
    priority: "Priority → high.",
    unchanged: "Already high priority.",
    comment: "Sent",
    withdrawRefused: `${frrRef(frrBuilding.id)} is already in progress — ask ${printer} instead.`,
    titleRefused: "Give it a title — a few words is plenty.",
    advanced: `“Language suite: a dark mode” → Accepted · ${aylaRow.name} notified`,
    declineRefused: "Cannot decline a request that is already In progress.",
    declined: `Declined · ${aylaRow.name} notified`,
  };
  const frrWrong = (Object.keys(FRR_SAID_ENGLISH) as Array<keyof typeof frrEnglish>)
    .filter((k) => frrEnglish[k] !== FRR_SAID_ENGLISH[k]);
  check("what the board's actions say back, and their refusals, are the same English sentences",
        frrWrong.length === 0, frrWrong.map((k) => `${k}: "${frrEnglish[k]}" against "${FRR_SAID_ENGLISH[k]}"`).join(" | "));
  // The owner's words on the board, read off the catalogue as the track's
  // are: the triage (`frr.queue`), the owner's controls
  // (`frr.ownerControls`), and every `….owner` line the board and the
  // conversation pick for the owner.
  const FRR_OWNER_ONLY = [
    ...leavesOf("frr.queue"),
    ...leavesOf("frr.ownerControls"),
    ...[...leavesOf("frr"), ...leavesOf("conversation")].filter((k) => k.endsWith(".owner")),
  ];
  const frrSaid = (code: string, key: string, values: Record<string, string> = {}) =>
    (createTranslator({ locale: code, messages: layOver(code, catalogue(code)) as never }) as unknown as
      (key: string, values: Record<string, string>) => string)(key, values);

  // Two items in her Activity menu, for the times the header writes beside
  // them: one from three hours ago, one from just now. The menu opens on the
  // client, so the strings are in the page's payload rather than its text.
  const TIMED = "Language suite: a timed notification";
  await db.notification.createMany({
    data: [
      { recipientId: aylaRow.id, text: TIMED, createdAt: new Date(Date.now() - 3 * 3_600_000) },
      { recipientId: aylaRow.id, text: TIMED, createdAt: new Date() },
    ],
  });
  const threeHoursAgo = (code: string) =>
    code === "en" ? "3 hours ago" : new Intl.RelativeTimeFormat(code, { numeric: "auto" }).format(-3, "hour");

  // And one stored the way `notify` stores it: the English sentence, and the
  // key and values it is said from — the status as its code. The panel says
  // it in her language; the timed ones above, which have no key (every row
  // from before keys were stored), and two whose key cannot be used, show
  // their stored English in every language. What each language says is
  // formatted here from its own file, laid over English, not by the app.
  const { notificationText, storedMessage } = await import("../src/lib/notification-message");
  const { english } = await import("../src/i18n/catalogue");
  // A title with every character the page's payload escapes, so that the
  // checks below compare what the menu is handed, not how it is spelt there.
  const KEYED = {
    key: "storyMoved",
    values: { actor: "Ruben", title: `Language suite: a "keyed" <bracket> & clip`, status: "Printing" },
  } as const;
  const keyedText = notificationText(english, KEYED);
  const keyed = await db.notification.create({
    data: { recipientId: aylaRow.id, text: keyedText, ...storedMessage(KEYED) },
  });
  const UNUSABLE = ["Language suite: a key this version does not have", "Language suite: values missing"];
  await db.notification.createMany({
    data: [
      { recipientId: aylaRow.id, text: UNUSABLE[0]!, messageKey: "storyTeleported", messageValues: KEYED.values },
      { recipientId: aylaRow.id, text: UNUSABLE[1]!, messageKey: "storyMoved", messageValues: { actor: "Ruben" } },
    ],
  });
  const keyedIn = (code: string) =>
    (createTranslator({ locale: code, messages: layOver(code, catalogue(code)) as never }) as unknown as
      (key: string, values: Record<string, string>) => string)(`notification.${KEYED.key}`, KEYED.values);
  check("the stored notification says, in English, exactly the sentence stored with it", keyedIn("en") === keyedText,
        `${keyedIn("en")} against ${keyedText}`);
  // What the page hands its client components, decoded: the RSC payload is
  // pushed as JavaScript string literals (`self.__next_f.push([1,"…"])`),
  // with `"`, `\`, `<`, `>` and `&` escaped, and inside it props are JSON. So a
  // sentence the menu is given is in the decoded payload as a JSON string,
  // whatever characters a translation or a title puts in it.
  const payloadOf = (html: string) =>
    [...html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)].map((m) => JSON.parse(m[1]!) as string).join("");
  const handed = (html: string, text: string) => payloadOf(html).includes(JSON.stringify(text));

  for (const code of CODES) {
    // Another language for the browser to ask for, so a preference that is
    // honoured is told apart from a browser that happens to agree.
    const other = CODES.find((c) => c !== code) ?? "qaa";

    const signin = await signinIn(code);
    const signinText = visibleText(signin);
    const signinMissing = missingWords(code, signinText, ["authShell.sign", "signin.kicker", "signin.title", "signin.form.submit"]);
    check(`[${code}] Accept-Language "${code}": the sign-in page is in it, under lang="${code}"`,
          htmlLang(signin) === code && signinMissing.length === 0,
          `lang=${htmlLang(signin)}; missing ${signinMissing.map((k) => `${k} "${words(code, k)}"`).join(", ")}`);
    const signinLeaks = leakedWords(code, signin, HEADER_ONLY);
    check(`[${code}] and its source carries none of the header's words in that language`,
          signinLeaks.length === 0, signinLeaks.join(", "));
    if (!code.includes("-")) {
      const regional = await signinIn(`qaa, ${code}-ZZ;q=0.8, ${other};q=0.5`);
      check(`[${code}] a regional variant with no file of its own gets "${code}", by quality`,
            htmlLang(regional) === code, `lang=${htmlLang(regional)}`);
    }
    if (code !== "en") {
      const refusedLang = await signinIn(`${code};q=0, en;q=0.5`);
      check(`[${code}] "${code};q=0" is never served`, htmlLang(refusedLang) === "en", `lang=${htmlLang(refusedLang)}`);
      const upper = await signinIn(`${code};Q=0.9, en;q=0.5`);
      check(`[${code}] "Q=" counts as "q=" (RFC 9110: case-insensitive)`, htmlLang(upper) === code, `lang=${htmlLang(upper)}`);
    }

    const ownerPage = await queue(code);
    const ownerMissing = missingWords(code, visibleText(ownerPage), [...OWNER_NAV, "header.activity.button"]);
    check(`[${code}] the owner's header follows the browser: lang="${code}", its navigation in it`,
          htmlLang(ownerPage) === code && ownerMissing.length === 0,
          `lang=${htmlLang(ownerPage)}; missing ${ownerMissing.map((k) => words(code, k)).join(" | ")}`);
    check(`[${code}] and its label for assistive technology`,
          unescapeHtml(ownerPage).includes(`aria-label="${words(code, "header.home")}"`));

    await db.user.update({ where: { id: aylaRow.id }, data: { preferredLocale: code } });
    const chosen = await board(other);
    const memberMissing = missingWords(code, visibleText(chosen), MEMBER_NAV);
    check(`[${code}] a member who chose it gets it, though the browser asks for "${other}"`,
          htmlLang(chosen) === code && memberMissing.length === 0,
          `lang=${htmlLang(chosen)}; missing ${memberMissing.map((k) => words(code, k)).join(" | ")}`);
    check(`[${code}] the header's times are in it: "${threeHoursAgo(code)}", "${words(code, "time.justNow")}"`,
          chosen.includes(threeHoursAgo(code)) && chosen.includes(words(code, "time.justNow")) &&
            (code === "en" || !chosen.includes("3 hours ago")),
          (chosen.match(/"when":"[^"]*"/g) ?? chosen.match(/when[^,]{0,40}/g) ?? []).slice(0, 4).join(" "));
    const memberLeaks = leakedWords(code, chosen, OWNER_ONLY);
    check(`[${code}] and the owner's words in it are nowhere in the member's page source`,
          memberLeaks.length === 0, memberLeaks.map((k) => `${k} "${words(code, k)}"`).join(", "));
    // Handed to the menu as finished strings, so in the page's payload.
    const sentence = keyedIn(code);
    check(`[${code}] her Activity panel says a stored notification in it: "${sentence}"`,
          handed(chosen, sentence) && (sentence === keyedText || !handed(chosen, keyedText)),
          (payloadOf(chosen).match(/"text":"[^"]{0,90}/g) ?? []).slice(0, 5).join(" "));
    check(`[${code}] and one with no key, or a key it cannot use, in the English it stored — never a key's name`,
          handed(chosen, TIMED) && UNUSABLE.every((u) => handed(chosen, u)) &&
            !payloadOf(chosen).includes("notification.story") && !chosen.includes("storyTeleported"));
    // The JSON API stays English: the same item, field for field and byte for
    // byte, whatever language its reader chose and their browser asks for.
    const feed = (await (await member.go(`${APP}/api/notifications`, { headers: { "accept-language": other } })).json()) as
      { notifications?: unknown[] };
    const item = feed.notifications?.find((n) => (n as { id?: string }).id === keyed.id);
    const expected = { id: keyed.id, storyId: null, ref: null, text: keyedText, read: false, createdAt: keyed.createdAt.toISOString() };
    check(`[${code}] while /api/notifications returns it as it always has, in English`,
          JSON.stringify(item) === JSON.stringify(expected), JSON.stringify(item));

    // The print-request track, for the member who chose the language: the
    // rail, her ticket and the form, each with words read from the file —
    // the viewer's and the form's drawn by client components, so these also
    // show that their screens sent them their groups. And in the source of
    // each, none of the pass's words or the owner's controls, nor a line
    // the server says only to the owner: those are never in a client group.
    const trackPages: Array<[string, string, string[]]> = [
      ["the rail", chosen, ["board.title", "board.order", "ticket.status.Requested", "ticket.status.Printing"]],
      ["her ticket", await asMember(`/story/${trackStory.id}`, other), [
        "story.back", "story.whereItsAt", "story.facts.askedBy", "ticket.status.Requested", "ticket.priority.medium",
        "conversation.title", "withdraw.summary", "requeue.hint", "viewer.warming",
      ]],
      ["the request form", await asMember("/upload", other), [
        "upload.kicker", "upload.form.whatIsIt", "upload.form.howMany", "upload.form.typeNumber", "ticket.priority.high",
      ]],
    ];
    for (const [what, page, keys] of trackPages) {
      const missing = missingWords(code, visibleText(page), keys);
      check(`[${code}] ${what} is in it too`, htmlLang(page) === code && missing.length === 0,
            `lang=${htmlLang(page)}; missing ${missing.map((k) => `${k} "${words(code, k)}"`).join(", ")}`);
      const source = unescapeHtml(page).replace(/\s+/g, " ");
      // Never a check of nothing: English has some twenty such lines, the
      // owner's controls thirteen of them.
      const lookedFor = TRACK_OWNER_ONLY.filter((k) => readable(code, k));
      const leaks = lookedFor.filter((k) => appears(source, words(code, k)));
      check(`[${code}] …and its source carries none of the pass's or the owner's words in it (${lookedFor.length} looked for)`,
            lookedFor.length >= 10 && leaks.length === 0, leaks.map((k) => `${k} "${words(code, k)}"`).join(", "));
    }
    // What the track says back, in it: each action's toast or refusal is the
    // catalogue's sentence in her language (the owner's, in his browser's),
    // read from the file; the API's refusals are said in it by the form's own
    // code; and the form was sent the words to say them with.
    const saidHere = saidIn(code);
    for (const [what, told, key, values] of await actionsSay(code)) {
      const expected = saidHere(key, values);
      check(`[${code}] ${what}: the action says it in it — "${expected}"`, told.said === expected, `"${told.said}"`);
    }
    const refusalsDiffer = API_REFUSALS.filter(([, body]) =>
      formSays(code, body) !== saidHere(body.errorKey as string, body.errorValues as never));
    check(`[${code}] the API's refusals, said by the form's code, are its sentences in it (${API_REFUSALS.length})`,
          refusalsDiffer.length === 0,
          refusalsDiffer.map(([what, body]) => `${what}: "${formSays(code, body)}"`).join(" | "));
    const formPage = trackPages[2]![1];
    const SENT_REFUSALS = ["problems.wish.productionRun", "problems.upload.rejected.empty", "problems.requeue.offShelf",
                           "problems.api.ourEnd", "problems.import.printables.unreachable"];
    const ownOrEnglish = (k: string) => {
      const own = at(catalogue(code), k);
      return typeof own === "string" && own !== "" ? own : (at(catalogue("en"), k) as string);
    };
    const unsent = SENT_REFUSALS.filter((k) => !handed(formPage, ownOrEnglish(k)));
    check(`[${code}] and the request form is sent the words it says them with`, unsent.length === 0, unsent.join(", "));
    const sentTexts = new Set(PROBLEM_GROUPS.filter((g) => g !== "story").flatMap((g) => leavesOf(`problems.${g}`)).map(ownOrEnglish));
    const kept = leavesOf("problems.story")
      .filter((k) => readable(code, k) && !sentTexts.has(ownOrEnglish(k)) && handed(formPage, ownOrEnglish(k)));
    check(`[${code}] …but none of a ticket's, which only a server action says`, kept.length === 0, kept.join(", "));
    const passMissing = missingWords(code, visibleText(ownerPage), [
      "queue.kicker", "queue.waitingOnYou", "queue.rest", "ownerControls.accept", "ownerControls.decline",
      "ticket.priority.medium",
    ]);
    check(`[${code}] the pass is in it as well, for the owner whose browser asks for it`, passMissing.length === 0,
          passMissing.map((k) => `${k} "${words(code, k)}"`).join(", "));

    // The feature-request board, for the member who chose the language: the
    // board, her request and the form, with words read from the file, and in
    // the source of each none of the owner's words in it — the triage, the
    // owner's controls, a line said only to the owner. Then the triage, for
    // the owner whose browser asks for it.
    const frrBoard = await asMember("/frr", other);
    const frrPages: Array<[string, string, string[]]> = [
      ["the feature board", frrBoard, [
        "frr.kicker", "frr.board.title.member", "frr.board.newRequest", "frr.filter.apply", "frr.status.InProgress",
        "frr.board.rail.Accepted", "frr.category.ui", "ticket.priority.medium", "frr.board.closed",
      ]],
      ["her feature request", await asMember(`/frr/${frrAsked.id}`, other), [
        "frr.back", "frr.status.Requested", "frr.detail.askedBy", "frr.detail.whereItsAt", "frr.detail.step.now",
        "frr.detail.withdraw", "frr.detail.withdrawHelp", "conversation.title", "conversation.send",
      ]],
      ["filing a feature request", await asMember("/frr/new", other), [
        "frr.new.title", "frr.new.titleLabel", "frr.new.description", "frr.new.submit", "frr.category.other",
        "ticket.priority.high",
      ]],
    ];
    for (const [what, page, keys] of frrPages) {
      const missing = missingWords(code, visibleText(page), keys);
      check(`[${code}] ${what} is in it too`, htmlLang(page) === code && missing.length === 0,
            `lang=${htmlLang(page)}; missing ${missing.map((k) => `${k} "${words(code, k)}"`).join(", ")}`);
      const source = unescapeHtml(page).replace(/\s+/g, " ");
      const lookedFor = FRR_OWNER_ONLY.filter((k) => readable(code, k));
      const leaks = lookedFor.filter((k) => appears(source, words(code, k)));
      check(`[${code}] …and its source carries none of the triage's or the owner's words in it (${lookedFor.length} looked for)`,
            lookedFor.length >= 10 && leaks.length === 0, leaks.map((k) => `${k} "${words(code, k)}"`).join(", "));
    }
    check(`[${code}] the board's times are in it: "${threeHoursAgo(code)}"`,
          visibleText(frrBoard).includes(threeHoursAgo(code)) && (code === "en" || !frrBoard.includes("3 hours ago")));
    const triageMissing = missingWords(code, visibleText(await asOwner("/frr/queue", code)), [
      "frr.queue.title", "frr.queue.waiting", "frr.queue.inFlight", "frr.ownerControls.accept",
      "frr.ownerControls.decline", "frr.status.InProgress", "ticket.priority.medium",
    ]);
    check(`[${code}] the triage is in it as well, for the owner whose browser asks for it`, triageMissing.length === 0,
          triageMissing.map((k) => `${k} "${words(code, k)}"`).join(", "));
    // What the actions say back, in it: hers in the language she chose though
    // her browser asks for another, the owner's in his browser's. Each
    // expected sentence is formatted here from the file, laid over English.
    const frrBack = await frrSaysBack(other, code);
    const high = frrSaid(code, "ticket.priority.high").toLocaleLowerCase(code);
    const FRR_SAID: Record<keyof typeof frrBack, string> = {
      priority: frrSaid(code, "frr.toast.priorityChanged", { priority: high }),
      unchanged: frrSaid(code, "frr.toast.priorityUnchanged", { priority: high }),
      comment: frrSaid(code, "frr.toast.sent"),
      withdrawRefused: frrSaid(code, "frr.problems.alreadyStarted.InProgress", { ref: frrRef(frrBuilding.id), owner: printer }),
      titleRefused: frrSaid(code, "frr.problems.titleShort"),
      advanced: frrSaid(code, "frr.toast.advanced", {
        title: "Language suite: a dark mode", status: frrSaid(code, "frr.status.Accepted"), name: aylaRow.name,
      }),
      declineRefused: frrSaid(code, "frr.problems.cannotDecline.InProgress"),
      declined: frrSaid(code, "frr.toast.declined", { name: aylaRow.name }),
    };
    const frrOff = (Object.keys(FRR_SAID) as Array<keyof typeof frrBack>).filter((k) => frrBack[k] !== FRR_SAID[k]);
    check(`[${code}] what the board's actions say back is in it: "${frrBack.priority}", "${frrBack.withdrawRefused}"`,
          frrOff.length === 0, frrOff.map((k) => `${k}: "${frrBack[k]}" against "${FRR_SAID[k]}"`).join(" | "));

    // A language saved and since removed — here, one there never was.
    await db.user.update({ where: { id: aylaRow.id }, data: { preferredLocale: "qaa" } });
    const passedOver = await board(code);
    check(`[${code}] a stored language with no file is passed over for the browser's`,
          htmlLang(passedOver) === code, `lang=${htmlLang(passedOver)}`);
  }
  await db.user.update({ where: { id: aylaRow.id }, data: { preferredLocale: null } });
  await db.notification.deleteMany({ where: { recipientId: aylaRow.id, text: { in: [TIMED, keyedText, ...UNUSABLE] } } });
  await db.story.deleteMany({ where: { id: { in: [trackStory.id, flaggedStory.id, bigStory.id] } } });
  await db.notification.deleteMany({ where: { featureId: { in: FRR_IDS } } });
  await db.featureRequest.deleteMany({ where: { id: { in: FRR_IDS } } });

  // The picker on /me: the files, each in its own name, and nothing else.
  const mePage = async () => (await member.go(`${APP}/me`)).text();
  const pickerOf = (html: string) => formContaining(html, 'name="locale"') ?? "";
  const picker = pickerOf(await mePage());
  const options = [...picker.matchAll(/<option\b([^>]*)>([^<]*)<\/option>/g)].map((m) => ({
    value: /value="([^"]*)"/.exec(m[1]!)?.[1],
    lang: /lang="([^"]*)"/.exec(m[1]!)?.[1],
    label: unescapeHtml(m[2]!),
  }));
  check("/me offers \"Follow my browser\" and then exactly the files in messages/",
        JSON.stringify(options.map((o) => o.value)) === JSON.stringify(["", ...CODES]),
        JSON.stringify(options.map((o) => o.value)));
  check("each by its name in itself, marked as that language",
        options.slice(1).every((o) => o.lang === o.value && o.label === languageName(o.value!) && o.label !== o.value),
        options.map((o) => `${o.value}=${o.label}`).join(", "));
  check("with no choice made, \"Follow my browser\" is the one selected",
        /<option[^>]*value=""[^>]*selected/.test(picker));

  for (const code of CODES) {
    const saved = await member.submit(`${APP}/me`, pickerOf(await mePage()), { locale: code });
    const stored = (await db.user.findUniqueOrThrow({ where: { id: aylaRow.id } })).preferredLocale;
    check(`[${code}] choosing it on /me is saved`, saved.status >= 300 && saved.status < 400 && stored === code,
          `status ${saved.status}, stored ${stored}`);
    const after = await mePage();
    check(`[${code}] and the page comes back in it`,
          htmlLang(after) === code && visibleText(after).includes(words(code, "me.language.heading")) &&
            new RegExp(`<option[^>]*value="${code}"[^>]*selected`).test(pickerOf(after)),
          `lang=${htmlLang(after)}`);
  }
  const followed = await member.submit(`${APP}/me`, pickerOf(await mePage()), { locale: "" });
  check("\"Follow my browser\" stores no choice",
        followed.status >= 300 && followed.status < 400 &&
          (await db.user.findUniqueOrThrow({ where: { id: aylaRow.id } })).preferredLocale === null);
  for (const forged of ["qaa", "../en", "EN", " en", "__proto__"]) {
    const refusedSave = await member.submit(`${APP}/me`, pickerOf(await mePage()), { locale: forged });
    check(`a posted "${forged}", which the page never offered, is refused and nothing is saved`,
          (refusedSave.headers.get("location") ?? "").includes("language=refused") &&
            (await db.user.findUniqueOrThrow({ where: { id: aylaRow.id } })).preferredLocale === null,
          `${refusedSave.status} ${refusedSave.headers.get("location")}`);
  }
  check("and the page says so",
        visibleText(await (await member.go(`${APP}/me?language=refused`)).text()).includes(words("en", "me.language.refused")));

  // The default the owner saves on /admin/settings: what a visitor gets whose
  // browser asks for nothing the app has — unless DEFAULT_LOCALE pins it on
  // the stack under test, which the page says by locking the field.
  const pinnedByEnv = /data-setting="defaultLocale" data-locked="true"/.test(
    await (await ownerIn.go(`${APP}/admin/settings`)).text(),
  );
  const saveDefault = (defaultLocale: string) =>
    db.instanceSettings.upsert({ where: { id: "instance" }, create: { id: "instance", defaultLocale }, update: { defaultLocale } });
  if (pinnedByEnv) {
    console.info("  skip  DEFAULT_LOCALE is set on the stack under test, so a default saved on the settings page is not in force");
  } else {
    try {
      for (const code of CODES.filter((c) => c !== "en")) {
        await saveDefault(code);
        const stranger = await signinIn("qaa");
        check(`[${code}] saved as the instance's default, it is what a browser asking for nothing the app has gets`,
              htmlLang(stranger) === code && visibleText(stranger).includes(words(code, "signin.title")),
              `lang=${htmlLang(stranger)}`);
        check(`[${code}] …and a browser sending only "*"`, htmlLang(await signinIn("*")) === code);
        check(`[${code}] …while one asking for English still gets English`, htmlLang(await signinIn("en")) === "en");
        check(`[${code}] …and one that refused "${code}" gets English`, htmlLang(await signinIn(`${code};q=0`)) === "en");
      }
      await saveDefault("qaa");
      check("a saved default naming no file in messages/ is passed over: English", htmlLang(await signinIn("qaa")) === "en");
    } finally {
      await db.instanceSettings.deleteMany();
    }
  }

  // The instance default and the order, in process: the stack under test sets
  // no DEFAULT_LOCALE, so that English stays what every suite reads.
  const savedDefault = process.env.DEFAULT_LOCALE;
  const logged: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    for (const code of CODES) {
      process.env.DEFAULT_LOCALE = code;
      check(`[${code}] DEFAULT_LOCALE="${code}" is the instance default`, (await instanceLocale()) === code);
      check(`[${code}] which comes after the person and the browser, and before English`,
            resolveLocale({ preference: null, acceptLanguage: "qaa", instanceDefault: code, offered: CODES }) === code &&
              resolveLocale({ preference: null, acceptLanguage: "en", instanceDefault: code, offered: CODES }) === "en" &&
              resolveLocale({ preference: "en", acceptLanguage: code, instanceDefault: code, offered: CODES }) === "en");
      check(`[${code}] the Mail page links an English preview with ?locale=en when the default is "${code}", and the preview honours it`,
            (await previewLocaleQuery("en")) === (code === "en" ? "" : "?locale=en") &&
              (await previewLocaleQuery(code)) === "" &&
              (await voiceFor("en")).lang === "en" && (await voiceFor(null)).lang === code);
      if (code === "en") continue;
      check(`[${code}] a browser that refused "${code}" is not served it as the default: English`,
            resolveLocale({ preference: null, acceptLanguage: `${code};q=0`, instanceDefault: code, offered: CODES }) === "en" &&
              resolveLocale({ preference: null, acceptLanguage: `*;q=0, qaa`, instanceDefault: code, offered: CODES }) === "en");
      check(`[${code}] …and English, the complete one, when it refused English too`,
            resolveLocale({ preference: null, acceptLanguage: `${code};q=0, en;q=0`, instanceDefault: code, offered: CODES }) === "en");
      check(`[${code}] a regional range does not reach a language refused by name ("${code}-ZZ, ${code};q=0")`,
            negotiate(`${code}-ZZ, ${code};q=0`, CODES).locale === null &&
              negotiate(`${code}-ZZ, *;q=0`, CODES).locale === code);
    }
    delete process.env.DEFAULT_LOCALE;
    check("with no DEFAULT_LOCALE, an English preview's link carries no ?locale=, as before",
          (await previewLocaleQuery("en")) === "");

    // A translated message next-intl cannot format is English, never its key.
    const brokenAt = CODES.find((c) => c !== "en") ?? "fr";
    const laid = layOver(brokenAt, { mail: { notification: { greeting: "SALUT {name", openRef: "OUVRIR {ref}" } } });
    const englishMail = (catalogue("en") as { mail: { notification: { greeting: string } } }).mail.notification;
    check("a translated message that cannot be formatted is laid over as English, the others kept",
          laid.mail.notification.greeting === englishMail.greeting && laid.mail.notification.openRef === "OUVRIR {ref}");
    check("…and said once in the log, naming the key",
          logged.filter((l) => l.includes("mail.notification.greeting cannot be formatted")).length === 1, logged.join(" | "));
    layOver(brokenAt, { mail: { notification: { greeting: "SALUT {name" } } });
    check("…once, however often it is loaded",
          logged.filter((l) => l.includes("mail.notification.greeting cannot be formatted")).length === 1);
    check("what a page shows for a message that still fails is its English, not its key",
          pageMessageHandling.getMessageFallback({ namespace: "signin", key: "title", error: { code: "FORMATTING_ERROR" } }) ===
            words("en", "signin.title"));
    process.env.DEFAULT_LOCALE = "qaa";
    const first = await instanceLocale();
    const second = await instanceLocale();
    check("DEFAULT_LOCALE naming no file in messages/ is ignored rather than fatal", first === null && second === null);
    check("…with one warning in the log, not one per request",
          logged.filter((l) => l.includes('DEFAULT_LOCALE="qaa" is ignored')).length === 1, logged.join(" | "));
    process.env.DEFAULT_LOCALE = "not a language";
    check("…and so is one that is not a language tag at all", (await instanceLocale()) === null);
  } finally {
    console.warn = realWarn;
    if (savedDefault === undefined) delete process.env.DEFAULT_LOCALE;
    else process.env.DEFAULT_LOCALE = savedDefault;
  }

  // ------------------------------------------------------------------------
  section("15b. the owner's back office: English word for word, and every file in messages/");
  // Materials, Benefits, the guest list, By person and the audit log read
  // their words from messages/ (`adminCatalog`, `adminBenefits`,
  // `adminInvites`, `adminPrints`, `adminAudit`), and so do the sentences
  // their actions send back. All of it is the owner's alone: no client group
  // carries it, and the client components on these pages are handed their
  // words as props. A fixture for every line a page draws only sometimes —
  // a material with no colours and one off the shelf, a gradient and a
  // "whatever" colour, a retired tip, a suspended member, an invitation
  // still open, a ticket of hers — removed again at the end.
  const { INVITE_TTL_DAYS } = await import("../src/lib/invites");
  const { RESET_TTL_MINUTES } = await import("../src/lib/password-reset");
  const { formatBytes } = await import("../src/lib/upload-limits");
  // REFUSAL_ACTIONS in src/lib/dashboard.ts, which is server-only and cannot
  // be imported here; the panels are counted the way it counts them.
  const REFUSAL_ACTIONS = ["invite.rejected", "upload.rejected", "file.refused", "auth.sso_link_refused"];
  const SUITE_PLA = "Suite PLA";
  const pla = await db.catalogMaterial.create({
    data: {
      name: SUITE_PLA, sortOrder: 900,
      colors: {
        create: [
          { name: "Slate", hex: "#4a5d78", style: "#4a5d78", mode: "solid", sortOrder: 0 },
          { name: "Sunset", hex: "#e4322f", style: "linear-gradient(135deg, #e4322f, #f6c945)", mode: "gradient", sortOrder: 1 },
          { name: "Surprise", hex: "#b6bcc2", style: "linear-gradient(135deg, #e4322f 0%, #2787c9 100%)", mode: "whatever", sortOrder: 2 },
        ],
      },
    },
  });
  const asa = await db.catalogMaterial.create({ data: { name: "Suite ASA", active: false, sortOrder: 901 } });
  const COFFEE = "Language suite: a coffee";
  const coffee = await db.benefit.create({ data: { label: COFFEE, sortOrder: 900 } });
  const tea = await db.benefit.create({ data: { label: "Language suite: a retired tea", active: false, sortOrder: 901 } });
  const sam = await db.user.create({
    data: { email: "suite-suspended@office.example", name: "Sam Suspended", initials: "SS", role: "client", banned: true },
  });
  const pending = (await createInvite({ email: "suite-pending@office.example", invitedById: admin.id })).invite;
  const hers = await db.story.create({
    data: {
      title: "Language suite: by person", uploaderId: aylaRow.id,
      material: "PETG", colorName: "Slate", colorHex: "#4a5d78", tip: "A beer",
      quantity: 1, filename: "person.stl", fileSize: 1234, mimeType: "model/stl",
      storageKey: "language-suite-person", dims: "10 × 10 × 10 mm",
      createdAt: new Date(Date.now() - 3 * 3_600_000),
    },
  });
  // Signed in now, so the guest list's actions find the sign-in fresh.
  await clearRateLimit();
  const office = new Browser();
  await signInWithPassword(office, APP, "ruben", OWNER_PASSWORD);
  check("the owner is signed in afresh for the back office", signedIn(office));
  const asOffice = async (path: string) => (await office.go(`${APP}${path}`)).text();
  const formWith = (html: string, markers: string[]) =>
    (html.match(/<form\b[\s\S]*?<\/form>/g) ?? []).find((f) => markers.every((m) => f.includes(m))) ?? "";
  const sentBack = (res: Response, kind: "toast" | "error") =>
    new URL(res.headers.get("location") ?? "/", APP).searchParams.get(kind) ?? "";
  const herFirst = aylaRow.name.split(" ")[0]!;

  try {
    // What these pages said before they read a catalogue, every sentence with
    // its names and numbers in place.
    const members = await db.user.count({ where: { role: "client" } });
    const openInvites = (await db.invite.findMany({ orderBy: { createdAt: "desc" }, take: 100 }))
      .filter((i) => !i.acceptedAt && !i.revokedAt && i.expiresAt.getTime() > Date.now()).length;
    const hersCount = await db.story.count({ where: { uploaderId: aylaRow.id } });
    const refusalsToday = await db.auditEvent.count({
      where: { action: { in: [...REFUSAL_ACTIONS] }, at: { gt: new Date(Date.now() - 86_400_000) } },
    });
    const refused14 = {
      days: 14,
      total: await db.auditEvent.count({
        where: { action: { in: REFUSAL_ACTIONS }, at: { gte: new Date(Date.now() - 14 * 86_400_000) } },
      }),
    };
    const stats = {
      total: await db.story.count(),
      largestBytes: (await db.story.aggregate({ _max: { fileSize: true } }))._max.fileSize ?? 0,
    };
    const plural = (n: number, one: string, other: string) => `${n} ${n === 1 ? one : other}`;
    const ENGLISH_OFFICE: Array<[string, string, string[]]> = [
      ["Materials", "/admin/catalog", [
        "Admin · what is on the shelf", "Materials & colours",
        "Offer only combinations you can actually print today. Use the arrows to set the order shown on the request form. Turning something off hides it temporarily; removing it deletes the catalog entry and its colours. Old tickets are unchanged either way.",
        "Add a material", "Add material", SUITE_PLA, "Available", "Turn off", "Remove", "Slate", "On", "Delete",
        "Colour name", "Swatch", "Solid", "Gradient", "Whatever", "Colour", "From", "To", "Rainbow automatic", "Save",
        "Add a colour", "Add", "Suite ASA", "Off shelf", "Turn on",
        "No colours yet. This material will stay off the order form.",
      ]],
      ["Benefits", "/admin/benefits", [
        "Benefits", "What’s in it for you",
        "The tips people can offer when they ask for a print. Mark the ones you currently prefer — those are starred on the upload form so people know what you actually want. Retire one to take it off the list without touching past requests that offered it.",
        "Add a benefit", "Add", "Save", "Mark preferred", "Retire", "Retired", "Restore",
      ]],
      ["the guest list", "/admin/invites", [
        "Admin · who gets a table", "The guest list",
        `${plural(members, "person", "people")} can send you models, and ${plural(openInvites, "invite is", "invites are")} still outstanding. Links expire after ${INVITE_TTL_DAYS} days and work exactly once.`,
        "Invite someone", "They get a link that works once and expires in a week. There is no other way in.",
        "Email", "Name (optional)", "Send the invite", "Who is in", "Their prints", "Forgotten password?",
        `Mints a single-use link that lets ${herFirst} pick a new password, valid ${RESET_TTL_MINUTES} minutes. It does not sign anyone in, it signs ${herFirst} out everywhere, and it is recorded in the audit log.`,
        "Reset password", "Revoke access?",
        `Signs ${herFirst} out everywhere and refuses any new sign-in. Their tickets, comments and history stay exactly as they are, and you can restore access at any time. Recorded in the audit log.`,
        `Revoke ${herFirst}'s access`, "Sam Suspended Suspended", "Suspended",
        "Sam cannot sign in. Restoring lets them back in with the password or passkey they already had — nothing was deleted.",
        "Restore Sam's access", "Invitations", "suite-pending@office.example", `invited by ${admin.name} · just now`,
        "Pending", "expires in 7 days", "Send again", "Withdraw", "Accepted",
      ]],
      ["By person, nobody picked", "/admin/prints", [
        "Admin · who sent what", "Prints by person",
        "Pick one person or several to see everything they have uploaded, in any state — waiting, on the bed, finished or declined. Pick somebody again to take them out.",
        "Nobody picked yet. Choose somebody above.", "you", "suspended",
      ]],
      ["By person, hers and Sam's", `/admin/prints?who=${aylaRow.id}&who=${sam.id}`, [
        "Clear", `${plural(hersCount, "ticket", "tickets")} from ${aylaRow.name} and Sam Suspended`,
        `PPP-${100 + hers.id} · ${aylaRow.name} · 1 print · PETG · 3 hours ago`, "Requested",
      ]],
      ["By person, Sam's alone", `/admin/prints?who=${sam.id}`, ["Nothing from Sam Suspended yet", "No uploads."]],
      ["the audit log", "/admin/audit", [
        "Admin · the record", "Audit log",
        "Every action that changes who can get in, or what happens to someone’s model. Nothing here is ever edited or removed.",
        ...(refusalsToday > 0
          ? [`${plural(refusalsToday, "refusal", "refusals")} in the last day — worth a look if that is more than you expect.`]
          : []),
        "Everything", "Who got in", "Models", "Settings", "When Action Who What From",
        `Last ${refused14.days} days`, "Anything being refused", refused14.total === 1 ? "1 refusal" : `${refused14.total} refusals`,
        "On the board now", "Where the work is sitting", "Requested", "Accepted", "Printing", "Delivery", "Longest Usually",
        "Usually is the median this stage has taken, measured off the trail. A queue that is deep but quick is not the same problem as one that is shallow and slow.",
        `${plural(stats.total, "request", "requests")} in all`, "What gets asked for",
        ...(stats.total > 0
          ? ["Material", "Colour", `File size · largest ${formatBytes(stats.largestBytes)}`, "under 1 MB", "1 – 10 MB", "10 – 50 MB", "over 50 MB"]
          : ["Nothing uploaded yet."]),
      ]],
      ["the audit log, who got in", "/admin/audit?lens=access", ["reason: no_link", "Showing the most recent"]],
    ];
    for (const [what, path, english] of ENGLISH_OFFICE) {
      const text = visibleText(await asOffice(path));
      const missing = english.filter((s) => !text.includes(s));
      check(`${what}: with no Accept-Language, English word for word`, missing.length === 0, `missing: ${missing.join(" | ")}`);
    }
    const auditCount = await db.auditEvent.count();
    check("the audit log counts what it shows, in English",
          visibleText(await asOffice("/admin/audit")).includes(
            `Showing the most recent ${Math.min(200, auditCount)}${auditCount >= 200 ? " of more" : ""}.`));
    // Labels for assistive technology, and what the client editors are handed.
    const shelf = unescapeHtml(await asOffice("/admin/catalog"));
    const shelfLabels = [
      `aria-label="Order ${SUITE_PLA}"`, `aria-label="Move ${SUITE_PLA} up"`, 'title="Move up"', 'title="Move down"',
      `aria-label="Move Slate for ${SUITE_PLA} down"`, `aria-label="Edit material name ${SUITE_PLA}"`,
      `aria-label="Material name for ${SUITE_PLA}"`, `aria-label="Edit Slate for ${SUITE_PLA}"`,
      'aria-label="Colour value for Slate"', 'aria-label="Second gradient colour for Sunset"',
      `aria-label="Remove Slate from ${SUITE_PLA}"`, 'placeholder="Signal orange"', 'aria-label="Colour"',
      'placeholder="ASA"',
    ].filter((s) => !shelf.includes(s));
    check("…and in its attributes", shelfLabels.length === 0, `missing: ${shelfLabels.join(" | ")}`);
    const shelfRaw = await asOffice("/admin/catalog");
    check("…and the confirmations its buttons ask, handed to them",
          handed(shelfRaw, `Remove Slate from ${SUITE_PLA}? Old tickets will be kept.`) &&
            handed(shelfRaw, `Remove ${SUITE_PLA} and all of its colours? Old tickets will be kept.`));
    const tips = unescapeHtml(await asOffice("/admin/benefits"));
    check("Benefits' attributes, in English", tips.includes('placeholder="A round of coffees"') &&
          tips.includes(`aria-label="Rename ${COFFEE}"`));
    const guests = await asOffice("/admin/invites");
    check("the guest list's, handed to its client components, in English",
          handed(guests, "Hand this over — works once, expires in 7 days") &&
            handed(guests, `Hand this over — works once, expires in ${RESET_TTL_MINUTES} minutes`) &&
            handed(guests, "Sign-in link to pass on") && handed(guests, "Copied") && handed(guests, "Sending…") &&
            handed(guests, "Minting…") && handed(guests, "Working…"));
    check("By person's, in English", unescapeHtml(await asOffice("/admin/prints")).includes('aria-label="People"'));

    // What the actions send back, in English: the catalogue's, Benefits' (a
    // refusal from src/lib/benefits.ts, said through its key) and the guest
    // list's (one from src/lib/invites.ts, the same way).
    const toggleShelf = async (label: string) => {
      const page = await asOffice("/admin/catalog");
      return office.submit(`${APP}/admin/catalog`, formWith(page, [`value="${pla.id}"`, label]), {});
    };
    const offShelfToast = sentBack(await toggleShelf("Turn off"), "toast");
    const onShelfToast = sentBack(await toggleShelf("Turn on"), "toast");
    const dupShelf = sentBack(await office.submit(`${APP}/admin/catalog`,
      formWith(await asOffice("/admin/catalog"), ['placeholder="ASA"']), { name: SUITE_PLA }), "error");
    check("Materials' actions say what they did, in English",
          offShelfToast === `${SUITE_PLA} is now unavailable.` && onShelfToast === `${SUITE_PLA} is now available.` &&
            dupShelf === `${SUITE_PLA} is already in the catalog.`,
          [offShelfToast, onShelfToast, dupShelf].join(" | "));
    const prefer = async () => {
      const page = await asOffice("/admin/benefits");
      return sentBack(await office.submit(`${APP}/admin/benefits`, formWith(page, [`value="${coffee.id}"`, 'name="preferred"']), {}), "toast");
    };
    const preferredToast = await prefer();
    const unpreferredToast = await prefer();
    const dupTip = sentBack(await office.submit(`${APP}/admin/benefits`,
      formWith(await asOffice("/admin/benefits"), ['placeholder="A round of coffees"']), { label: COFFEE }), "error");
    check("Benefits' too, its refusals from the service included",
          preferredToast === `“${COFFEE}” marked preferred` && unpreferredToast === `“${COFFEE}” no longer preferred` &&
            dupTip === `“${COFFEE}” is already on the list.`,
          [preferredToast, unpreferredToast, dupTip].join(" | "));
    const inviteAs = async (email: string) => {
      const page = await asOffice("/admin/invites");
      return visibleText(await (await office.submit(`${APP}/admin/invites`, formWith(page, ['name="email"']), { email, name: "" })).text());
    };
    const already = await inviteAs(AYLA);
    const notAnEmail = await inviteAs("not-an-address");
    check("and the guest list's invitation form",
          already.includes(`${AYLA} already has an account.`) && notAnEmail.includes("That does not look like an email address."),
          `${already.slice(Math.max(0, already.indexOf("Hold on")), already.indexOf("Hold on") + 160)} | ` +
            notAnEmail.slice(Math.max(0, notAnEmail.indexOf("Hold on")), notAnEmail.indexOf("Hold on") + 160));

    // A service's key is data carried across a throw, not a type: one the
    // catalogue lacks would quietly stay English. Every one of them is in it.
    const spokenKeys = ["src/lib/benefits.ts", "src/lib/invites.ts"].flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/key: "([^"]+)"/g)].map((m) => m[1]!));
    const unknownKeys = spokenKeys.filter((k) => typeof at(catalogue("en"), k) !== "string");
    check(`the back office's services name only keys en.json has (${spokenKeys.length})`,
          spokenKeys.length >= 9 && unknownKeys.length === 0, unknownKeys.join(", "));

    for (const header of ["en-GB,en;q=0.9", "x-klingon"]) {
      const paths = ["/admin/catalog", "/admin/benefits", "/admin/invites", `/admin/prints?who=${aylaRow.id}`, "/admin/audit"];
      const differ: string[] = [];
      for (const path of paths) {
        const [same, plainPage] = [
          await (await office.go(`${APP}${path}`, { headers: { "accept-language": header } })).text(),
          await asOffice(path),
        ];
        if (htmlLang(same) !== "en" || visibleText(same) !== visibleText(plainPage)) {
          differ.push(`${path}: ${firstDifference(visibleText(plainPage), visibleText(same))}`);
        }
      }
      check(`Accept-Language "${header}": the back office reads exactly the same English`, differ.length === 0, differ.join(" | "));
    }

    // Then in every language there is, for an owner who chose it: each page
    // in it, with words read from the file, and what its actions send back
    // formatted from the same file — here, not by the app.
    const OFFICE_ONLY = ["adminCatalog", "adminBenefits", "adminInvites", "adminPrints", "adminAudit"].flatMap(leavesOf);
    for (const code of CODES) {
      const sayIn = createTranslator({ locale: code, messages: layOver(code, catalogue(code)) as never }) as unknown as
        (key: string, values?: Record<string, string | number>) => string;
      const flat = (s: string) => s.replace(/\s+/g, " ");
      await db.user.update({ where: { id: admin.id }, data: { preferredLocale: code } });
      const OFFICE_PAGES: Array<[string, string, string[], string[]]> = [
        ["Materials", "/admin/catalog",
          ["adminCatalog.kicker", "adminCatalog.title", "adminCatalog.lead", "adminCatalog.addMaterial", "adminCatalog.available",
           "adminCatalog.offShelf", "adminCatalog.turnOff", "adminCatalog.turnOn", "adminCatalog.noColours",
           "adminCatalog.editor.swatch", "adminCatalog.editor.addColour", "adminCatalog.editor.colourName",
           "adminCatalog.editor.rainbowShort"],
          []],
        ["Benefits", "/admin/benefits",
          ["adminBenefits.kicker", "adminBenefits.title", "adminBenefits.lead", "adminBenefits.addLabel",
           "adminBenefits.markPreferred", "adminBenefits.retire", "adminBenefits.retired", "adminBenefits.restore"],
          []],
        ["the guest list", "/admin/invites",
          ["adminInvites.kicker", "adminInvites.title", "adminInvites.form.title", "adminInvites.form.lead", "adminInvites.whoIsIn",
           "adminInvites.theirPrints", "adminInvites.invitations", "adminInvites.reset.summary", "adminInvites.access.revoke",
           "adminInvites.access.suspended", "adminInvites.state.Pending", "adminInvites.state.Accepted"],
          [sayIn("adminInvites.lead", { members, open: openInvites, days: INVITE_TTL_DAYS }),
           sayIn("adminInvites.access.restoreName", { name: "Sam" })]],
        ["By person", `/admin/prints?who=${aylaRow.id}`,
          ["adminPrints.kicker", "adminPrints.title", "adminPrints.lead", "adminPrints.clear", "ticket.status.Requested"],
          [sayIn("adminPrints.ticketsFrom", { count: hersCount, whose: aylaRow.name })]],
        ["the audit log", "/admin/audit?lens=access",
          ["adminAudit.kicker", "adminAudit.title", "adminAudit.lead", "adminAudit.lens.all", "adminAudit.lens.settings",
           "adminAudit.column.when", "adminAudit.dashboard.refusals.title", "adminAudit.dashboard.stages.title",
           "adminAudit.dashboard.stages.longest", "adminAudit.dashboard.mix.title"],
          [sayIn("adminAudit.dashboard.mix.kicker", { count: stats.total }), sayIn("adminAudit.detail.reason", { value: "no_link" })]],
      ];
      for (const [what, path, keys, said] of OFFICE_PAGES) {
        // The browser asks for another language: the owner's choice wins.
        const page = await (await office.go(`${APP}${path}`, { headers: { "accept-language": CODES.find((c) => c !== code) ?? "qaa" } })).text();
        const text = visibleText(page);
        const missing = [
          ...missingWords(code, text, keys).map((k) => `${k} "${words(code, k)}"`),
          ...said.map(flat).filter((s) => !text.includes(s)),
        ];
        check(`[${code}] ${what} is in it, for the owner who chose it`, htmlLang(page) === code && missing.length === 0,
              `lang=${htmlLang(page)}; missing ${missing.join(", ")}`);
      }
      const off = sentBack(await toggleShelf(words(code, "adminCatalog.turnOff")), "toast");
      const on = sentBack(await toggleShelf(words(code, "adminCatalog.turnOn")), "toast");
      const dup = sentBack(await office.submit(`${APP}/admin/catalog`,
        formWith(await asOffice("/admin/catalog"), ['placeholder="ASA"']), { name: SUITE_PLA }), "error");
      check(`[${code}] Materials' actions say it in it`,
            off === sayIn("adminCatalog.toast.materialOff", { name: SUITE_PLA }) &&
              on === sayIn("adminCatalog.toast.materialOn", { name: SUITE_PLA }) &&
              dup === sayIn("adminCatalog.refused.materialTaken", { name: SUITE_PLA }),
            [off, on, dup].join(" | "));
      const liked = await prefer();
      const unliked = await prefer();
      const dupped = sentBack(await office.submit(`${APP}/admin/benefits`,
        formWith(await asOffice("/admin/benefits"), [`placeholder="${words(code, "adminBenefits.addPlaceholder")}"`]), { label: COFFEE }), "error");
      check(`[${code}] Benefits' too, the service's refusal said from its key`,
            liked === sayIn("adminBenefits.toast.preferred", { label: COFFEE }) &&
              unliked === sayIn("adminBenefits.toast.notPreferred", { label: COFFEE }) &&
              dupped === sayIn("adminBenefits.refused.duplicate", { label: COFFEE }),
            [liked, unliked, dupped].join(" | "));
      const refusedInvite = await inviteAs(AYLA);
      check(`[${code}] and the invitation form's refusal from the service`,
            refusedInvite.includes(flat(sayIn("adminInvites.refused.alreadyMember", { email: AYLA }))),
            refusedInvite.slice(Math.max(0, refusedInvite.indexOf(AYLA) - 40), refusedInvite.indexOf(AYLA) + 160));
      // None of it ever reaches a member: no client group carries it. Looked
      // for in her rail's and her request form's source, as whole words —
      // the sentences only, since a single word ("Save", "Add") is everyone's.
      const lookedFor = OFFICE_ONLY.filter((k) => readable(code, k) && words(code, k).split(" ").length >= 4);
      const leaks: string[] = [];
      for (const path of ["/board", "/upload"]) {
        const source = unescapeHtml(await (await member.go(`${APP}${path}`, { headers: { "accept-language": code } })).text())
          .replace(/\s+/g, " ");
        leaks.push(...lookedFor.filter((k) => appears(source, words(code, k))).map((k) => `${path} ${k}`));
      }
      check(`[${code}] and a member's rail and request form carry none of it (${lookedFor.length} sentences looked for)`,
            lookedFor.length >= 20 && leaks.length === 0, leaks.join(", "));
    }
  } finally {
    await db.user.update({ where: { id: admin.id }, data: { preferredLocale: null } });
    await db.story.delete({ where: { id: hers.id } });
    await db.invite.delete({ where: { id: pending.id } });
    await db.user.delete({ where: { id: sam.id } });
    await db.benefit.deleteMany({ where: { id: { in: [coffee.id, tea.id] } } });
    await db.catalogMaterial.deleteMany({ where: { id: { in: [pla.id, asa.id] } } });
  }

  // ------------------------------------------------------------------------
  section("16. themes: the person's, then the instance's, then the diner — written on <html> by the server");
  // The root layout writes the theme into the HTML the server sends. These
  // fetches run no script, so what they read is what a browser paints first:
  // a theme that needed a script to apply would flash the diner on every
  // page, and would read as the diner here. Which themes there are is
  // src/lib/theme.ts's to say, so none is named below but the built-in one.
  const { THEMES, THEME_CHOICES, BUILT_IN_THEME } = await import("../src/lib/theme");
  const themeOf = (html: string) => /<html\b[^>]*\bdata-theme="([^"]*)"/.exec(html)?.[1] ?? null;
  const themePickerOf = (html: string) => formContaining(html, 'name="theme"') ?? "";
  const MEMBER_PAGES = ["/board", "/upload", "/me", "/history", "/frr"];
  const drawnIn = async () => {
    const seen = await Promise.all(MEMBER_PAGES.map(async (p) => themeOf(await (await member.go(`${APP}${p}`)).text())));
    return new Set(seen).size === 1 ? seen[0]! : seen.join(",");
  };
  const storedTheme = async () => (await db.user.findUniqueOrThrow({ where: { id: aylaRow.id } })).preferredTheme;
  // What the instance serves to whoever has not chosen: the diner, unless the
  // stack under test pins DEFAULT_THEME (verify:settings covers saving one).
  const house = themeOf(await signinIn());
  check("a signed-out page carries a theme on <html>, the instance's", house !== null && (THEME_CHOICES as readonly string[]).includes(house),
        `data-theme=${house}`);
  const unpinned = !/data-setting="defaultTheme" data-locked="true"/.test(await (await ownerIn.go(`${APP}/admin/settings`)).text());
  if (unpinned) check("which, with nothing saved and DEFAULT_THEME unset, is the diner", house === BUILT_IN_THEME, `${house}`);

  await db.user.update({ where: { id: aylaRow.id }, data: { preferredTheme: null } });
  check("a member with no choice is drawn in it on every page", (await drawnIn()) === house, await drawnIn());
  const boardHtml = await (await member.go(`${APP}/board`)).text();
  const attrAt = boardHtml.search(/<html\b[^>]*\bdata-theme=/);
  const firstStyle = boardHtml.search(/<link\b[^>]*rel="stylesheet"|<style\b|<script\b/);
  check("and the attribute is on <html> itself, ahead of every stylesheet and script — the first paint is in it",
        attrAt >= 0 && firstStyle > attrAt, `attribute at ${attrAt}, first stylesheet or script at ${firstStyle}`);

  // The stylesheet the pages link carries every theme, and `auto` as the
  // system's media query: no script decides it, before the paint or after.
  const cssHrefs = [...boardHtml.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1]!);
  const css = (await Promise.all(cssHrefs.map(async (h) => (await fetch(new URL(h, APP))).text()))).join("\n");
  for (const t of THEMES.filter((x) => x.id !== BUILT_IN_THEME)) {
    check(`the stylesheet has a palette for "${t.id}", and the media query that serves it to "auto" in dark mode`,
          new RegExp(`data-theme="?${t.id}"?`).test(css) && /data-theme="?auto"?/.test(css) && /prefers-color-scheme:\s*dark/.test(css),
          `${cssHrefs.length} stylesheet(s), ${css.length} bytes`);
  }

  const themePicker = themePickerOf(await mePage());
  const themeOptions = [...themePicker.matchAll(/<option\b([^>]*)>([^<]*)<\/option>/g)].map((m) => ({
    value: /value="([^"]*)"/.exec(m[1]!)?.[1],
    selected: /\sselected=""/.test(m[1]!),
    label: unescapeHtml(m[2]!),
  }));
  const houseName = THEMES.find((t) => t.id === house)?.name ?? words("en", "themes.auto");
  check("/me offers the instance's default, by name, and then every theme and \"follow the system\"",
        JSON.stringify(themeOptions.map((o) => o.value)) === JSON.stringify(["", ...THEME_CHOICES]) &&
          themeOptions[0]?.label === `This instance’s default (${houseName})` &&
          THEMES.every((t) => themeOptions.some((o) => o.value === t.id && o.label === t.name)),
        JSON.stringify(themeOptions));
  check("with no choice made, the instance's default is the one selected", themeOptions[0]?.selected === true);

  for (const choice of THEME_CHOICES) {
    const saved = await member.submit(`${APP}/me`, themePickerOf(await mePage()), { theme: choice });
    check(`"${choice}": choosing it on /me is saved`, saved.status >= 300 && saved.status < 400 && (await storedTheme()) === choice,
          `status ${saved.status} ${saved.headers.get("location")}, stored ${await storedTheme()}`);
    check(`"${choice}": and every page of hers is drawn in it — ${MEMBER_PAGES.join(" ")}`, (await drawnIn()) === choice, await drawnIn());
    check(`"${choice}": the picker opens on it`,
          new RegExp(`<option[^>]*value="${choice}"[^>]*selected`).test(themePickerOf(await mePage())));
  }
  check("a signed-out page is not drawn in her choice", themeOf(await signinIn()) === house);
  check("nor is the owner's", themeOf(await queue()) === house, `${themeOf(await queue())}`);
  const unchosen = await member.submit(`${APP}/me`, themePickerOf(await mePage()), { theme: "" });
  check("the instance's default stores no choice, and her pages follow it again",
        unchosen.status >= 300 && unchosen.status < 400 && (await storedTheme()) === null && (await drawnIn()) === house);

  for (const forged of ["neon", "marble", "After-Hours", " auto", "__proto__"]) {
    const refusedSave = await member.submit(`${APP}/me`, themePickerOf(await mePage()), { theme: forged });
    check(`a posted theme "${forged}", which the page never offered, is refused and nothing is saved`,
          (refusedSave.headers.get("location") ?? "").includes("theme=refused") && (await storedTheme()) === null,
          `${refusedSave.status} ${refusedSave.headers.get("location")}`);
  }
  check("and the page says so",
        visibleText(await (await member.go(`${APP}/me?theme=refused`)).text()).includes(words("en", "me.theme.refused")));

  // A theme saved and since removed — here, one there never was.
  await db.user.update({ where: { id: aylaRow.id }, data: { preferredTheme: "neon" } });
  check("a stored theme this build does not have is passed over for the instance's",
        (await drawnIn()) === house && /<option[^>]*value=""[^>]*selected/.test(themePickerOf(await mePage())), await drawnIn());
  await db.user.update({ where: { id: aylaRow.id }, data: { preferredTheme: null } });
  check("the printer owner has the same picker", themePickerOf(await (await ownerIn.go(`${APP}/me`)).text()) !== "");

  // ------------------------------------------------------------------------
  section("17. the ways in, the account and the reading pages: English word for word, and every file in messages/");
  // The welcome page and its passkey offer, an invitation (and the four ways
  // one is refused), set-password, "is that still you?", /me's own words, the
  // history, the About page and the footer read their words from messages/,
  // and so do the refusals the registration and set-password forms say back.
  // English first, as these pages wrote it, names in place; then each file.
  const said = (code: string, key: string, values: Record<string, string | number> = {}) =>
    (createTranslator({ locale: code, messages: layOver(code, catalogue(code)) as never }) as unknown as
      (key: string, values: Record<string, string | number>) => string)(key, values).replace(/\s+/g, " ");
  const firstName = aylaRow.name.split(" ")[0]!;
  const signedOut = async (path: string, acceptLanguage?: string) =>
    (await new Browser().go(`${APP}${path}`, { headers: acceptLanguage ? { "accept-language": acceptLanguage } : {} })).text();

  // Three invitations to look at — one open, one withdrawn, one expired —
  // and one account nobody invited, for the set-password form that asks for a
  // username. All gone again at the end of the section.
  await fetch(`${MAILPIT}/api/v1/messages`, { method: "DELETE" });
  const LANG_INVITES = ["lang-open@office.example", "lang-revoked@office.example", "lang-expired@office.example"];
  for (const email of LANG_INVITES) await createInvite({ email, invitedById: admin.id });
  const [openLink, revokedLink, expiredLink] = await Promise.all(LANG_INVITES.map((e) => mailLink(e, CLAIM_LINK)));
  if (!openLink || !revokedLink || !expiredLink) throw new Error("no claim links for the language checks");
  await db.invite.updateMany({ where: { email: LANG_INVITES[1] }, data: { revokedAt: new Date() } });
  await db.invite.updateMany({ where: { email: LANG_INVITES[2] }, data: { expiresAt: new Date(Date.now() - 60_000) } });
  const unclaimed = await db.user.create({
    data: { email: "lang-setup@office.example", name: "Noor Haddad", initials: "NH", role: "client" },
  });
  const pathOf = (url: string) => { const u = new URL(url); return u.pathname + u.search; };
  const setupLink = pathOf(await issuePasswordSetupUrl(unclaimed.id));
  const pickLink = pathOf(await issuePasswordSetupUrl(aylaRow.id));

  // "Is that still you?" needs a sign-in older than five minutes: hers, in a
  // browser of its own, aged on its row.
  await clearRateLimit();
  const stale = new Browser();
  await signInWithPassword(stale, APP, "ayla", NEW_PASSWORD);
  const staleRow = await db.session.findFirst({ where: { userId: aylaRow.id }, orderBy: { createdAt: "desc" } });
  if (staleRow) await db.session.update({ where: { id: staleRow.id }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } });
  const reauthPage = async () => (await stale.go(`${APP}/reauth?next=%2Fme`)).text();

  // Her account and history before she has anything, then with two tickets:
  // one printing and flagged, one done, both filed three hours ago.
  const emptyMe = await asMember("/me");
  const emptyHistory = await asMember("/history");
  const story = (title: string, status: "Printing" | "Done", flagged: boolean) =>
    db.story.create({
      data: {
        title, uploaderId: aylaRow.id, status, flagged,
        material: "PETG", colorName: "Slate", colorHex: "#4a5d78", tip: "A beer",
        quantity: 1, filename: "part.stl", fileSize: 1234, mimeType: "model/stl",
        storageKey: `language-suite-${status.toLowerCase()}`, dims: "10 × 10 × 10 mm",
        createdAt: new Date(Date.now() - 3 * 3_600_000),
      },
    });
  const printing = await story("Language suite: a hook", "Printing", true);
  const finished = await story("Language suite: a knob", "Done", false);
  const doneRef = `PPP-${100 + finished.id}`;

  // The months on /about, as the page wrote them before it read a catalogue.
  const { CONTRIBUTORS } = await import("../src/lib/contributors");
  const OLD_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const oldMonth = (since: string) => { const [y, m] = since.split("-"); return `${OLD_MONTHS[Number(m) - 1] ?? "?"} ${y}`; };
  const monthIn = (code: string, since: string) => {
    if (code === "en") return oldMonth(since);
    const [y, m] = since.split("-");
    return new Intl.DateTimeFormat(code, { month: "short", year: "numeric", timeZone: "UTC" })
      .format(new Date(Date.UTC(Number(y), Number(m) - 1, 1)));
  };
  const maintainers = CONTRIBUTORS.filter((c) => c.role === "maintainer");
  const contributorsListed = CONTRIBUTORS.filter((c) => c.role === "contributor");

  const ssoOn = ssoName !== undefined;
  const ENGLISH_ENTRY: Array<[string, () => Promise<string>, string[]]> = [
    ["the welcome page", () => asMember("/welcome"), [
      "Open · come on in", "You’re in", `Welcome, ${firstName}`,
      "One last thing worth thirty seconds: save a passkey. It puts your fingerprint, face or device PIN where the password goes, and unlike a password there is nothing to phish, reuse or forget.",
      // Drawn before the browser is asked whether it does passkeys.
      "Note", "This browser does not do passkeys. Your username and password work everywhere, which is why they are the way in.",
      "Take me in",
    ]],
    ["an invitation", () => signedOut(new URL(openLink).pathname), [
      "Open · come on in", "Your table is ready", `${admin.name} will print things for you`,
      // The extensions are set in the typewriter face: a space where each
      // <span> closes, as in the request form's line.
      "Upload an .stl or .3mf , say what you are hoping for, and it lands on the backlog as a story you can follow. " +
        "Pick a name to go by, a username and a password, and you are in.",
      "Your email", LANG_INVITES[0]!, "The invite is tied to this address and cannot be moved to another.",
      "What should we call you?", "Shown on your tickets and in the conversation.",
      "Pick a username", "What you sign in with — letters, digits, - and _",
      "And a password", "At least 10 characters. Length beats punctuation.", "Create your account",
      "Note", "This link registers the account — there is no second email. You are signed in the moment it is created, and the next screen offers a passkey so you can skip the password on this device.",
    ]],
    ["an invitation nobody sent", () => signedOut("/invite/language-suite-no-such-token"), [
      "Your table is ready", "That link means nothing to us",
      "It may have been mistyped, or the invitation was withdrawn. Ask whoever owns the printer to send a fresh one.",
      "Go to sign in →",
    ]],
    ["an invitation already used", () => signedOut(new URL(claimUrl).pathname), [
      "That invitation has been used",
      "The account already exists — sign in instead. Invitation links only work once, on purpose.",
    ]],
    ["an invitation withdrawn", () => signedOut(new URL(revokedLink).pathname), [
      "That invitation was withdrawn", "Whoever sent it has since cancelled it. If that seems wrong, have a word with them.",
    ]],
    ["an invitation expired", () => signedOut(new URL(expiredLink).pathname), [
      "That invitation expired", "Invitations last a week. Ask for another and it will work straight away.",
    ]],
    ["a set-password link", () => signedOut(pickLink), [
      "Open · come on in", "New key, cut fresh", `Pick a password, ${firstName}`,
      "This link sets a password and nothing else — you will sign in with it on the next screen. Anything you were signed in on with the old one is signed out.",
      "New password", "At least 10 characters, and not a breached one.", "Save this password",
      "Note", "Did not ask for this? Have a word with whoever runs the printer before you use it.",
    ]],
    ["a set-password link for an account with no username", () => signedOut(setupLink), [
      "Set yourself up", "Nobody invited this account, so it has no username yet. Pick one, and a password to go with it.",
      "Pick a username", "What you sign in with — letters, digits, - and _",
    ]],
    ["a set-password link that is spent", () => signedOut("/set-password?token=language-suite-spent"), [
      "New key, cut fresh", "That link is spent",
      "Set-password links work once and expire quickly. Ask whoever owns the printer for another — it takes them a moment.",
      "Go to sign in →",
    ]],
    ["\"is that still you?\"", reauthPage, [
      "Open · come on in", "One more time, please", "Is that still you?",
      "You are about to change who can get in. A password or a passkey confirms it is you at the keyboard and not a browser somebody left open.",
      "Password for Ayla", "Confirm",
    ]],
    ["the sign-in page after a new password", () => signedOut("/signin?reset=1"), ["Good", "Password saved. Sign in with it."]],
    ["the sign-in page with an error", () => signedOut("/signin?error=INVALID_TOKEN"), ["Hold on"]],
    ["her account, with nothing yet", async () => emptyMe, [
      "At the counter", aylaRow.name, `Invited by ${printer} · sees only their own tickets`,
      "Requests made", "In your hands", `Beers owed to ${printer}`, "Your usual material",
      "Your orders", "No orders yet.",
      "Declined orders are listed here too — the rail only carries what is still moving.",
      "Source · AGPL-3.0", "About · credits",
    ]],
    ["her account", () => asMember("/me"), [
      "Your orders", "Language suite: a hook", "Printing", "needs a look", "Done", `${doneRef} · part.stl · 3 hours ago`,
    ]],
    ["the owner's account", () => asOwner("/me"), [
      "Behind the counter", "Owns the printer, sees every ticket", "Printed for the group", "Waiting on you",
      "Geometry off the plate", "Beers owed to you", "Everything the group has sent you",
      `${doneRef} · part.stl · ${aylaRow.name} · 3 hours ago`,
    ]],
    ["her history, with nothing yet", async () => emptyHistory, [
      "History", "Your print history",
      "The jobs that have left the rail — delivered, done, or declined. Found the one you want again? Print again opens a fresh request from the same file, no re-upload.",
      "Status", "Any", "Delivery", "Done", "Declined", "Material", "Filed",
      "Last 30 days", "Last 90 days", "Last year", "All time", "Filter",
      "No finished prints yet — they land here once they're delivered, done or declined.",
    ]],
    ["her history", () => asMember("/history"), [`${doneRef} · PETG · 3 hours ago`, "Done", "Print again"]],
    ["her history, filtered to nothing", () => asMember("/history?status=Declined"), ["Nothing matches those filters.", "Clear"]],
    ["the owner's history", () => asOwner("/history"), [
      "Everything the group has printed", `${doneRef} · PETG · ${aylaRow.name} · 3 hours ago`,
    ]],
    ["the About page", () => asMember("/about"), [
      "About the place", "Pretty Please Print",
      "An invite-only counter for the office 3D printer: upload a model, ask nicely, and follow it from the order rail to the pass to your hands.",
      "It is free software under the GNU Affero General Public License, version 3 or later. The source this instance runs is at ",
      "Who made it", "Everyone whose code is in it, by their GitHub name. Thank you.",
      ...(maintainers.length > 0 ? ["Behind the counter · maintainer"] : []),
      "On the line · contributors",
      ...(contributorsListed.length === 0 ? ["Nobody else yet — the door is open."] : []),
      ...CONTRIBUTORS.map((c) => `@${c.login}`),
      ...CONTRIBUTORS.map((c) => `since ${oldMonth(c.since)}`),
    ]],
    ["the footer, signed out", () => signedOut("/signin"), ["Source · AGPL-3.0", "About · credits"]],
  ];
  if (ssoOn) {
    ENGLISH_ENTRY.push(["an invitation, its single sign-on", () => signedOut(new URL(openLink).pathname), [
      `Continue with ${ssoName}`, `This invitation is for ${LANG_INVITES[0]} . Sign in there with that address and there is no password to choose here.`, "or",
    ]]);
  }
  for (const [what, load, english] of ENGLISH_ENTRY) {
    const text = visibleText(await load());
    const missing = english.filter((s) => !text.includes(s));
    check(`${what}: with no Accept-Language, English word for word`, missing.length === 0, `missing: ${missing.join(" | ")}`);
  }
  const aboutText = visibleText(await asMember("/about"));
  const aboutSource = /The source this instance runs is at (\S+) \./.exec(aboutText)?.[1];
  check("…the licence line ends on the address of the source, and a full stop",
        aboutSource !== undefined && (await asMember("/about")).includes(`href="${aboutSource}"`), aboutText.slice(0, 400));
  const historyHtml = unescapeHtml(await asMember("/history"));
  check("and in its attributes: the history's \"Print again\" names the ticket and says what it does",
        historyHtml.includes(`aria-label="Print ${doneRef} again"`) &&
          historyHtml.includes('title="Opens a fresh request from the same file — no re-upload"'));

  // The refusals the two credential forms say back, in English as before.
  const claimHtml = await signedOut(new URL(openLink).pathname);
  const shortName = visibleText(await (await new Browser().submit(openLink, claimHtml, {
    name: "Lang Suite", username: "ab", password: TEST_PASSWORD,
  })).text());
  check("a refusal from the registration form is the English it was",
        shortName.includes("A username needs at least 3 characters."), shortName.slice(0, 300));
  const setupHtml = await signedOut(setupLink);
  const setupShort = visibleText(await (await new Browser().submit(`${APP}${setupLink}`, setupHtml, {
    username: "ab", password: "ppp-suite-language-key-parked-outside",
  })).text());
  check("…and one from the set-password form",
        setupShort.includes("A username needs at least 3 characters."), setupShort.slice(0, 300));

  for (const header of ["en-GB,en;q=0.9", "x-klingon"]) {
    const paths = ["/me", "/history", "/about", "/welcome"];
    const same = [...await Promise.all(paths.map((p) => asMember(p, header))), await signedOut(new URL(openLink).pathname, header)];
    const plainEntry = [...await Promise.all(paths.map((p) => asMember(p))), await signedOut(new URL(openLink).pathname)];
    const differ = same.findIndex((page, i) => visibleText(page) !== visibleText(plainEntry[i]!) || htmlLang(page) !== "en");
    check(`Accept-Language "${header}": her account, her history, About, the welcome page and an invitation read exactly the same English`,
          differ < 0, differ < 0 ? "" : firstDifference(visibleText(plainEntry[differ]!), visibleText(same[differ]!)));
  }

  // Every file in messages/. A member who chose the language sees her pages
  // in it; a browser asking for it sees the signed-out ones in it. The
  // client components (the forms, the passkey offer) are drawn on the server
  // too, so their words here also show that their screens sent their groups.
  // The owner's lines on /me and the history are `….owner` keys, read off the
  // catalogue, and none of them is in the source of her pages.
  const ENTRY_OWNER_ONLY = [...leavesOf("account"), ...leavesOf("history")].filter((k) => k.split(".").includes("owner"));
  for (const code of CODES) {
    await db.user.update({ where: { id: aylaRow.id }, data: { preferredLocale: code } });
    const other = CODES.find((c) => c !== code) ?? "qaa";
    const mine: Array<[string, string, string[]]> = [
      ["her account", await asMember("/me", other), [
        "account.kicker.member", "account.cards.member.requests", "account.cards.member.inYourHands",
        "account.cards.member.usualMaterial", "account.list.member", "account.declinedToo",
        "ticket.status.Printing", "ticket.needsALook", "sourceLink.label", "sourceLink.about",
      ]],
      ["her history", await asMember("/history", other), [
        "history.kicker", "history.title.member", "history.status", "history.anyStatus", "history.filed",
        "history.since.allTime", "history.filter", "ticket.status.Done", "ticket.status.Declined", "requeue.short",
      ]],
      ["the About page", await asMember("/about", other), [
        "about.kicker", "about.lead", "about.whoTitle", "about.whoLead", "about.contributors", "sourceLink.label",
      ]],
      ["the welcome page", await asMember("/welcome", other), [
        "authShell.sign", "welcome.kicker", "welcome.lead", "welcome.prompt.unsupported", "welcome.prompt.takeMeIn", "auth.notice.note",
      ]],
      ["\"is that still you?\"", await reauthPage(), ["reauth.kicker", "reauth.title", "reauth.lead", "reauth.form.confirm"]],
    ];
    for (const [what, page, keys] of mine) {
      const missing = missingWords(code, visibleText(page), keys);
      check(`[${code}] a member who chose it: ${what} is in it`, htmlLang(page) === code && missing.length === 0,
            `lang=${htmlLang(page)}; missing ${missing.map((k) => `${k} "${words(code, k)}"`).join(", ")}`);
    }
    const [meText, historyText, aboutIn, welcomeIn, reauthIn] = mine.map(([, page]) => visibleText(page));
    const formatted: Array<[string, string, string]> = [
      ["her account names the owner", meText!, said(code, "account.role.member", { owner: printer })],
      ["…and its card", meText!, said(code, "account.cards.member.beers", { owner: printer })],
      ["…and its time", meText!, threeHoursAgo(code)],
      ["her history's time", historyText!, threeHoursAgo(code)],
      ["About's months", aboutIn!, said(code, "about.since", { month: monthIn(code, CONTRIBUTORS[0]!.since) })],
      ["the welcome page's greeting", welcomeIn!, said(code, "welcome.title", { name: firstName })],
      ["\"is that still you?\" names the account", reauthIn!, said(code, "reauth.form.passwordFor", { name: "Ayla" })],
    ];
    for (const [what, text, sentence] of formatted) {
      check(`[${code}] ${what}: "${sentence}"`, text.includes(sentence));
    }
    for (const [what, page] of mine.slice(0, 2)) {
      const source = unescapeHtml(page).replace(/\s+/g, " ");
      const lookedFor = ENTRY_OWNER_ONLY.filter((k) => readable(code, k));
      const leaks = lookedFor.filter((k) => appears(source, words(code, k)));
      check(`[${code}] …and the source of ${what} carries none of the owner's lines in it (${lookedFor.length} looked for)`,
            lookedFor.length >= 10 && leaks.length === 0, leaks.map((k) => `${k} "${words(code, k)}"`).join(", "));
    }
    const ownerMe = visibleText(await asOwner("/me", code));
    const ownerMissing = missingWords(code, ownerMe, [
      "account.kicker.owner", "account.role.owner", "account.cards.owner.printed", "account.cards.owner.geometry", "account.list.owner",
    ]);
    check(`[${code}] the owner's account is in it, for the owner whose browser asks for it`, ownerMissing.length === 0,
          ownerMissing.map((k) => `${k} "${words(code, k)}"`).join(", "));

    const theirs: Array<[string, string, string[]]> = [
      ["an invitation", await signedOut(new URL(openLink).pathname, code), [
        "authShell.sign", "invite.kicker", "invite.leadLocal", "invite.form.email", "invite.form.name",
        "invite.form.submit", "auth.fields.pickUsername", "auth.fields.usernameHelp", "invite.notice", "auth.notice.note",
      ]],
      ["an invitation nobody sent", await signedOut("/invite/language-suite-no-such-token", code), [
        "invite.rejected.not_found.title", "invite.rejected.not_found.body", "auth.goSignIn",
      ]],
      ["an invitation withdrawn", await signedOut(new URL(revokedLink).pathname, code), ["invite.rejected.revoked.title"]],
      ["an invitation expired", await signedOut(new URL(expiredLink).pathname, code), ["invite.rejected.expired.title"]],
      ["an invitation already used", await signedOut(new URL(claimUrl).pathname, code), ["invite.rejected.already_accepted.title"]],
      ["a set-password link", await signedOut(pickLink, code), [
        "setPassword.kicker", "setPassword.leadPick", "setPassword.form.newPassword", "setPassword.form.submit", "setPassword.notice",
      ]],
      ["a set-password link for an account with no username", await signedOut(setupLink, code), [
        "setPassword.titleSetUp", "setPassword.leadSetUp", "auth.fields.pickUsername",
      ]],
      ["a set-password link that is spent", await signedOut("/set-password?token=language-suite-spent", code), [
        "setPassword.spentTitle", "setPassword.spentBody", "auth.goSignIn",
      ]],
      ["the sign-in page after a new password", await signedOut("/signin?reset=1", code), [
        "auth.notice.good", "signin.passwordSet", "sourceLink.label", "sourceLink.about",
      ]],
    ];
    for (const [what, page, keys] of theirs) {
      const missing = missingWords(code, visibleText(page), keys);
      check(`[${code}] a browser asking for it: ${what} is in it`, htmlLang(page) === code && missing.length === 0,
            `lang=${htmlLang(page)}; missing ${missing.map((k) => `${k} "${words(code, k)}"`).join(", ")}`);
    }
    const inviteIn = visibleText(theirs[0]![1]);
    check(`[${code}] …the invitation names who sent it: "${said(code, "invite.title", { name: admin.name })}"`,
          inviteIn.includes(said(code, "invite.title", { name: admin.name })));
    check(`[${code}] …and the set-password link whose account it is: "${said(code, "setPassword.titlePick", { name: firstName })}"`,
          visibleText(theirs[5]![1]).includes(said(code, "setPassword.titlePick", { name: firstName })));

    // What the forms say back comes from the server action, in the language
    // of the request that posted the form.
    const refusal = said(code, "problems.auth.usernameShort", { min: 3 });
    const claimIn = await signedOut(new URL(openLink).pathname, code);
    const claimSaid = await (await new Browser().submit(openLink, claimIn, {
      name: "Lang Suite", username: "ab", password: TEST_PASSWORD,
    }, { "accept-language": code })).text();
    check(`[${code}] the registration form's refusal is in it: "${refusal}"`,
          visibleText(claimSaid).includes(refusal), visibleText(claimSaid).slice(0, 300));
    const setupIn = await signedOut(setupLink, code);
    const setupSaid = await (await new Browser().submit(`${APP}${setupLink}`, setupIn, {
      username: "ab", password: "ppp-suite-language-key-parked-outside",
    }, { "accept-language": code })).text();
    check(`[${code}] …and the set-password form's`, visibleText(setupSaid).includes(refusal), visibleText(setupSaid).slice(0, 300));
  }
  await db.user.update({ where: { id: aylaRow.id }, data: { preferredLocale: null } });
  await db.story.deleteMany({ where: { id: { in: [printing.id, finished.id] } } });
  await db.invite.deleteMany({ where: { email: { in: LANG_INVITES } } });
  await db.verification.deleteMany({ where: { value: { in: [unclaimed.id, aylaRow.id] } } });
  await db.user.delete({ where: { id: unclaimed.id } });

  // ------------------------------------------------------------------------
  console.info(
    "\n" + (failures.length === 0
      ? "ALL CHECKS PASSED"
      : `${failures.length} FAILED:\n  - ${failures.join("\n  - ")}`),
  );
  process.exitCode = failures.length === 0 ? 0 : 1;
}

/** A stored password must be a digest, never the password itself. */
async function passwordIsHashed(userId: string): Promise<boolean> {
  const account = await db.account.findFirst({
    where: { userId, providerId: "credential" },
    select: { password: true },
  });
  const stored = account?.password ?? "";
  return stored.length > 0 && !stored.includes(TEST_PASSWORD);
}

/**
 * What a reader sees: the markup without scripts, styles or tags, entities
 * decoded, whitespace collapsed. Scripts go first because the RSC payload in
 * them carries the messages sent to client components, so a check on the raw
 * HTML would find words the page does not show.
 */
function visibleText(html: string): string {
  return unescapeHtml(
    html
      .replace(/<script\b[\s\S]*?<\/script>/g, " ")
      .replace(/<style\b[\s\S]*?<\/style>/g, " ")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

const htmlLang = (html: string) => /<html\b[^>]*\blang="([^"]*)"/.exec(html)?.[1] ?? null;

/** Where two texts part, for a failure message that says what changed. */
function firstDifference(a: string, b: string): string {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `differs at ${i}: "${a.slice(Math.max(0, i - 30), i + 40)}" vs "${b.slice(Math.max(0, i - 30), i + 40)}"`;
}

/** The one `<form>` on the page whose markup contains a marker. */
function formContaining(html: string, marker: string): string | null {
  const forms = html.match(/<form\b[\s\S]*?<\/form>/g) ?? [];
  return forms.find((f) => f.includes(marker)) ?? null;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
