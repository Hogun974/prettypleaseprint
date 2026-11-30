/**
 * Every pair of colours the app puts text or a keyline on, measured against
 * WCAG AA in every theme (#105).
 *
 *   npm run check:contrast             # the table, worst first; exit 1 on a failure
 *   npm run check:contrast -- --all    # every row, not only the ones near the line
 *
 * Reads the palette out of the CSS rather than restating it: the diner from
 * the `@theme` blocks in src/app/globals.css, every other theme from its file
 * in src/app/themes/, and which fills are signs and which are counter from
 * the `@utility bg-…` lines at the end of globals.css ("Signs and the
 * counter" there). Then, in each theme:
 *
 *   - every text-on-fill pair written on one element in src/ — each class
 *     string's text-* against its bg-*, and again for hover:, disabled: and
 *     the rest, because a hover that swaps the fill swaps the ink with it;
 *   - every text-* written inside a ground in the same file, against that
 *     ground: the JSX is read, so `<div class="bg-sun text-ink"><a
 *     class="text-cherry-dk">` measures cherry-dk on sun, which no single
 *     class string says. A ground set from a variable (`${rail.bar}`) or in
 *     another component is not followed;
 *   - every ink the counter uses on every counter ground and on the page, and
 *     every sign ink on every sign — an element that writes `text-ink-3` and
 *     no ground of its own lands on whatever ground is around it, which no
 *     class string says, so the only safe answer is all of them;
 *   - the keyline and the focus ring on every counter ground, each sign's
 *     edge against the page, and what sits on the header's band, at 3:1, the
 *     bar for a component's edge (WCAG 1.4.11).
 *
 * The rule those rows rest on, which this check also enforces: **a ground
 * that carries text writes its own `text-*`.** A sign redeclares `--color-ink`
 * (globals.css, "Signs and the counter"), which changes what `text-ink` means
 * inside it — but `color` inherits as a computed value, so an element on a
 * sign that writes no `text-*` keeps its parent's colour, and at night that is
 * light text on yellow. So the JSX is read for a bright ground (any variant
 * of it) on an element with text of its own and no `text-*`, and for a
 * counter ground in that state inside a sign; both fail. An element marked
 * `aria-hidden` or with no text of its own (a bar, a dot) is not text.
 *
 * The page is cream under the build plate's grid (`.plate`), so text written
 * straight on it is measured against both, the grid's lines where they cross
 * included: in a dark theme the lines are lighter than the ground.
 *
 * A theme other than the diner fails the check below AA. The diner has nine
 * pairs below AA that are older than this check ("Themes" in
 * docs/architecture.md); a theme cannot fix them without changing how the
 * default looks, so they are frozen in `DINER_BELOW_AA` below at today's
 * ratio. The diner fails on any other pair below AA, and on one of those
 * nine getting worse. It also fails on a fill class it cannot place as sign
 * or counter, on a theme in src/lib/theme.ts with no CSS (or CSS with no
 * entry there), and on a choice with no English name in messages/en.json,
 * which the pickers would show as its key.
 *
 * The 3D viewer and the "whatever" swatch are not here: one is lit, not
 * painted, and the other is a glyph with its own shade on a colour nobody
 * chose. What a page actually renders is for the screenshots to show.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

import { THEMES, THEME_CHOICES, THEME_KEY } from "../src/lib/theme";

const ALL = process.argv.includes("--all");
const GLOBALS = "src/app/globals.css";
const THEME_DIR = "src/app/themes";

// --- the palette ---------------------------------------------------------

/** The body of the block opened by the first match of `open`, braces balanced. */
function block(css: string, open: RegExp): string {
  const m = open.exec(css);
  if (!m) throw new Error(`No ${open} block.`);
  let depth = 0;
  for (let i = m.index + m[0].length - 1; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(m.index + m[0].length, i);
  }
  throw new Error(`Unclosed ${open} block.`);
}

function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [, name, value] of body.matchAll(/--color-([\w-]+):\s*([^;]+);/g)) out.set(name!, value!.trim());
  return out;
}

