/**
 * Jobs popover parity: geometry, status marks, JSX wiring and host theme data.
 * HOST_APP must name a Paseo checkout; without it checks run but exit 2 (incomplete).
 * Exit 0 requires both halves. JSX is read through the shared source-shape helper.
 *
 * Run from paseo-plugin:
 *   npx tsc client/jobs-popover-layout.ts --outDir .dbg-jobs --rootDir . \
 *     --module commonjs --moduleResolution node --target ES2022 --skipLibCheck
 *   echo '{"type":"commonjs"}' > .dbg-jobs/package.json
 *   cp ../harness/jobs-popover-check.cjs .dbg-jobs/
 *   cd .dbg-jobs && HOST_APP=/path/to/paseo node jobs-popover-check.cjs
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const sourceRoot = path.resolve(__dirname, "..", "..");
const shape = require(path.join(sourceRoot, "harness/source-shape.cjs"));
const readSource = (relative) => shape.codeOnly(fs.readFileSync(path.join(sourceRoot, relative), "utf8"));

const layout = require("./client/jobs-popover-layout.js");

let failures = 0;
let checks = 0;
function check(what, actual, expected) {
  checks += 1;
  if (Object.is(actual, expected)) return;
  failures += 1;
  console.error(`  FAIL ${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function assert(what, condition, detail) {
  checks += 1;
  if (condition) return;
  failures += 1;
  console.error(`  FAIL ${what}${detail === undefined ? "" : `: ${detail}`}`);
}

console.log("row geometry");

const EXPECTED = {
  ROW_GAP: 8,
  ROW_PADDING_HORIZONTAL: 8,
  ROW_PADDING_VERTICAL_COMPACT: 8,
  ROW_PADDING_VERTICAL_WIDE: 4,
  ROW_MARGIN_HORIZONTAL: 4,
  ROW_BORDER_RADIUS: 6,
  ROW_MIN_HEIGHT_COMPACT: 44,
  ROW_MIN_HEIGHT_WIDE: 32,
  MARK_BOX: 14,
  MARK_DOT_SIZE: 6,
  TITLE_FONT_SIZE: 14,
  FACTS_FONT_SIZE: 12,
  PAGE_PADDING_VERTICAL: 4,
  PAGE_GAP: 0,
  POPOVER_HOST_PADDING: 0,
  POPOVER_CANCEL_MARGIN: 0,
  POPOVER_PAGE_PADDING_VERTICAL: 4,
  // The folded section's disclosure row, and the rule above it.
  CHEVRON_BOX: 14,
  CHEVRON_ROTATION_EXPANDED: "90deg",
  ROW_ACTIVE_FILL: "surface2",
  SECTION_SEPARATOR_HEIGHT: 1,
  SECTION_SEPARATOR_MARGIN_VERTICAL: 4,
  SECTION_SEPARATOR_COLOR: "border",
};
for (const [name, expected] of Object.entries(EXPECTED)) check(name, layout[name], expected);

// The chevron's box is the same slot a row's mark uses — one rail, one number.
// Asserted as an equality rather than two literals, so a future edit that moves
// only one of them is red here.
check("the chevron box is the row mark's box", layout.CHEVRON_BOX, layout.MARK_BOX);

const wide = layout.rowBox({ compact: false, touchPrimary: false });
check("rowBox(wide).gap", wide.gap, 8);
check("rowBox(wide).paddingVertical", wide.paddingVertical, 4);
check("rowBox(wide).minHeight", wide.minHeight, 32);
check("rowBox(wide).marginHorizontal", wide.marginHorizontal, 4);
check("rowBox(wide).paddingHorizontal", wide.paddingHorizontal, 8);
check("rowBox(wide).borderRadius", wide.borderRadius, 6);
const compact = layout.rowBox({ compact: true, touchPrimary: false });
check("rowBox(compact).paddingVertical", compact.paddingVertical, 8);
check("rowBox(compact).minHeight", compact.minHeight, 44);
const wideTouch = layout.rowBox({ compact: false, touchPrimary: true });
check("rowBox(wide touch).paddingVertical", wideTouch.paddingVertical, 8);
check("rowBox(wide touch).minHeight", wideTouch.minHeight, 44);

const column = layout.rowTextColumn();
check("rowTextColumn().flexGrow", column.flexGrow, 1);
check("rowTextColumn().flexBasis", column.flexBasis, "auto");
check("rowTextColumn().minWidth", column.minWidth, 0);
assert("rowTextColumn() declares no gap", !("gap" in column), Object.keys(column).join(","));

console.log("\ncomposed inset");

const root = layout.popoverRootBox();
check("popoverRootBox().margin stays flush inside Paseo 0.20 raw surface", root.margin, 0);
check("popoverRootBox().paddingVertical supplies the page's vertical inset", root.paddingVertical, 4);

const composedLeading =
  layout.POPOVER_HOST_PADDING + root.margin + layout.ROW_MARGIN_HORIZONTAL + layout.ROW_PADDING_HORIZONTAL;
const composedTop =
  layout.POPOVER_HOST_PADDING + root.margin + root.paddingVertical;
const subagentLeading = layout.ROW_MARGIN_HORIZONTAL + layout.ROW_PADDING_HORIZONTAL;

check("a subagent row's mark sits 12 from the content edge", subagentLeading, 12);
check("the popover composes to the subagent panel's indent", composedLeading, subagentLeading);
check("composed indent is 0 + 0 + 4 + 8", composedLeading, 0 + 0 + 4 + 8);
check("the first row starts 4 from the top, as the subagent panel's does", composedTop, 4);
check("composed top is host 0 + margin 0 + body 4", composedTop, 0 + 0 + 4);
assert(
  "the body supplies MenuPage's vertical padding once (host rawPage adds none)",
  composedTop === layout.PAGE_PADDING_VERTICAL,
  `top ${composedTop} vs MenuPage's ${layout.PAGE_PADDING_VERTICAL}`,
);

console.log("\nstatus → mark");
const sharedJobsPath =
  process.env.SHARED_JOBS ?? path.resolve(__dirname, "..", "..", "paseo-plugin", "shared", "jobs.ts");

function readArrayLiteral(name) {
  if (!fs.existsSync(sharedJobsPath)) return undefined;
  const source = fs.readFileSync(sharedJobsPath, "utf8");
  const found = new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const`).exec(source);
  if (found === null) return undefined;
  const entries = [...found[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  return entries.length === 0 ? undefined : entries;
}

const JOB_STATUSES = readArrayLiteral("JOB_STATUSES");
const LIVE = readArrayLiteral("LIVE_JOB_STATUSES");
assert(
  "JOB_STATUSES is readable out of shared/jobs.ts (the oracle)",
  JOB_STATUSES !== undefined,
  `no array literal in ${sharedJobsPath}`,
);
assert("LIVE_JOB_STATUSES is readable out of shared/jobs.ts", LIVE !== undefined, sharedJobsPath);

const marks = {};
for (const status of JOB_STATUSES ?? []) marks[status] = layout.statusMark(status);
for (const status of JOB_STATUSES ?? []) {
  const mark = marks[status];
  if (mark === undefined) {
    assert(`${status}: the layout has a mark for it`, false, "statusMark() returned undefined");
    continue;
  }
  const live = (LIVE ?? []).includes(status);
  check(`${status}: ${live ? "live" : "settled"} → ${live ? "ring" : "dot"}`, mark.kind, live ? "ring" : "dot");
  if (live) {
    assert(
      `${status}'s ring carries no colour token of its own`,
      !Object.prototype.hasOwnProperty.call(mark, "color"),
      Object.keys(mark).join(","),
    );
  }
}
check("failed fills its dot with statusDanger", layout.statusMark("failed")?.color, "statusDanger");
check("completed fills its dot with border", layout.statusMark("completed")?.color, "border");
check("killed fills its dot with border, not danger", layout.statusMark("killed")?.color, "border");

console.log("\nthe folded section's disclosure row");

// The interaction rules are pure functions in the layout module, so they are
// asserted by calling them rather than by reading the component's JSX. A
// pattern-match on the ternary would pass for the wrong reasons; a call with each
// of the four hover/pressed combinations pins the rule itself.
check("at rest the row paints no fill", layout.rowActiveFill(false, false), undefined);
check("hover fills the row with surface2", layout.rowActiveFill(true, false), "surface2");
check("press fills the row with surface2", layout.rowActiveFill(false, true), "surface2");
check("hover and press together still fill once", layout.rowActiveFill(true, true), "surface2");
check("the fill token is the one the theme carries", layout.ROW_ACTIVE_FILL, "surface2");
check("at rest the chevron is muted", layout.chevronColorToken(false, false), "foregroundMuted");
check("hover lifts the chevron to foreground", layout.chevronColorToken(true, false), "foreground");
check("press lifts the chevron to foreground", layout.chevronColorToken(false, true), "foreground");

// The rotation is a value, so "it follows `expanded` and nothing else" is checkable:
// collapsed is no transform at all, expanded is exactly the host's 90deg.
check("a collapsed section does not rotate the chevron", layout.chevronRotation(false), undefined);
const expandedRotation = layout.chevronRotation(true);
assert(
  "an expanded section rotates the chevron 90deg, once",
  Array.isArray(expandedRotation) && expandedRotation.length === 1 &&
    expandedRotation[0].rotate === "90deg",
  JSON.stringify(expandedRotation),
);
check("the rotation is the host's", expandedRotation?.[0]?.rotate, layout.CHEVRON_ROTATION_EXPANDED);

// The rule above the folded section: both groups must have something in them.
check("no rule with nothing running", layout.sectionDivided(0, 3), false);
check("no rule with nothing settled", layout.sectionDivided(2, 0), false);
check("no rule with neither", layout.sectionDivided(0, 0), false);
check("a rule when both groups have rows", layout.sectionDivided(1, 1), true);
check("a rule with several on each side", layout.sectionDivided(4, 9), true);

// Check the JSX consumers, not just the helpers they are meant to use.
console.log("\nUI wiring");
const pillSource = readSource("paseo-plugin/client/jobs-pill.tsx");
const spinnerSource = readSource("paseo-plugin/client/jobs-spinner.tsx");
const ringSource = readSource("paseo-plugin/client/status-ring.tsx");
const pillElements = shape.jsxElements(pillSource);
const attr = (element, name) => shape.attributeOf(element, name)?.value ?? "";
const calls = (expression, name) => shape.callArguments(expression, name);
check("job and note rows apply rowBox(compact)", pillElements.filter((element) =>
  element.tag === "View" && calls(attr(element, "style"), "rowBox").some((args) => shape.mentions(args, "compact"))).length, 2);
assert("the text column applies rowTextColumn", pillElements.some((element) =>
  element.tag === "View" && calls(attr(element, "style"), "rowTextColumn").length === 1));
assert("popover root is built with popoverRootBox", /const\s+root\s*=\s*popoverRootBox\(\s*\)/.test(pillSource));
// Three branches: unreadable registry, nothing to show, and the grouped list.
// Each wraps its body in the same root box.
check("all three popover branches apply the root box", pillElements.filter((element) =>
  element.tag === "View" && attr(element, "style").trim() === "root").length, 3);
const rows = pillElements.filter((element) => ["JobRow", "NoteLine"].includes(element.tag));
// JobRow appears once for the live group and once for the expanded settled group;
// NoteLine covers the unreadable note, the all-settled note and — since the stop
// button (2026-11-11) — the per-row stop note. Five call sites, all taking host
// density.
assert("rows and notes take host compact density", rows.length === 5 && rows.every((element) =>
  attr(element, "compact").replace(/\s/g, "") === "layout.compact"));
// Read-only rows, one pressable exception. A job row is never pressable (killing a
// job is the model's `job_kill` tool), and nothing here scrolls. The finished
// section's header IS pressable — DSH's own list renders it as a `button` with
// `aria-expanded` — so the rule is "no Pressable inside a row", not "no Pressable".
assert("no inner scroll view", !pillElements.some((element) => element.tag === "ScrollView"));
const pressables = pillElements.filter((element) => element.tag === "Pressable");
// Two since the stop button (2026-11-11): the disclosure header, and the trailing
// control a running row mounts. **Identified by their contracts, not by position**:
// the header is the one that publishes `aria-expanded`, the stop button is the one
// whose accessible name is built from the row's title. Position-based selection is
// what broke when the button was added before the header in file order — and it
// would break again the next time the file is reordered.
check("the popover has exactly two pressable elements (the header and the row's stop button)", pressables.length, 2);
const pressable = pressables.find((element) => shape.mentions(attr(element, "accessibilityState"), "expanded"));
const stopPressable = pressables.find((element) => element !== pressable);

// **The only `Pressable` is the folded section's header.** This used to be asserted
// with a regex over the whole file, which a `Pressable` anywhere else would also
// satisfy. There is one element now, so its own attributes are the evidence: the
// disclosure contract lives on it, and a job row still cannot reach a `Pressable`.
assert("the first pressable is the settled header",
  pressable !== undefined && shape.hasAttribute(pressable, "onPress")
    && attr(pressable, "accessibilityRole").trim() === "button",
  pressable === undefined ? "no Pressable" : JSON.stringify(pressable.attributes.map((a) => a.name)));
// The row is still not pressable as a whole: the stop control is a child element
// in its trailing slot, and the row itself carries no handler. A refactor that put
// `onPress` on the row would make the panel's whole width a button.
assert("job rows stay read-only", (() => {
  const body = shape.functionBody(pillSource, "JobRow");
  if (body === undefined) return false;
  // The row itself is a `View` with no handler; the stop control is a **child**
  // element in its trailing slot (2026-11-11), so the row's own element must not
  // carry `onPress` — that is what would make the whole panel width a button.
  const rowElements = shape.jsxElements(body);
  return !rowElements.some((element) => element.tag === "Pressable")
    && !rowElements.some((element) => element.tag === "View" && shape.hasAttribute(element, "onPress"))
    && rowElements.some((element) => element.tag === "StopJobButton");
})());

// **The row's stop button** (design 2026-11-11). It is a `button` with a name that
// carries the job's title, it disables itself while pending, and it is the row's
// only pressable — the row-level read-only rule above still holds.
assert("the row's stop button is a labelled button",
  stopPressable !== undefined
    && shape.hasAttribute(stopPressable, "onPress")
    && attr(stopPressable, "accessibilityRole").trim() === "button",
  stopPressable === undefined ? "no stop Pressable" : JSON.stringify(stopPressable.attributes.map((a) => a.name)));
assert("the stop button's accessible name carries the row's title",
  stopPressable !== undefined
    && shape.mentions(attr(stopPressable, "accessibilityLabel"), "jobStopA11yLabel")
    && shape.mentions(attr(stopPressable, "accessibilityLabel"), "jobRowTitle"),
  stopPressable === undefined ? "" : attr(stopPressable, "accessibilityLabel"));
assert("the stop button disables itself while pending",
  stopPressable !== undefined && attr(stopPressable, "disabled").trim() === "pending",
  stopPressable === undefined ? "" : attr(stopPressable, "disabled"));
assert("the stop button sets its own disabled accessibility state",
  stopPressable !== undefined && shape.mentions(attr(stopPressable, "accessibilityState"), "disabled"),
  stopPressable === undefined ? "" : attr(stopPressable, "accessibilityState"));
assert("the stop button's touch target is enlarged", (() => {
  if (stopPressable === undefined) return false;
  if (attr(stopPressable, "hitSlop").trim() !== "touch") return false;
  // `touch` is the 8-per-side box built from the shared constant; asserting the
  // wiring here (not a magic number in the JSX) is what keeps the target honest.
  const body = shape.functionBody(pillSource, "StopJobButton") ?? "";
  return ["top", "bottom", "left", "right"].every((side) =>
    new RegExp(`${side}:\\s*JOB_STOP_HIT_SLOP`).test(body));
})(), stopPressable === undefined ? "no stop Pressable" : attr(stopPressable, "hitSlop"));

// **The reader itself.** `shape.functionBody` used to return the *parameter
// object* for a destructuring signature — the first `{` after the header is the
// params, not the body — so every assertion built on it was checking
// `"{ job, theme, text, compact }"` instead of the function. That made
// "job rows stay read-only" above unfalsifiable: injecting a `Pressable` into
// `JobRow` left it green. These two pin the reader's contract directly, so a
// regression in it is a red check here rather than a silent hole in another one.
const settledBody = shape.functionBody(pillSource, "SettledHeader");
assert(
  "the body reader returns a function body, not its parameter list",
  settledBody !== undefined && settledBody.includes("<Pressable"),
  settledBody === undefined ? "undefined" : JSON.stringify(settledBody.slice(0, 60)),
);
assert(
  "the body reader stops at the right function when names share a prefix",
  (() => {
    // `SettledHeader` is a prefix-free name, so the collision case needs a pair
    // that exists: `JobRow` and `JobRows` would be it, but this file has none —
    // so assert the reader's own name boundary on a synthetic source instead.
    const probe = "function rows() {\n  return 1;\n}\nfunction rowsExtra() {\n  return 2;\n}";
    const body = shape.functionBody(probe, "rows");
    return body !== undefined && body.includes("return 1") && !body.includes("return 2");
  })(),
);

// **The disclosure row's own wiring**, all read off that one element.
assert("the header reads the section's state for its accessibility",
  shape.mentions(attr(pressable, "accessibilityState"), "expanded"));
assert("the header labels itself with the words and the count",
  shape.mentions(attr(pressable, "accessibilityLabel"), "settledLabel")
    && shape.mentions(attr(pressable, "accessibilityLabel"), "count"),
  attr(pressable, "accessibilityLabel"));
// `aria-expanded` is web-only and spread in, which is how the host writes it
// (`isWeb ? { "aria-expanded": open } : null`). React Native Web ignores
// `accessibilityState.expanded`, so without this the button's state is unreadable
// on the only platform this popover renders on.
const webProps = attr(pressable, "{...spread}");
assert("the header sets aria-expanded on web only",
  webProps.includes("aria-expanded") && webProps.includes('Platform.OS === "web"'),
  webProps);
assert("the header styles itself from its own pressable state",
  attr(pressable, "style").trim() === "rowStyle",
  attr(pressable, "style"));
// The fill rule itself is asserted as a function above; this is the wiring that
// makes it reach the screen — the callback has to read both flags, and the colour
// has to come out of the theme rather than a literal.
const fillCalls = calls(pillSource, "rowActiveFill");
// Two callbacks use the rule since 2026-11-11: the header (hover/press from its
// `style` callback) and the stop button (hover/press tracked as state, because its
// **glyph** changes colour too and a `style` callback cannot reach a child).
assert("the header's style callback reads hover and press",
  fillCalls.length === 2 && fillCalls.some((args) =>
    shape.mentions(args, "hovered") && shape.mentions(args, "pressed")),
  JSON.stringify(fillCalls));
assert("the stop button's fill reads its hover state and press",
  fillCalls.some((args) => shape.mentions(args, "hot") && shape.mentions(args, "pressed")),
  JSON.stringify(fillCalls));
assert("the row's fill is taken from the theme by token",
  /theme\.colors\[\s*active\s*\]/.test(pillSource));
assert("the disclosure row keeps the track row's box",
  calls(pillSource, "rowBox").some((args) => shape.mentions(args, "compact")));

// **The chevron is the host's icon, not a text glyph.** A glyph would look
// plausible and break the moment the host's icon font or size changes.
assert("the folded section no longer draws a text chevron",
  !pillSource.includes("▾") && !pillSource.includes("▸"));
const chevrons = pillElements.filter((element) => element.tag === "Icon");
// Two host icons since 2026-11-11: the disclosure chevron and the stop glyph.
// Selected by name rather than position.
check("the popover draws exactly two host icons (the chevron and the stop glyph)", chevrons.length, 2);
const chevron = chevrons.find((element) => attr(element, "name").trim() === "ChevronRight");
const stopGlyph = chevrons.find((element) => element !== chevron);
assert("the chevron is the host's ChevronRight",
  chevron !== undefined && attr(chevron, "name").trim() === "ChevronRight",
  chevron === undefined ? "no Icon" : attr(chevron, "name"));
assert("the chevron is sized by the shared icon slot",
  chevron !== undefined && shape.mentions(attr(chevron, "size"), "CHEVRON_BOX"),
  chevron === undefined ? "no Icon" : attr(chevron, "size"));
assert("the chevron's colour follows the row's active state",
  chevron !== undefined && shape.mentions(attr(chevron, "color"), "chevronColorToken"),
  chevron === undefined ? "no Icon" : attr(chevron, "color"));
// The rotation rule is asserted as a value above; here it is the wiring: the
// transform has to come from that function and take `expanded`.
const rotations = calls(pillSource, "chevronRotation");
assert("the chevron's rotation is driven by `expanded` alone",
  rotations.length === 1 && shape.mentions(rotations[0], "expanded"),
  JSON.stringify(rotations));
// The stop glyph is Lucide's stop square (the host's own `STOP_ICON`), sized by the
// design's constant and tinted from the theme's danger token when hot.
assert("the stop glyph is the Square, at the design's size",
  stopGlyph !== undefined && attr(stopGlyph, "name").trim() === "Square"
    && shape.mentions(attr(stopGlyph, "size"), "JOB_STOP_GLYPH"),
  stopGlyph === undefined ? "no stop Icon" : `${attr(stopGlyph, "name")} / ${attr(stopGlyph, "size")}`);
assert("the stop glyph turns destructive while hot",
  stopGlyph !== undefined && shape.mentions(attr(stopGlyph, "color"), "statusDanger")
    && shape.mentions(attr(stopGlyph, "color"), "foregroundMuted"),
  stopGlyph === undefined ? "" : attr(stopGlyph, "color"));
assert("the rotation is wired into the chevron's box",
  /\btransform:\s*chevronRotation\(/.test(pillSource));

// **The label/count split.** The words are the row's title (14 / foreground); the
// number sits in the host's trailing muted slot (12 / foregroundMuted), which is
// what `rowTrailing` and `SettingsRowHeader`'s `summary` do — not "3 finished"
// spelled into one sentence.
const textsAfterHeader = pressable === undefined
  ? []
  : pillElements.filter((element) => element.tag === "Text" && element.start > pressable.start);
assert("the header draws a label and a count", textsAfterHeader.length >= 2,
  String(textsAfterHeader.length));
const [labelText, countText] = textsAfterHeader;
assert("the label is the row's title type, in foreground",
  labelText !== undefined
    && shape.mentions(attr(labelText, "style"), "TITLE_FONT_SIZE")
    && shape.mentions(attr(labelText, "style"), "foreground")
    && !shape.mentions(attr(labelText, "style"), "foregroundMuted"),
  labelText === undefined ? "no label Text" : attr(labelText, "style"));
assert("the count is the muted trailing type",
  countText !== undefined
    && shape.mentions(attr(countText, "style"), "FACTS_FONT_SIZE")
    && shape.mentions(attr(countText, "style"), "foregroundMuted"),
  countText === undefined ? "no count Text" : attr(countText, "style"));
// **The split itself: two elements, in that order, with different children.** The
// claim the design makes is "the number is not part of the sentence", and the only
// thing that can falsify it is the *shape*: a single `Text` rendering both would
// have the count inside the label's children. Reading the label's children and
// requiring the count to be absent from them is the direct check; requiring the
// two `Text`s to be distinct elements is what stops a refactor from collapsing
// them back into one line of copy.
assert("the label and the count are two different elements",
  labelText !== undefined && countText !== undefined && labelText.start !== countText.start);
assert("the count sits after the label in the row",
  labelText !== undefined && countText !== undefined && countText.start > labelText.start);
// The label's own children render `settledLabel` and never `count`; the count's
// children render `count`. `jsxElements` reports where an opening tag *ends*, so
// each span runs from its own tag to the next element's — the children in between.
// That is what "the number is not part of the sentence" means structurally, and it
// fails if the two are ever merged back into one `Text`.
const spanFrom = (element, limit) =>
  element === undefined ? "" : pillSource.slice(element.end, Math.min(limit, pillSource.length));
const labelSpan = spanFrom(labelText, countText?.start ?? pillSource.length);
const countSpan = spanFrom(countText, chevron?.start ?? pillSource.length);
assert("the label's own children render the words and not the number",
  /settledLabel/.test(labelSpan) && !/\bcount\b/.test(labelSpan),
  JSON.stringify(labelSpan.slice(0, 140)));
assert("the count's own children render the number",
  /\bcount\b/.test(countSpan),
  JSON.stringify(countSpan.slice(0, 140)));

// **The rule above the folded section.** A `View`, drawn from the shared
// constants, and only when `sectionDivided` says both groups have rows.
const separatorViews = pillElements.filter((element) =>
  element.tag === "View" && attr(element, "style").trim() === "separator");
check("the divider is a View, not a pressable", separatorViews.length, 1);
const dividedCalls = calls(pillSource, "sectionDivided");
assert("the divider's condition is the both-groups rule",
  dividedCalls.length === 1
    && shape.mentions(dividedCalls[0], "live")
    && shape.mentions(dividedCalls[0], "settled"),
  JSON.stringify(dividedCalls));
// **`divided` has to actually gate the divider.** The assertion above only proves
// `sectionDivided(...)` is *called*; it stays green when the JSX renders the
// separator unconditionally (`<View style={separator} />`) or behind `{true ? …}`
// — both were measured at 205/205 before this pair was added. So the gate is read
// structurally: walk back from the separator element to the `{` that wraps it, and
// require the expression inside to start with `divided` followed by `?` or `&&`.
// Formatting-independent: the search is over braces, so line breaks and wrapping
// cannot change the answer.
const enclosingBrace = (source, index) => {
  let depth = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (source[i] === "}") depth += 1;
    else if (source[i] === "{") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
};
const separatorElement = separatorViews[0];
const gateBrace = separatorElement === undefined ? -1 : enclosingBrace(pillSource, separatorElement.start);
const gateExpression = gateBrace < 0 ? "" : pillSource.slice(gateBrace + 1, separatorElement.start).trim();
assert("the divider is rendered behind the `divided` gate",
  /^divided\s*[?&]/.test(gateExpression),
  JSON.stringify(gateExpression));
// And `divided` has to be that call's result, not merely a name that happens to be
// truthy — a `const divided = true;` would satisfy the gate above.
const popoverSourceForGate = shape.functionBody(pillSource, "makeJobsPopover") ?? "";
assert("the gate is the both-groups call's result",
  /const\s+divided\s*=\s*sectionDivided\(\s*live\.length\s*,\s*settled\.length\s*\)/.test(popoverSourceForGate),
  JSON.stringify((/const\s+divided[^;]*;/.exec(popoverSourceForGate) ?? [""])[0]));
assert("the divider takes the host separator's geometry",
  /\bheight:\s*SECTION_SEPARATOR_HEIGHT\b/.test(pillSource)
    && /\bmarginVertical:\s*SECTION_SEPARATOR_MARGIN_VERTICAL\b/.test(pillSource)
    && /theme\.colors\[\s*SECTION_SEPARATOR_COLOR\s*\]/.test(pillSource));
// The host's separator comment: "No horizontal margin … the rule still runs the
// full width of the surface". An inset rule would read as a tick between chips.
assert("the divider is not inset horizontally",
  !/marginHorizontal/.test((/const separator = \{[\s\S]*?\};/.exec(pillSource) ?? [""])[0]));
// And it has to sit *above* the header it introduces. Read inside `makeJobsPopover`,
// because that is where the order exists: `SettledHeader` is *defined* earlier in the
// file, so a file-position comparison would say nothing about the rendered order.
const popoverBody = shape.functionBody(pillSource, "makeJobsPopover") ?? "";
const separatorAt = popoverBody.indexOf("style={separator}");
const headerAt = popoverBody.indexOf("<SettledHeader");
assert("the divider precedes the folded section",
  separatorAt >= 0 && headerAt >= 0 && separatorAt < headerAt,
  `separator@${String(separatorAt)} header@${String(headerAt)}`);

assert("the job mark passes its theme to JobsSpinner", pillElements.some((element) =>
  element.tag === "JobsSpinner" && attr(element, "theme").trim() === "theme"));
assert("spinner colour comes from the theme surface", calls(spinnerSource, "ringColorFor").some((args) =>
  args.replace(/\s/g, "") === "theme?.colors.surface0"));
assert("spinner passes that colour to the shared ring", shape.jsxElements(spinnerSource).some((element) =>
  element.tag === "StatusRingMark" && attr(element, "color").trim() === "color"));
assert("the shared ring passes the colour to its arc", shape.jsxElements(ringSource).some((element) =>
  element.tag === "RotatingArc" && attr(element, "color").trim() === "color"));

// The title must be able to be the model's own words instead of the command.
// A row that silently fell back to the command would look fine — it is what the
// pill did before — so the wiring is asserted rather than eyeballed: the title
// has to come from `description` (with the command as the fallback), and the
// command has to stay visible on the facts line when it is no longer the title.
// Read as source because `jobs-pill.tsx` imports the host runtime.
// 2026-11-11: the title rule moved to `jobRowTitle` because the stop button's
// accessibility name must say the same thing the row says — one rule, two readers.
assert("the row title comes from the shared rule", /const\s+title\s*=\s*jobRowTitle\(job\)/.test(pillSource));
assert("…and the stop button's name uses the same rule", /jobStopA11yLabel\(text, jobRowTitle\(job\)\)/.test(pillSource));
assert("a missing description keeps the command as the title", /const\s+titled\s*=\s*description\s*!==\s*undefined/.test(pillSource));
assert("the command stays visible when the description becomes the title", /titled\s*\?\s*job\.label\s*:\s*undefined/.test(pillSource));
const jobRowBody = shape.functionBody(pillSource, "JobRow") ?? "";
const jobRowTexts = shape.jsxElements(jobRowBody).filter((element) => element.tag === "Text");
const titleTextEl = jobRowTexts.find((element) => shape.mentions(attr(element, "style"), "TITLE_FONT_SIZE"));
const titleSpan = titleTextEl === undefined ? "" : jobRowBody.slice(titleTextEl.end, jobRowBody.indexOf("</Text>", titleTextEl.end));
assert("the title line renders the resolved title, not the raw label",
  titleTextEl !== undefined
    && attr(titleTextEl, "numberOfLines").trim() === "1"
    && /\{\s*title\s*\}/.test(titleSpan),
  JSON.stringify(titleSpan.slice(0, 80)));
// Layered JobRow facts: semantic status/elapsed run (tabular, live blue via
// ringColorFor, failed via statusDanger) + monospace command run on one row.
assert("live job status run uses ringColorFor(theme.colors.surface0) and failed uses statusDanger",
  /ringColorFor\(\s*theme\.colors\.surface0\s*\)/.test(jobRowBody)
    && /theme\.colors\.statusDanger/.test(jobRowBody));
assert("job status run uses tabular numerals",
  jobRowTexts.some((element) =>
    shape.mentions(attr(element, "style"), "tabular")
      && shape.mentions(attr(element, "style"), "statusColor")));
assert("job command run uses monospace with single-line truncation",
  jobRowTexts.some((element) =>
    shape.mentions(attr(element, "style"), "mono")
      && attr(element, "numberOfLines").trim() === "1"));
// Running section header: quiet PopoverSectionHeader gated by live.length > 0 above live rows.
const runningHeaders = shape.jsxElements(popoverBody).filter((element) => element.tag === "PopoverSectionHeader");
check("the popover renders one running section header", runningHeaders.length, 1);
const runningHeader = runningHeaders[0];
assert("the running section header labels running jobs with their live count",
  runningHeader !== undefined
    && attr(runningHeader, "label").replace(/\s/g, "") === "text.statuses.running"
    && attr(runningHeader, "count").replace(/\s/g, "") === "live.length",
  runningHeader === undefined ? "no PopoverSectionHeader" : JSON.stringify(runningHeader.attributes));
const runningGateBrace = runningHeader === undefined ? -1 : enclosingBrace(popoverBody, runningHeader.start);
const runningGateExpr = runningGateBrace < 0 ? "" : popoverBody.slice(runningGateBrace + 1, runningHeader.start).trim();
assert("the running section header is gated by live.length > 0",
  /^live\.length\s*>\s*0\s*[?&]/.test(runningGateExpr),
  JSON.stringify(runningGateExpr));
assert("the running section header sits above the live rows",
  runningHeader !== undefined && popoverBody.indexOf("{live.map(") > runningHeader.start);

// The rows must be drawn in `orderJobs`' order, not the registry's registration
// order: a settled row above a running one is exactly the bug. The pure rule is
// asserted in `jobs-poll-check.cjs`; this is the wiring that makes it reach the
// screen, read as source because the module imports the host runtime.
assert("the popover splits rows through splitJobs", /const\s+\{\s*live,\s*settled\s*\}\s*=\s*splitJobs\(/.test(pillSource));
assert("the raw jobs array is not mapped directly", !/\{entry\.jobs\.map\(/.test(pillSource));

// The finished section: while anything is live it folds to one header, and the
// header has to be the only pressable thing in a popover whose rows are read-only.
assert("the finished section starts folded while anything runs",
  /const\s+expanded\s*=\s*settledOpen\s*\?\?\s*live\.length\s*===\s*0/.test(pillSource));
assert("a tap toggles the section from the resolved state, not a stale value",
  /setSettledOpen\(!expanded\)/.test(pillSource));
assert("the header is only drawn when there are finished rows",
  /\{settled\.length > 0 \? \(/.test(pillSource));
assert("the finished rows are drawn only when expanded",
  /\{expanded\s*\n?\s*\? settled\.map\(/.test(pillSource) || /\{expanded\s*\?\s*settled\.map\(/.test(pillSource));
assert("the live rows are drawn outside the fold", /\{live\.map\(\(job\) =>/.test(pillSource));
// No fallback branch: `jobSchema` parses `status` as `z.enum(JOB_STATUSES)`, so a
// status outside the list fails the whole RPC answer instead of reaching here, and
// `splitJobs` partitions exactly the statuses `isLiveStatus` classifies. An
// unreachable "both groups empty" branch would be dead code dressed as safety.
assert("no dead fallback for an unreachable empty split",
  !/live\.length === 0 && settled\.length === 0/.test(pillSource));

// CJ-01 (route 2): the pill is a live indicator. Visibility, icon mark and label
// key come from the pure rule in `jobs-polling.ts`; this block pins the wiring
// that makes them reach the composer. The history-visible route — an idle total
// in `idleLabel`, a visible settled-only pill with a static mark — is asserted
// absent. `jobs-poll-check.cjs` asserts the rule's behaviour.
assert("the pill's presentation comes from the shared rule",
  /const\s+presentation\s*=\s*jobsPillPresentation\(next\)/.test(pillSource));
// 2026-11-08: the cross-pill deference gate was deleted once the host's composer
// track became a horizontal ScrollView (host v0.15.3); the pill's visibility is
// its own rule again, and its update still sends it unchanged.
assert("visibility is the presentation rule, with no cross-pill gate",
  /const\s+visible\s*=\s*presentation\.visible;/.test(pillSource));
assert("the pill has no deference wiring left", !/deference|pill-deference/.test(pillSource));
assert("the update sends the gated visibility", /registration\.update\(\{\s*visible,\s*label,\s*title:\s*text\.title,\s*\.\.\.iconPatch\s*\}\)/.test(pillSource));
// User decision 2026-11-05: the trigger's label is the bare noun in every
// state (`jobsPillCopy`, asserted in jobs-poll-check); no count reaches it.
assert("the pill's words come from jobsPillCopy",
  /const\s*\{\s*label\s*\}\s*=\s*jobsPillCopy\(presentation,\s*text\)/.test(pillSource));
assert("the pill never formats a live count into its label",
  !/liveLabel/.test(pillSource));
assert("the idle label is gone", !/idleLabel/.test(pillSource));
assert("the old idle-total branch is gone",
  !/presentation\.label\.kind\s*===\s*"idle"/.test(pillSource));
// The static mark exists only as the baseline branch for an unreadable registry:
// one occurrence in the source, selected by the explicit `presentation.icon`
// ternary. `jobs-poll-check.cjs` proves no readable answer selects it.
// The live mark is the terminal glyph with the ring on its corner
// (`JobsPillIcon`), never the bare ring; the static baseline is the same glyph.
// SquareTerminal, not ListChecks: ListChecks is the host's own task-list pill.
assert("the static mark is the explicit baseline branch",
  /presentation\.icon\s*===\s*"spinner"\s*\?\s*JobsPillIcon\s*:\s*"SquareTerminal"/.test(pillSource));
assert("the old ListChecks mark is gone from the pill",
  !/ListChecks/.test(pillSource));
assert("the pill registers with the corner-ringed glyph, not the bare spinner",
  /icon:\s*JobsPillIcon,/.test(pillSource) && !/icon:\s*JobsSpinner/.test(pillSource));
assert("JobsPillIcon is the terminal glyph with the ring on",
  /export function JobsPillIcon[\s\S]{0,300}<CornerRingIcon name="SquareTerminal"[^>]*running theme/.test(spinnerSource));
assert("the old live-only rule is not reimplemented in the JSX",
  !/next\.available\s*\?\s*count\s*>\s*0/.test(pillSource));
assert("the old live-only counter is gone", !/liveCount\(next\.jobs\)/.test(pillSource));
// The transport moved out of the JSX module twice over: the refresh policy is
// the server's (`server/pill-feed`, driven with a fake clock by
// `pill-feed-check.cjs`) and the per-agent lifecycle is the controller's
// (`client/agent-subscriptions`, driven by `jobs-poll-check.cjs`). The pill keeps
// only the registration, the store and the copy.
assert("the pill watches through the jobs subscription", /client\.subscribe\(jobsSnapshot, \{ agentId \}/.test(pillSource));
assert("…and drives the shared controller", /createAgentSubscriptions<readonly Job\[\], JobsAnswer>\(\{/.test(pillSource));
assert("the pill no longer creates its own intervals", !/setInterval\(/.test(pillSource));
// The stop button is the one legitimate timer (2026-11-11): a single one-shot per
// click that ends the "still running" wait. Data never schedules anything — the
// subscription pushes — so the count is pinned: one `setTimeout` call site, driven
// by `JOB_STOP_TIMEOUT_MS`, and every timer is cleared on answer/unmount.
check("the pill schedules exactly one timeout (the stop window)", (pillSource.match(/setTimeout\(/g) ?? []).length, 1);
assert("…and that timeout is the stop window", /setTimeout\([\s\S]{0,1000}JOB_STOP_TIMEOUT_MS/.test(pillSource));
assert("…whose timers are cleared on answer and on unmount",
  /clearStopTimer\(job\.id\)/.test(pillSource) && /for \(const timer of stopTimers\.current\.values\(\)\) clearTimeout\(timer\)/.test(pillSource));

console.log("\npermission refusal");

const refusal = Object.assign(new Error("Session is not authorized for plugin.rpc.invoke.request code=access_denied"), {
  code: "access_denied",
});
check("a coded refusal is recognised", layout.isPermissionDeniedError(refusal), true);
check(
  "the code alone is enough",
  layout.isPermissionDeniedError(Object.assign(new Error("whatever"), { code: "access_denied" })),
  true,
);
check(
  "the message alone is enough",
  layout.isPermissionDeniedError(new Error("Session is not authorized for plugin.rpc.invoke.request")),
  true,
);
for (const [what, error] of [
  ["a timeout", new Error("Request timed out")],
  ["a dead child", new Error("the dsh child exited")],
  ["an unreadable registry", new Error("the DSH runtime could not list this session's jobs")],
  ["the hosts-only permission_denied code", Object.assign(new Error("x"), { code: "permission_denied" })],
  ["a string rejection", "access_denied"],
  ["null", null],
  ["undefined", undefined],
  ["a plain object", {}],
]) {
  check(`${what} is not a refusal`, layout.isPermissionDeniedError(error), false);
}

const hostApp = process.env.HOST_APP;
const hostMissing = !hostApp;
/** Set when the host source tree cannot be loaded: INCOMPLETE (exit 2), never a crash. */
let hostUnreadable = false;
if (hostApp === undefined || hostApp === "") {
  console.log(
    "\nhost half SKIPPED (HOST_APP unset) — this is not a pass; the plugin's\n" +
      "constants were checked against literals, not against a Paseo checkout.",
  );
} else {
  console.log(`\nhost constants from ${hostApp}`);
  // A missing/moved host file, or a new host module dependency the stub below
  // does not cover, must read as INCOMPLETE (exit 2 — the same verdict as an
  // unset HOST_APP), not as an uncaught throw (exit 1) that looks like a crash of
  // the check itself. Only this error handling changed on 2026-11-08.
  try {
  const read = (relative) => shape.codeOnly(fs.readFileSync(path.join(hostApp, relative), "utf8"));

  const appSource = "packages/app/src/";
  const modules = new Map();
  function loadHostData(relative, touchPrimary = false) {
    const key = `${touchPrimary}:${relative}`;
    if (modules.has(key)) return modules.get(key);
    const result = {};
    const source = fs.readFileSync(path.join(hostApp, relative), "utf8");
    vm.runInNewContext(ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText, {
      exports: result,
      require(name) {
        if (name === "react-native") return { Platform: { OS: "web", select: (options) => options.web ?? options.default } };
        if (name === "@/constants/platform" || name === "./platform") return { isWeb: true };
        if (name === "@/hooks/pointer-capabilities") return { hasTouchPrimaryPointer: () => touchPrimary };
        if (name === "@/shell-layout/viewport-context") return {};
        if (name === "@getpaseo/highlight") return loadHostData("packages/highlight/src/colors.ts");
        const dependency = name.startsWith("@/") ? appSource + name.slice(2) :
          name.startsWith("./") ? path.posix.join(path.posix.dirname(relative), name) : "";
        if (dependency.startsWith(appSource) && !dependency.includes("..")) {
          return loadHostData(`${dependency}.ts`, touchPrimary);
        }
        throw new Error(`unhandled host dependency in ${relative}: ${name}`);
      },
    }, { filename: relative, timeout: 1000 });
    modules.set(key, result);
    return result;
  }
  const host = loadHostData("packages/app/src/styles/theme.ts");
  const { toPluginTheme } = loadHostData("packages/app/src/plugins/theme.ts");
  const pluginColors = toPluginTheme(host.lightTheme).colors;
  check("host SPACING[2]", host.SPACING?.[2], 8);
  check("host SPACING[1]", host.SPACING?.[1], 4);
  check("host SPACING[3]", host.SPACING?.[3], 12);
  check("host FONT_SIZE.base", host.FONT_SIZE?.base, 14);
  check("host FONT_SIZE.sm", host.FONT_SIZE?.sm, 12);
  check("host BORDER_RADIUS.md", host.BORDER_RADIUS?.md, 6);
  check("the mark slot matches host ICON_SIZE.sm", layout.MARK_BOX, host.ICON_SIZE?.sm);
  check("settled dot matches host status geometry", layout.MARK_DOT_SIZE,
    loadHostData("packages/app/src/utils/status-indicator-geometry.ts").STATUS_INDICATOR_FILLED_DOT_SIZE);

  const tracks = read("packages/app/src/composer/tracks.tsx");
  const trackFile = ts.createSourceFile("tracks.tsx", tracks, ts.ScriptTarget.Latest, true);
  const rows = [];
  function findTrackRow(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(trackFile) === "trackRow" && node.initializer) {
      rows.push(node.initializer.getText(trackFile));
    }
    ts.forEachChild(node, findTrackRow);
  }
  findTrackRow(trackFile);
  if (rows.length !== 1) throw new Error(`expected one composer trackRow, found ${rows.length}`);
  assert("composer rows use trackRow", /\brow:\s*trackRow\b/.test(tracks));
  const rowScript = ts.transpileModule(`exports.row = (${rows[0]});`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const touchPrimary of [false, true]) {
    const { bySizing, resolveLayoutValue } = loadHostData(`${appSource}components/ui/control-geometry.ts`, touchPrimary);
    const { MENU_ITEM_HEIGHT } = loadHostData(`${appSource}components/ui/menu/menu-geometry.ts`, touchPrimary);
    const result = {};
    vm.runInNewContext(rowScript, { exports: result, theme: host.lightTheme, bySizing, resolveLayoutValue, MENU_ITEM_HEIGHT },
      { filename: "tracks.tsx", timeout: 1000 });
    for (const compactLayout of [true, false]) {
      const mode = `${compactLayout ? "compact" : "wide"} ${touchPrimary ? "touch" : "pointer"}`;
      const actual = layout.rowBox({ compact: compactLayout, touchPrimary });
      for (const field of ["gap", "minHeight", "paddingVertical", "paddingHorizontal", "marginHorizontal", "borderRadius"]) {
        check(`${mode} row ${field} matches composer`, actual[field], resolveLayoutValue(result.row[field], { compactLayout }));
      }
    }
  }

  const menuItem = read("packages/app/src/components/ui/menu/menu-item.tsx");
  assert(
    "MenuPage still pads vertically by spacing[1]",
    /page: \{\s*\n\s*paddingVertical: theme\.spacing\[1\],/.test(menuItem),
  );
  assert("the menu's page gap is still 0", /const MENU_ROW_GAP = 0;/.test(menuItem));

  // The disclosure row's geometry, against the host component it was copied from.
  // Each of these is a number the plugin now carries as a constant, so a host that
  // moves it is a red check here rather than a row that silently drifts.
  const rowHeader = read("packages/app/src/components/settings/row-header.tsx");
  check("the chevron box matches host ICON_SIZE.sm", layout.CHEVRON_BOX, host.ICON_SIZE?.sm);
  assert(
    "the host's disclosure chevron rotates 90deg",
    new RegExp(`transform:\\s*\\[\\{\\s*rotate:\\s*"${layout.CHEVRON_ROTATION_EXPANDED}"\\s*\\}\\]`).test(rowHeader),
  );
  assert(
    "the host's disclosure row lifts its chevron to foreground while hovered",
    /hoveredIconColorMapping[\s\S]{0,120}color:\s*theme\.colors\.foreground/.test(rowHeader),
  );
  assert(
    "the host's disclosure row fills with surface2 on hover",
    /hovered:\s*\{\s*\n\s*backgroundColor:\s*theme\.colors\.surface2,/.test(rowHeader),
  );
  // The plugin's single fill for hover *and* press is the host's menu-surface rule,
  // and it is a *degradation* only because the plugin theme cannot carry `surface3`.
  // Both halves are asserted: the host has the token, the plugin's theme contract
  // does not expose it. Asserting only the first half would pass even if the plugin
  // theme later gained `surface3` (making the comment wrong), so the second half is
  // what makes the claim falsifiable.
  assert(
    "the host's menu rows use surface2 for both hover and press",
    ["itemHovered", "itemPressed"].every(name => new RegExp(`${name}:\\s*\\{[^}]*backgroundColor:\\s*theme\\.colors\\.surface2\\b`).test(menuItem)),
  );
  assert("the host theme carries a surface3 the settings page paints pressed rows with",
    typeof host.lightTheme?.colors.surface3 === "string" && /pressed:\s*\{[^}]*theme\.colors\.surface3\b/.test(rowHeader));
  const contracts = ts.createSourceFile("contracts.ts", read("packages/plugin/src/contracts.ts"), ts.ScriptTarget.Latest, true);
  const themeInterface = contracts.statements.find(node => ts.isInterfaceDeclaration(node) && node.name.text === "PluginTheme");
  const colorType = themeInterface?.members.find(member => member.name?.getText(contracts) === "colors")?.type;
  if (!colorType || !ts.isTypeLiteralNode(colorType)) throw new Error("cannot resolve PluginTheme.colors");
  const tokens = new Set(colorType.members.map(member => member.name.getText(contracts)));
  assert("the plugin theme contract exposes no surface3, which is why the pressed fill degrades",
    !tokens.has("surface3") && !("surface3" in pluginColors));

  // The rule between the groups: a `MenuSeparator` is a bare View with these numbers.
  assert(
    "the host's separator is 1px tall",
    new RegExp(`separator:\\s*\\{\\s*\\n\\s*height:\\s*${layout.SECTION_SEPARATOR_HEIGHT},`).test(menuItem),
  );
  assert(
    "the host's separator margins vertically by spacing[1]",
    /separator:\s*\{[\s\S]{0,200}?marginVertical:\s*theme\.spacing\[1\],/.test(menuItem),
  );
  check(
    "the plugin's separator margin is that spacing[1] value",
    layout.SECTION_SEPARATOR_MARGIN_VERTICAL,
    host.SPACING?.[1],
  );
  assert(
    "the host's separator sets no horizontal margin",
    !/separator:\s*\{[^}]*marginHorizontal/.test(menuItem),
  );
  assert(
    "the host's separator paints borderAccent",
    /separator:\s*\{[\s\S]{0,220}?backgroundColor:\s*theme\.colors\.borderAccent,/.test(menuItem),
  );
  // The other half of the same degradation claim: the plugin theme has `border` and
  // not `borderAccent`, which is what makes `border` the nearest key rather than a
  // substitution nobody verified. Both halves asserted for the same reason as above.
  assert(
    "the plugin theme contract exposes no borderAccent, which is why the rule uses border",
    !tokens.has("borderAccent") && !("borderAccent" in pluginColors),
  );
  assert(
    "the plugin's separator token is a key the theme actually carries",
    layout.SECTION_SEPARATOR_COLOR === "border" && tokens.has("border") && typeof pluginColors.border === "string",
  );

  // The label/count split is the host's `rowTrailing` / `summary` shape.
  const subagentsTrack = read("packages/app/src/subagents/track.tsx");
  assert(
    "the host's trailing slot shrinks before the label and is muted",
    /rowTrailing:\s*\{[\s\S]{0,200}?flexShrink:\s*2,[\s\S]{0,120}?fontSize:\s*theme\.fontSize\.sm,[\s\S]{0,80}?color:\s*theme\.colors\.foregroundMuted,/.test(subagentsTrack),
  );
  assert(
    "the host's row label is the title type in foreground",
    /rowLabel:\s*\{[\s\S]{0,200}?fontSize:\s*theme\.fontSize\.base,[\s\S]{0,80}?color:\s*theme\.colors\.foreground,/.test(subagentsTrack),
  );
  check("the plugin's trailing count uses host FONT_SIZE.sm", layout.FACTS_FONT_SIZE, host.FONT_SIZE?.sm);
  check("the plugin's label uses host FONT_SIZE.base", layout.TITLE_FONT_SIZE, host.FONT_SIZE?.base);
  assert(
    "the host's settings row names itself `label, summary`",
    /accessibilityLabel=\{[^}]*summary\s*\?\s*`\$\{label\},\s*\$\{summary\}`/.test(rowHeader),
  );
  assert(
    "the host sets aria-expanded by hand on web, because RN Web ignores accessibilityState",
    /aria-expanded[\s\S]{0,80}:[\s\S]{0,40}null/.test(read("packages/app/src/composer/tracks.tsx")),
  );

  const popover = read("packages/app/src/plugins/popover.tsx");
  assert(
    "PluginPopoverContent is a raw PluginSurfaceScope without extra padding (Paseo 0.20+)",
    !/padding:\s*theme\.spacing\[3\]/.test(popover) && /PluginSurfaceScope/.test(popover),
  );
  assert(
    "the plugin popover surface bounds height at 440 and passes scrollable",
    shape.jsxElements(popover).some((element) => element.tag === "MenuSurface" &&
      attr(element, "maxHeight").trim() === "440" && shape.hasAttribute(element, "scrollable")),
  );
  assert(
    "MenuSurface renders MenuPage at depth 0",
    /MenuPage\s+depth=\{0\}/.test(read("packages/app/src/components/ui/menu/menu-surface.tsx")),
  );
  const buttonsView = read("packages/app/src/plugins/buttons/view.tsx");
  assert(
    "the popover branch still wraps Content in PluginPopoverContent",
    /<PluginPopoverContent>[\s\S]{0,200}<Content \{\.\.\.view\.props\} close=\{close\} \/>/.test(buttonsView),
  );
  assert("the compact sheet's header still reads the button's title", /sheetTitle=\{button\.title\}/.test(buttonsView));

  const hostLightBlue = host.lightTheme?.colors.statusDotRunning;
  const hostDarkBlue = host.darkTheme?.colors.statusDotRunning;
  check("the plugin's light ring is the host's light running blue", layout.RING_COLOR_LIGHT.toLowerCase(), hostLightBlue);
  check("the plugin's dark ring is the host's dark running blue", layout.RING_COLOR_DARK.toLowerCase(), hostDarkBlue);
  assert(
    "the host's two running blues differ",
    hostLightBlue !== hostDarkBlue,
    `both are ${String(hostLightBlue)}`,
  );

  const palettes = (host.THEME_OPTIONS ?? []).filter((option) => option.name !== "auto");
  assert("the host exposes concrete palettes", palettes.length >= 2);
  for (const { name, theme } of palettes) {
    const projected = toPluginTheme(theme).colors;
    assert(`${name}: host surface and running colour are present`,
      typeof theme?.colors.surface0 === "string" && typeof theme?.colors.statusDotRunning === "string");
    check(
      `${name}: surface picks that host palette's running ring`,
      layout.ringColorFor(projected.surface0),
      theme?.colors.statusDotRunning,
    );
    assert(`${name}: settled mark colours exist in the host theme`, Object.values(marks).every((mark) =>
      mark !== undefined && (mark.kind === "ring" || (typeof projected[mark.color] === "string" && projected[mark.color] === theme.colors[mark.color]))));
  }
  check("a missing theme falls back to the host's light ring", layout.ringColorFor(undefined), hostLightBlue);
  check("an unparseable surface falls back to the host's light ring", layout.ringColorFor("nope"), hostLightBlue);

  const { requiredPermissionForInbound } = loadHostData("packages/server/src/server/authorization/operation-permissions.ts");
  for (const operation of ["plugin.rpc.invoke.request", "plugin.rpc.subscribe.request"]) {
    check(`${operation} is a daemon.manage operation`, requiredPermissionForInbound(operation), "daemon.manage");
  }
  const serverSession = read("packages/server/src/server/session.ts");
  assert(
    "a refused request still answers access_denied (permission_denied only for hosts.*)",
    /code:\s*msg\.type\.startsWith\("hosts\."\)\s*\?\s*"permission_denied"\s*:\s*"access_denied"/.test(serverSession),
  );
  assert(
    "the refusal message still reads `Session is not authorized for <type>`",
    /error:\s*`Session is not authorized for \$\{msg\.type\}`/.test(serverSession),
  );
  } catch (error) {
    console.log(
      `\nhost half INCOMPLETE — could not load the host source tree: ${error instanceof Error ? error.message : String(error)}`,
    );
    hostUnreadable = true;
  }
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`${failures} FAILED`);
  process.exit(1);
}
if (hostUnreadable) {
  console.error("INCOMPLETE: the host source tree could not be loaded; host parity is unverified");
  process.exit(2);
}
if (hostMissing) {
  console.error("INCOMPLETE: set HOST_APP to verify host parity");
  process.exit(2);
}
console.log("OK");