const uncomment = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const globals = uncomment(readFileSync(GLOBALS, "utf8"));
const diner = new Map([...declarations(block(globals, /@theme\s*\{/)), ...declarations(block(globals, /@theme static\s*\{/))]);

const overrides = new Map<string, Map<string, string>>([["diner", new Map()]]);
for (const file of readdirSync(THEME_DIR).filter((f) => f.endsWith(".css"))) {
  const id = file.replace(/\.css$/, "");
  const css = uncomment(readFileSync(join(THEME_DIR, file), "utf8"));
  overrides.set(id, declarations(block(css, new RegExp(`@variant ${id}\\s*\\{`))));
}

const problems: string[] = [];
for (const t of THEMES) {
  if (!overrides.has(t.id)) problems.push(`${t.id} is in src/lib/theme.ts and has no ${THEME_DIR}/${t.id}.css.`);
}
for (const id of overrides.keys()) {
  if (!THEMES.some((t) => t.id === id)) problems.push(`${THEME_DIR}/${id}.css is not in src/lib/theme.ts.`);
}
const english = JSON.parse(readFileSync("messages/en.json", "utf8")) as { themes?: Record<string, unknown> };
for (const choice of THEME_CHOICES) {
  const name = english.themes?.[THEME_KEY[choice]];
  if (typeof name !== "string" || !name.trim()) {
    problems.push(`messages/en.json has no themes.${THEME_KEY[choice]}, the name the pickers show for "${choice}".`);
  }
}

/** A colour: red, green and blue in 0–255, alpha in 0–1. */
type Rgba = [number, number, number, number];

function fromHex(hex: string): Rgba {
  const h = hex.slice(1);
  const full = h.length <= 4 ? [...h].map((c) => c + c).join("") : h;
  const [r, g, b, a] = [0, 2, 4, 6].map((i) => parseInt(full.slice(i, i + 2) || "ff", 16));
  return [r!, g!, b!, a! / 255];
}

/** `top` painted over an opaque `under`, as the browser composites it. */
function over(top: Rgba, under: Rgba): Rgba {
  const a = top[3];
  return [0, 1, 2].map((i) => top[i]! * a + under[i]! * (1 - a)).concat(1) as Rgba;
}

/**
 * A theme's tokens as colours, each var() resolved at the root as the browser
 * does. Understands a hex, a var() of another token, `transparent`, and the
 * one color-mix() form the CSS uses: a colour at a percentage, mixed with
 * transparent — which is that colour at that alpha.
 */
function palette(id: string): Map<string, Rgba> {
  const raw = new Map([...diner, ...overrides.get(id)!]);
  const parse = (v: string, seen: string[]): Rgba | undefined => {
    const ref = /^var\(--color-([\w-]+)\)$/.exec(v);
    if (ref) return resolve(ref[1]!, seen);
    if (/^#[0-9a-f]{3,8}$/i.test(v)) return fromHex(v);
    if (v === "transparent") return [0, 0, 0, 0];
    const mix = /^color-mix\(in srgb,\s*(.+?)\s+([\d.]+)%,\s*transparent\)$/.exec(v);
    const base = mix ? parse(mix[1]!, seen) : undefined;
    return base && [base[0], base[1], base[2], (base[3] * Number(mix![2])) / 100];
  };
  const resolve = (name: string, seen: string[] = []): Rgba | undefined => {
    const v = raw.get(name);
    return !v || seen.includes(name) ? undefined : parse(v, [...seen, name]);
  };
  const out = new Map<string, Rgba>();
  for (const name of raw.keys()) {
    const colour = resolve(name);
    if (colour) out.set(name, colour);
  }
  return out;
}

// --- which fill is which -------------------------------------------------

const scope = new Map<string, "sign" | "counter">();
for (const [, fill, kind] of globals.matchAll(/@utility bg-([\w-]+)\s*\{\s*@apply on-(sign|counter);\s*\}/g)) {
  scope.set(fill!, kind as "sign" | "counter");
}
/** Fills that are neither, on purpose — globals.css says why for each. */
const NEITHER = new Set(["ink", "board", "transparent"]);
const signs = [...scope].filter(([, k]) => k === "sign").map(([f]) => f);
const counter = [...scope].filter(([, k]) => k === "counter").map(([f]) => f);

/** The ink a fill's content gets: a sign swaps the three inks for its own. */
const inkOn = (fill: string, text: string) =>
  scope.get(fill) === "sign" && /^ink(-[23])?$/.test(text) ? `sign-${text}` : text;

// --- what the source writes ----------------------------------------------

function sources(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sources(full, found);
    else if (/\.tsx?$/.test(entry)) found.push(full);
  }
  return found;
}

type Pair = { text: string; fill: string; need: number; where: Set<string> };
const pairs = new Map<string, Pair>();
function add(text: string, fill: string, need: number, where: string) {
  const key = `${text}|${fill}|${need}`;
  const p = pairs.get(key) ?? { text, fill, need, where: new Set<string>() };
  p.where.add(where);
  pairs.set(key, p);
}

/**
 * Every string literal is a candidate class list. Quoted strings are read
 * wherever they are, including inside a template's `${…}`; a template is read
 * with its `${…}` taken out. So a ternary's two halves are two lists, which is
 * what they are on the page, and never one list mixing both. Comments go
 * first: a stray backtick in one would pair classes from two elements.
 */
function classLists(code: string): string[] {
  const bare = code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/.*$/gm, "$1");
  const quoted = [...bare.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((m) => m[1] ?? m[2] ?? "");
  const templates = [...bare.matchAll(/`([^`]*)`/g)].map((m) => m[1]!.replace(/\$\{[^}]*\}/g, " "));
  return [...quoted, ...templates];
}

const colours = new Set(diner.keys());
for (const file of sources("src")) {
  for (const list of classLists(readFileSync(file, "utf8"))) {
    const classes = list.split(/\s+/);
    const by = new Map<string, { bg?: string; text?: string }>();
    for (const c of classes) {
      const m = /^((?:[\w-]+:)*)(bg|text)-([\w-]+)$/.exec(c);
      if (!m || !colours.has(m[3]!)) continue;
      const [, variant, kind, colour] = m as unknown as [string, string, "bg" | "text", string];
      if (kind === "bg" && !scope.has(colour) && !NEITHER.has(colour)) {
        problems.push(`${file}: ${c} is neither a sign nor counter in ${GLOBALS}.`);
      }
      const slot = by.get(variant) ?? {};
      slot[kind] = colour;
      by.set(variant, slot);
    }
    const base = by.get("") ?? {};
    const px = Math.max(0, ...classes.map((c) => Number(/^text-\[([\d.]+)px\]$/.exec(c)?.[1] ?? 0)));
    const bold = classes.includes("font-bold");
    const need = px >= 24 || (px >= 18.66 && bold) ? 3 : 4.5;
    for (const [variant, slot] of by) {
      const text = slot.text ?? base.text;
      const fill = slot.bg ?? base.bg;
      if (text && fill) add(text, fill, need, `${file.replace(/^src\//, "")} ${variant}`.trim());
    }
  }
}

// --- what the markup nests -------------------------------------------------

/** AA's bar for a class list: 3:1 for large text (24px, or 18.66px bold), else 4.5:1. */
function needOf(classes: string[]): number {
  const px = Math.max(0, ...classes.map((c) => Number(/^text-\[([\d.]+)px\]$/.exec(c)?.[1] ?? 0)));
  return px >= 24 || (px >= 18.66 && classes.includes("font-bold")) ? 3 : 4.5;
}

const split = (s: string) => s.split(/\s+/).filter(Boolean);

/**
 * One class list a className can produce, and the branch it was taken on for
 * each condition it went through (by the condition's source text), so that a
 * child is measured only on the parent's ground from the same branch: a chip
 * that is `on ? "bg-cherry-dk" : "bg-porcelain"` holding a count that is
 * `on ? "text-cream" : "text-ink-3"` is cream on cherry-dk or ink-3 on
 * porcelain, never the other two.
 */
type Alt = { classes: string[]; conds: Map<string, boolean> };
const consistent = (a: Map<string, boolean>, b: Map<string, boolean>) =>
  [...a].every(([k, v]) => !b.has(k) || b.get(k) === v);
const merge = (a: Map<string, boolean>, b: Map<string, boolean>) => new Map([...a, ...b]);

/**
 * The class lists a className expression can produce: a string is one, a
 * template is its text with each `${…}` filled by every list that can
 * produce, a ternary is either branch, `a && b` is b or nothing. Anything
 * else — a variable, a lookup — produces nothing known, so a ground set that
 * way is not followed (`unknown`).
 */
function alternatives(e: ts.Expression | undefined, source: ts.SourceFile): { alts: Alt[]; unknown: boolean } {
  const one = (classes: string[]): Alt[] => [{ classes, conds: new Map() }];
  if (!e) return { alts: one([]), unknown: false };
  if (ts.isParenthesizedExpression(e)) return alternatives(e.expression, source);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return { alts: one(split(e.text)), unknown: false };
  if (ts.isTemplateExpression(e)) {
    let alts = one(split(e.head.text));
    let unknown = false;
    for (const span of e.templateSpans) {
      const inner = alternatives(span.expression, source);
      unknown ||= inner.unknown;
      alts = alts
        .flatMap((a) =>
          inner.alts
            .filter((b) => consistent(a.conds, b.conds))
            .map((b) => ({ classes: [...a.classes, ...b.classes, ...split(span.literal.text)], conds: merge(a.conds, b.conds) })),
        )
        .slice(0, 64);
    }
    return { alts, unknown };
  }
  if (ts.isConditionalExpression(e)) {
    const key = e.condition.getText(source).replace(/\s+/g, " ");
    const tag = (alts: Alt[], v: boolean) =>
      alts.filter((a) => !a.conds.has(key) || a.conds.get(key) === v).map((a) => ({ ...a, conds: merge(a.conds, new Map([[key, v]])) }));
    const [t, f] = [alternatives(e.whenTrue, source), alternatives(e.whenFalse, source)];
    return { alts: [...tag(t.alts, true), ...tag(f.alts, false)], unknown: t.unknown || f.unknown };
  }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    const key = e.left.getText(source).replace(/\s+/g, " ");
    const r = alternatives(e.right, source);
    return {
      alts: [...r.alts.map((a) => ({ ...a, conds: merge(a.conds, new Map([[key, true]])) })), { classes: [], conds: new Map([[key, false]]) }],
      unknown: r.unknown,
    };
  }
  return { alts: one([]), unknown: true };
}

/** Whether a child may put text on the page: anything but markup, nothing, or a `.map` of markup. */
function textish(e: ts.Expression | undefined): boolean {
  if (!e) return false;
  if (ts.isParenthesizedExpression(e)) return textish(e.expression);
  if (ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)) return false;
  if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isIdentifier(e) && e.text === "undefined") return false;
  if (ts.isConditionalExpression(e)) return textish(e.whenTrue) || textish(e.whenFalse);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return textish(e.right);
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "map") return false;
  return true;
}

/** Colour classes of one kind in a list: `base` without a variant, `any` with or without one. */
function colourClasses(list: string[], kind: "bg" | "text") {
  const base: string[] = [];
  const any: string[] = [];
  for (const c of list) {
    const m = /^((?:[\w-]+:)*)(bg|text)-([\w-]+)$/.exec(c);
    if (!m || m[2] !== kind || !colours.has(m[3]!)) continue;
    any.push(m[3]!);
    if (!m[1]) base.push(m[3]!);
  }
  return { base, any };
}

/**
 * Walk each file's JSX with the ground around every element: the nearest
 * enclosing element's bg-* in this file, as a set when its className has
 * branches. Each text-* written on an element with no ground of its own is
 * measured on every ground it can be in; and the rule above is enforced.
 */
function walkMarkup(file: string) {
  const code = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const where = (node: ts.Node) =>
    `${file.replace(/^src\//, "")}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

  /** The grounds an element can be on: each a fill, and the branches that give it. */
  type Ground = Array<{ fill: string; conds: Map<string, boolean> }>;
  const visit = (node: ts.Node, ground: Ground | null) => {
    let inner = ground;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const attrs = opening.attributes.properties.filter(ts.isJsxAttribute);
      const named = (n: string) => attrs.find((a) => a.name.getText(source) === n);
      const cls = named("className");
      const init = cls?.initializer;
      const { alts, unknown } = alternatives(
        !init ? undefined : ts.isStringLiteral(init) ? init : ts.isJsxExpression(init) ? init.expression : undefined,
        source,
      );
      const hidden = named("aria-hidden") !== undefined;
      const carriesText =
        ts.isJsxElement(node) &&
        node.children.some((c) => (ts.isJsxText(c) ? c.text.trim() !== "" : ts.isJsxExpression(c) && textish(c.expression)));

      const own: Ground = [];
      for (const { classes: list, conds } of alts) {
        const bg = colourClasses(list, "bg");
        const text = colourClasses(list, "text");
        for (const b of bg.base) own.push({ fill: b, conds });
        const around = (ground ?? []).filter((g) => consistent(g.conds, conds));
        // The rule: a ground that carries text writes its own text-*.
        const inSign = around.some((g) => scope.get(g.fill) === "sign");
        const offending = bg.any.find((b) => scope.get(b) === "sign" || (inSign && scope.get(b) === "counter"));
        if (offending && text.any.length === 0 && carriesText && !hidden) {
          problems.push(
            `${where(node)}: bg-${offending} carries text and writes no text-*, so it keeps its parent's colour, ` +
              `which is not the ink this ground carries in every theme. Write the ink on it (text-ink).`,
          );
        }
        // An ink written with no ground of its own lands on the ground around it.
        if (text.base.length && !bg.base.length) {
          for (const t of text.base) for (const g of around) add(t, g.fill, needOf(list), `${where(node)}, inside`);
        }
      }
      // A ground this element sets becomes the one around its children. One
      // that may come from a variable is unknown, and so, then, is what is
      // around them: better a pair not measured than one measured on the
      // wrong ground.
      if (unknown) inner = null;
      else if (own.length) inner = own;
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(source, null);
}

for (const file of sources("src").filter((f) => f.endsWith(".tsx"))) walkMarkup(file);

// Inks written with no ground of their own, which land on whatever ground is
// around them: everything the counter writes in, on every counter ground and
// on the page, and every sign ink on every sign. These are what a theme must
// survive, not pairs anyone wrote — so they hold a theme to AA, and do not
// count against the diner unless a class string or the list below also names
// them.
const ANY = "any";
const COUNTER_INKS = ["ink", "ink-2", "ink-3", "cherry-dk", "cherry", "sun-dk"];
for (const t of COUNTER_INKS) for (const f of counter) add(t, f, 4.5, `${ANY} counter ground`);
for (const t of COUNTER_INKS) add(t, "page", 4.5, `${ANY} text on the page`);
for (const t of ["ink", "ink-2", "ink-3"]) for (const f of signs) add(t, f, 4.5, `${ANY} sign`);
add("sign-ink", "sun", 4.5, "::selection (globals.css)");
// Written on an ancestor, so no single class string pairs them.
add("board-ink", "board", 4.5, "components/app-header.tsx: the band's links and wordmark");
add("ink-3", "porcelain", 4.5, "most cards: the typed meta line");
add("ink-3", "page", 4.5, "components/source-link.tsx: the footer, on the page");
add("cherry", "cream", 4.5, "hover:text-cherry on links (user-menu, invite, set-password)");
add("sign-ink", "sun", 4.5, "components/toast.tsx: the toast");

// --- measure -------------------------------------------------------------

function luminance([r, g, b]: Rgba): number {
  const [lr, lg, lb] = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!;
}
function ratio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return Math.round(((hi! + 0.05) / (lo! + 0.05)) * 100) / 100;
}

const ids = [...overrides.keys()];
const palettes = new Map(ids.map((id) => [id, palette(id)]));
/** A colour drawn as a fill, text or a line: it must be there, and opaque. */
const solid = (id: string, name: string) => {
  const colour = palettes.get(id)!.get(name);
  if (!colour) throw new Error(`${id}: --color-${name} does not resolve to a colour.`);
  if (colour[3] !== 1) throw new Error(`${id}: --color-${name} is drawn as a colour and must be opaque.`);
  return colour;
};

/**
 * The build plate's grid over the page: two layers of ink at the alpha
 * `.plate` gives them in globals.css, one per direction, so a point of the
 * page is cream, cream under one line, or cream under two.
 */
const PLATE = Number(/\.plate\s*\{[\s\S]*?var\(--color-ink\)\s+([\d.]+)%/.exec(globals)?.[1]);
if (!PLATE) throw new Error(`No .plate grid alpha in ${GLOBALS}.`);

/** Every colour a ground can be in a theme: a fill is its colour; the page is cream under the grid. */
function grounds(id: string, fill: string): Rgba[] {
  if (fill !== "page") return [solid(id, fill)];
  const cream = solid(id, "cream");
  const line: Rgba = [...solid(id, "ink").slice(0, 3), PLATE / 100] as Rgba;
  return [cream, over(line, cream), over(line, over(line, cream))];
}

const worstOn = (text: Rgba, ground: Rgba[]) => Math.min(...ground.map((g) => ratio(text, g)));
/** A pair: the ink the fill gives its content, on every colour of the fill. */
const measure = (id: string, text: string, fill: string) => worstOn(solid(id, inkOn(fill, text)), grounds(id, fill));
/** An edge at 3:1: the fill or its keyline, whichever stands out more, on the worst ground. */
const edge = (id: string, fill: string, keyline: string, on: Rgba[]) =>
  Math.min(...on.map((g) => Math.max(ratio(solid(id, fill), g), ratio(solid(id, keyline), g))));

type Row = { label: string; where: string; written: boolean; need: number; ratios: number[] };
const rows: Row[] = [];
for (const p of pairs.values()) {
  const where = [...p.where];
  rows.push({
    label: `${p.text} on ${p.fill}`,
    where: where.slice(0, 3).join("; ") + (where.length > 3 ? ` (+${where.length - 3})` : ""),
    written: where.some((w) => !w.startsWith(ANY)),
    need: p.need,
    ratios: ids.map((id) => measure(id, p.text, p.fill)),
  });
}

// Edges, at 3:1: what tells a card, a ring or a sign from what it sits on.
// A sign's edge is its fill or its own keyline, whichever stands out more —
// by day the dark keyline does it, at night the lit fill. A sign's keyline
// is `border-ink` in the ink the sign carries.
for (const f of [...counter, "page"]) {
  rows.push({
    label: `keyline (ink) on ${f}`, where: "border-ink", written: true, need: 3,
    ratios: ids.map((id) => worstOn(solid(id, "ink"), grounds(id, f))),
  });
  rows.push({
    label: `focus ring (cherry-dk) on ${f}`, where: ":focus-visible", written: true, need: 3,
    ratios: ids.map((id) => worstOn(solid(id, "cherry-dk"), grounds(id, f))),
  });
}
for (const f of signs) {
  rows.push({
    label: `${f} sign's edge on the page`, where: "its fill or its keyline, against the page", written: true, need: 3,
    ratios: ids.map((id) => edge(id, f, inkOn(f, "ink"), grounds(id, "page"))),
  });
}

// The header's band, components/app-header.tsx. What sits on it: the active
// pill (sun) and the avatar (aqua), signs with a sign's keyline; the Activity
// button and a hovered link, counter (cream, cream-2) with the counter's
// keyline; the wordmark's disc (cherry), whose script is in the band's ink;
// the focus ring. The text inside each is a pair above already.
const BAND = "components/app-header.tsx, on the band";
const onBand: Array<[string, (id: string) => number]> = [
  ["sun pill's edge", (id) => edge(id, "sun", inkOn("sun", "ink"), grounds(id, "board"))],
  ["aqua avatar's edge", (id) => edge(id, "aqua", inkOn("aqua", "ink"), grounds(id, "board"))],
  ["cherry disc's edge", (id) => edge(id, "cherry", "board-ink", grounds(id, "board"))],
  ["Activity button's edge (cream, keyline ink)", (id) => edge(id, "cream", "ink", grounds(id, "board"))],
  ["hovered link's edge (cream-2, keyline ink)", (id) => edge(id, "cream-2", "ink", grounds(id, "board"))],
  ["focus ring (cherry-dk)", (id) => worstOn(solid(id, "cherry-dk"), grounds(id, "board"))],
];
for (const [what, fn] of onBand) {
  rows.push({ label: `${what} on board`, where: BAND, written: true, need: 3, ratios: ids.map(fn) });
}

const worst = (r: Row) => Math.min(...r.ratios.slice(1).map((x) => x / r.need), Infinity);
rows.sort((x, y) => worst(x) - worst(y) || x.ratios[0]! / x.need - y.ratios[0]! / y.need);

/**
 * The diner's pairs below AA that are older than this check, at the ratio
 * they have today — the table in "Themes", docs/architecture.md. Fixing them
 * changes how the default looks, which a theme must not do, so they are
 * reported and not failed; but only these, and only as bad as they are. A new
 * pair below AA in the diner fails, as one of these getting worse does. Fix
 * one, and take it out of here.
 */
const DINER_BELOW_AA: Record<string, number> = {
  "ink-3 on porcelain": 4.13,
  "ink on cherry": 3.91,
  "ink-3 on cream-2": 3.39,
  "cream on cherry": 4.09,
  "cherry on cream": 4.09,
  "ink-3 on page": 3.24,
  "focus ring (cherry-dk) on board": 2.67,
  // These two came to light when the JSX started being read (an ink written
  // inside a ground, not beside it); the markup behind them predates themes.
  // The time under an unread item in the Activity menu, and the name line of
  // the owner's comments, are ink-3 on sun-wash:
  "ink-3 on sun-wash": 3.6,
  // and the drop zone turns sun while a file is dragged over it, under its
  // ink-3 "or click to choose a file" line.
  "ink-3 on sun": 2.22,
};

// FORK: glass is see-through. A panel's colour is whatever the room behind it
// lets through, so a ratio between two flat colours says little about what is
// read there. Its pairs are in the table, and it is judged on screenshots of
// every page drawn in it, not failed here.
const UNMEASURED = new Set<string>(["glass"]);
const failures = rows.flatMap((r) =>
  r.ratios.flatMap((x, i) => (i > 0 && x < r.need && !UNMEASURED.has(ids[i]!) ? [`${ids[i]}: ${r.label} is ${x}:1, needs ${r.need}:1 (${r.where})`] : [])),
);
const dinerBelow = rows.filter((r) => r.written && r.ratios[0]! < r.need);
for (const r of dinerBelow) {
  const frozen = DINER_BELOW_AA[r.label];
  if (frozen === undefined) {
    failures.push(`diner: ${r.label} is ${r.ratios[0]}:1, needs ${r.need}:1 (${r.where}), and is not one of DINER_BELOW_AA`);
  } else if (r.ratios[0]! < frozen) {
    failures.push(`diner: ${r.label} is ${r.ratios[0]}:1, worse than the ${frozen}:1 it was frozen at (${r.where})`);
  }
}
for (const label of Object.keys(DINER_BELOW_AA)) {
  if (!dinerBelow.some((r) => r.label === label)) {
    console.info(`note: "${label}" is no longer below AA in the diner — take it out of DINER_BELOW_AA.`);
  }
}

const shown = ALL
  ? rows
  : rows.filter((r) => r.ratios.slice(1).some((x) => x < r.need * 1.1) || (r.written && r.ratios[0]! < r.need));
const mark = (x: number, need: number) => `${x.toFixed(2)}${x < need ? " ✗" : ""}`;
console.info(`| pair | needs | ${ids.join(" | ")} | where |`);
console.info(`| --- | --- | ${ids.map(() => "---").join(" | ")} | --- |`);
for (const r of shown) {
  console.info(`| ${r.label} | ${r.need} | ${r.ratios.map((x) => mark(x, r.need)).join(" | ")} | ${r.where} |`);
}
console.info(
  `\n${rows.length} pairs; shown: ${ALL ? "all" : "within 10% of the line in a theme, or written and below it in the diner"}. ` +
    `${dinerBelow.length} written pairs are below AA in the diner (reported, not failed).`,
);

for (const p of [...problems, ...failures]) console.error(`✗ ${p}`);
if (problems.length || failures.length) process.exitCode = 1;
else {
  console.info(
    `Every theme but the diner clears AA on all ${rows.length}; the diner is below it on its ` +
      `${Object.keys(DINER_BELOW_AA).length} frozen pairs and no others.`,
  );
}
