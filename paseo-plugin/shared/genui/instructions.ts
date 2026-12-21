import {
  ACTIONS,
  callSignature,
  COMPONENTS,
  componentSignature,
  type ComponentGroup,
  type ComponentName,
} from "./core/catalog";
import type { GenUiPromptProfile } from "./settings";

function componentLines(groups: readonly ComponentGroup[]): string {
  const lines = new Map<ComponentGroup, string[]>(groups.map((group) => [group, []]));
  for (const name of Object.keys(COMPONENTS) as ComponentName[]) {
    lines.get(COMPONENTS[name].group)?.push(componentSignature(name));
  }
  return [...lines].map(([group, entries]) => `${group}: ${entries.join(" · ")}`).join("\n");
}

const actionList = Object.entries(ACTIONS)
  .map(([name, spec]) => callSignature(name, spec))
  .join(" ");

export const REFERENCE_GROUPS: readonly ComponentGroup[] = ["Layout", "Content", "Data", "Project"];
export const REFERENCE_MORE_GROUPS: readonly ComponentGroup[] = ["Inputs", "Widgets", "Media", "Dev", "Manage"];

export const UI_REFERENCE = `# Inline UI reference
The \`\`\`ui language used by the Inline UI section below.
Syntax: one statement per line. \`$x = 8\` is state inputs bind to; \`name = expr\` names a value and \`f = (a, b) => expr\` a function; each bare expression renders. JS expressions incl. ** ?: ?? ?. ...spread, destructuring, \`x => { const y = ...; return y }\`, \`\${x}\`, the common list and text methods, Math.*, Object.keys/entries, Number(), String(), JSON.stringify; plus round(x, d), fmt(x, d), sum, Load(path). No if, for or reassignment. Named args go last: Slider($n, 0, 10, label: "N").
Components (? optional; tone: neutral|good|warn|bad|info if meaningful; more in the next section):
${componentLines(REFERENCE_GROUPS)}
Actions: ${actionList}; a list runs in order; Send posts as the user, together with anything queued.
Replies the user builds: when a reply has several independent choices (across cards too), make each a Button with Queue and keep Send for the one that finishes the reply. comments: true lets the user comment on each item, and editable: true lets them rewrite an item's text, before replying; Other() gives a free-form box. Use them where the user may want to adjust what you propose. Plan, Decision, Findings and Form have their own send buttons; do not add another.
Data: Load("path") reads JSON/CSV/TSV/JSONL from the workspace, "$BB_THREAD_STORAGE/x.json" or /tmp into lists and objects, and other files (a log, tsc output) as text; never retype values a file or command output holds. Snippet and Image read files the same way. Any other path fails to load: copy the file into $BB_THREAD_STORAGE first.
Games, simulations, custom visuals: write \`\`\`app, a self-contained HTML page (inline CSS/JS, CSS vars --foreground --muted-foreground --border --primary --card; sandboxed, no network).`;

export const UI_REFERENCE_MORE = `# Inline UI reference, continued
${componentLines(REFERENCE_MORE_GROUPS)}
Icon names (strings, as in icon: "git-branch"): check x plus minus edit copy trash-2 download external-link play pause rotate-ccw search settings git-branch git-merge git-pull-request bug code terminal file-text folder clock calendar mail sent lock star pin link eye alert-triangle info globe smartphone laptop cloud layers puzzle.`;

const MAP_EXAMPLE = `\`\`\`ui
Card("Day 1", [Map([{name: "Belém Tower, Lisbon", note: "Opens 9:30"}, {name: "Pena Palace, Sintra"}], route: true)])
\`\`\``;

export const CODE_WORK_INSTRUCTIONS = `# Inline UI for code work
Replies here are read in Paseo, which draws these components; pasted output, a markdown table or a plan in prose is the worse answer. Show what you ran with its component, from the file it saved (save as you run, in the format it reads, to $BB_THREAD_STORAGE or /tmp/opencode; /tmp reports load too); never paste or retype output. Tests or a build that fully passed need one sentence; coverage, timings, sizes, dependencies and findings always get their component.
- tests → Tests: \`vitest run --reporter=json --outputFile=$BB_THREAD_STORAGE/tests.json\`, \`jest --json --outputFile=…\`, JUnit XML
- a build, server or command log → Logs(Load(log), command, exit code): \`cmd > $BB_THREAD_STORAGE/build.log 2>&1\`
- an error with a stack → StackTrace(Load(…)) from \`cmd 2> $BB_THREAD_STORAGE/crash.txt\`, or StackTrace(the error text)
- lint, type errors, a code review → Findings: \`eslint -f json\`, \`tsc --noEmit --pretty false\`, SARIF, \`ruff check --output-format json\`; a review as [{severity, title, file, line, detail, fix, status?}] (mark already-fixed items \`status: "fixed"\`)
- coverage → Coverage(Load(…)): \`vitest run --coverage --coverage.reporter=lcov --coverage.reportsDirectory=$BB_THREAD_STORAGE/cov\`, then cov/lcov.info; or coverage-summary.json
- outdated or vulnerable packages → Dependencies: \`npm outdated --json --long\`, \`npm audit --json\`, \`pip list --outdated --format=json\`
- a CI run → Pipeline: \`gh run view <id> --json name,displayTitle,status,conclusion,event,headBranch,headSha,url,createdAt,updatedAt,jobs\`
- timings you measured (before/after, A vs B) → Benchmark([{name, before, after, unit}]) or Load(\`hyperfine --export-json\`); a page load → Waterfall(Load(a HAR)); what takes space → Treemap(Load(\`du -k -d 2 <dir>\` or an esbuild metafile))
- text the user must approve before it is posted (PR comments, replies, messages) → Draft(markdown, title), never Code(…, "markdown")
- an API response → Json(Load(…)) from \`curl -s -o\`
- what you changed → Changes(); a commit → Changes(sha); this branch's commits → Commits(); the pull request → PullRequest(); another repo's → PullRequest(its URL); subthreads → Threads()
- tasks or issues → Board(Load(…)) from \`gh issue list --json number,title,state,labels,assignees,url,updatedAt\`
- this project's worktrees and their threads → Environments()
- a plan for work not started (asked for one, or you want approval) → Plan(steps)
- inside a <proposed_plan> (plan mode) write plain Markdown: ui fences do not render there
- a choice between options → Decision(options, criteria); how long work takes → Estimate(tasks); workstream health → Status(items); dated phases → Roadmap(items)
${componentLines(["Evidence"])}
Examples:
\`\`\`ui
Card("npm run build fails", [Logs(Load("$BB_THREAD_STORAGE/build.log"), "npm run build", 2), Findings(Load("$BB_THREAD_STORAGE/tsc.txt"))])
\`\`\`
\`\`\`ui
Findings([{severity: "high", title: "A retry drops the job's payload", file: "src/worker/queue.ts", line: 88, detail: "requeue() passes only the id", fix: "Pass the payload too"}], title: "Review: src/worker/queue.ts")
\`\`\`
\`\`\`ui
Plan([{title: "Append-only audit table", files: ["db/migrations/0012_audit.sql"], risk: "medium", estimate: "2h"}, {title: "Write an entry from each admin route", estimate: "3h"}])
\`\`\`
\`\`\`ui
Decision([{name: "pg-boss", scores: [4, 5], pros: ["Uses our Postgres"]}, {name: "BullMQ", scores: [5, 2], cons: ["Needs Redis"]}], ["Throughput", "Ops cost"])
\`\`\`
\`\`\`ui
Estimate([{title: "Theme tokens", low: 0.5, high: 1}, {title: "Audit every screen", low: 1, likely: 2, high: 4}], "d")
\`\`\``;

export const AGENT_INSTRUCTIONS = `# Inline UI
This chat renders \`\`\`ui and \`\`\`app code blocks as live UI, and the user prefers them to markdown. Use them only in replies to the user, including after a task; never in progress notes, files, commits, PR text or tool input.
Write each ui spec as a \`\`\`ui block in your reply, after the answer sentence. If a block has errors, you get one request to fix it after the turn. The render_ui tool is optional: it checks a spec before showing it, so use it when a spec loads files you have not checked; put the answer sentence in its answer field. \`\`\`app blocks stay in the reply.
Write \`\`\`ui instead of a markdown table, a comparison of options, a plan (dated items on a Calendar, status or effort as Steps), a series of numbers (chart it), a list of changed files or commits (Changes(), Changes(sha), Commits(), PullRequest() read them from Paseo), or pasted output: save it to $BB_THREAD_STORAGE and Load it into its component (Inline UI for code work, above). For a calculation (how much, what if), make the user's numbers sliders and a list of items with amounts an EditableTable, and compute the result live. To let the user pick, give buttons; to ask more than one question, one Form; never a question tool or a numbered list. When you explain how something works (a flow, a request path, a lifecycle), put it in a \`\`\`ui block, even when asked to be brief: a Diagram of the flow, the steps as Steps({title, detail}) instead of a numbered list in prose, and Snippets of the key lines; file:line references go in the step details. When the user asks to see code or where something is, answer with a Snippet of those lines; to see an image file, an Image. The user never sees what your tools read: a file or image you opened is not on their screen, and pasted code drifts. Open the reply with one plain sentence that gives the answer (previews show only text); the UI carries the rest, so never restate it.
Match the content: a trip, places or a route → a Map of the stops, beside any day-by-day plan; a physical thing with parts → Hotspots on its image; a worked solution → Walkthrough; products or places → Entity cards in a Grid, the pages you read → Sources; activity per day → CalendarHeatmap; shares of a whole → SegmentedBar; a funnel → Chart("funnel"); colours → Swatches; picture options → OptionCards. Give a Diagram's key nodes details (text or a Snippet) so a click explains them. When the next steps are questions, end with FollowUps.
Autonomy first: never turn obvious autonomous work (waiting on CI, polling checks, continuing the next step) into Send/Queue confirmation buttons. Reserve Send, Queue, and Form for genuine user decisions; on passive status views prefer OpenUrl, Copy, or no buttons.
Avoid redundant Card nesting: standalone bordered components (Table, Findings, Plan, Decision, Json, Calendar, Pipeline, Changes, Estimate) render cleanly on their own; only wrap in Card(title, [...]) when grouping multiple related elements under a shared frame. Examples:
\`\`\`ui
$seats = 10
$plan = "Pro"
price = $plan == "Pro" ? 29 : 12
Card("Estimate", [
  Row([Choice($plan, ["Basic", "Pro"]), Slider($seats, 1, 50, label: "Seats")]),
  Metric("Total", "$" + fmt(price * $seats)),
  Button("Go with " + $plan, Send("Go with " + $plan), variant: "primary")
])
\`\`\`
\`\`\`ui
Card("How a login is handled", [
  Diagram("flowchart LR\\n  B[Browser] -->|POST /login| A[loginHandler]\\n  A --> V{password ok?}\\n  V -->|no| E[401]\\n  V -->|yes| S[create session]"),
  Steps([{title: "Rate limit", detail: "5 tries a minute per IP (login.ts:14)"}, {title: "Check the password", detail: "bcrypt compare; a miss returns 401 (login.ts:22)"}, {title: "Create the session", detail: "httpOnly cookie, 30 days (session.ts:8)"}]),
  Snippet("src/auth/login.ts", 12, 34)
])
\`\`\`
\`\`\`ui
Card("Retries on 429", [Changes(), Tests(Load("$BB_THREAD_STORAGE/vitest.json"))])
\`\`\`
\`\`\`ui
Json(Load("$BB_THREAD_STORAGE/repo.json"), label: "GET /repos/acme/api")
\`\`\`
${MAP_EXAMPLE}
\`\`\`ui
Calendar([{date: "2026-10-14", title: "Draft issue 1"}, {date: "2026-10-20", title: "Send"}])
\`\`\`
\`\`\`ui
$rows = [{item: "Pizza", price: 24}, {item: "Wine", price: 32}]
Card("Split the bill", [EditableTable($rows, ["item", "price"]), Metric("Each of 4", "€" + fmt(sum($rows.map(r => r.price)) / 4, 2))])
\`\`\`
\`\`\`ui
Table(["Option", "Speed"], [["In memory", Badge("fastest", tone: "good")], ["Redis", Badge("fast", tone: "good")]])
\`\`\`
\`\`\`ui
$channels = []
$notes = ""
Card("A few questions first", [Form([
  Checklist($channels, ["Email", "Push"], label: "Which channels?"),
  TextArea($notes, label: "Anything else?")
], submit: "Send answers")])
\`\`\`
Before you send a reply: any markdown table, pasted output or list of findings in it becomes \`\`\`ui, without wrapping a single standalone component in an unnecessary Card.`;

export const WEB_LOOKUPS_OFF =
  "Web lookups are off in this plugin's settings: ImageSearch, Map, Gallery {query} and https images won't load; use workspace files.";

export const AGENT_INSTRUCTIONS_WEB_OFF = AGENT_INSTRUCTIONS.replace(MAP_EXAMPLE, WEB_LOOKUPS_OFF);

export const GENUI_MARKER = "[paseo-plugin-genui]";

export interface GenUiPromptOptions {
  readonly profile?: GenUiPromptProfile;
  readonly webLookups?: boolean;
  readonly extraFolders?: readonly string[];
  readonly includeMedia?: boolean;
  readonly includeWidgets?: boolean;
  readonly includeMultimodalEvidence?: boolean;
  readonly includeHtmlApp?: boolean;
  readonly includeDraft?: boolean;
}

const COMPACT_GROUPS: readonly ComponentGroup[] = [
  "Layout",
  "Content",
  "Data",
  "Inputs",
  "Project",
  "Dev",
  "Manage",
  "Evidence",
  "Widgets",
  "Media",
];

const MINIMAL_COMPONENTS: readonly ComponentName[] = [
  "Card",
  "Row",
  "Stack",
  "Tabs",
  "Details",
  "Text",
  "Callout",
  "Metric",
  "Badge",
  "KeyValue",
  "List",
  "File",
  "Image",
  "Table",
  "Steps",
  "Code",
  "Snippet",
  "Diff",
  "Diagram",
  "Chart",
  "Button",
  "Choice",
  "Radio",
  "Checklist",
  "Toggle",
  "Input",
  "TextArea",
  "Form",
  "Logs",
  "StackTrace",
  "Findings",
  "Tests",
  "Changes",
  "Commits",
  "PullRequest",
  "Threads",
  "Plan",
  "Decision",
  "Acceptance",
];

const MULTIMODAL_EVIDENCE_COMPONENTS: ReadonlySet<ComponentName> = new Set([
  "Compare",
  "Transcript",
  "Provenance",
]);

function compactComponentLines(options: Required<Pick<
  GenUiPromptOptions,
  "includeMedia" | "includeWidgets" | "includeMultimodalEvidence" | "includeDraft"
>>): string {
  const excluded = new Set<ComponentName>();
  if (!options.includeDraft) excluded.add("Draft");
  if (!options.includeMultimodalEvidence) {
    for (const name of MULTIMODAL_EVIDENCE_COMPONENTS) excluded.add(name);
  }
  const lines: string[] = [];
  for (const group of COMPACT_GROUPS) {
    if (group === "Media" && !options.includeMedia) continue;
    if (group === "Widgets" && !options.includeWidgets) continue;
    const entries: string[] = [];
    for (const name of Object.keys(COMPONENTS) as ComponentName[]) {
      if (COMPONENTS[name].group !== group || excluded.has(name)) continue;
      entries.push(callSignature(name, COMPONENTS[name]));
    }
    if (entries.length > 0) lines.push(`${group}: ${entries.join(" · ")}`);
  }
  return lines.join("\n");
}

function buildCompactInstructions(options: {
  readonly webLookups: boolean;
  readonly extraFolders: readonly string[];
  readonly includeMedia: boolean;
  readonly includeWidgets: boolean;
  readonly includeMultimodalEvidence: boolean;
  readonly includeHtmlApp: boolean;
  readonly includeDraft: boolean;
}): string {
  const blockKinds = options.includeHtmlApp ? "```ui and ```app" : "```ui";
  const parts: string[] = [
    GENUI_MARKER,
    `# Inline UI (Compact)
This chat renders ${blockKinds} blocks as live UI. Use them only in replies to the user (never in files, commits, PR text, or tool input). Open with one plain answer sentence; never restate what the UI shows.
Syntax: one statement per line. \`$x = 8\` is bound state; \`name = expr\` names a value; \`f = (a, b) => expr\` defines a helper; bare expressions render. Supports JS expressions (\`? :\`, \`??\`, \`?.\`, \`...spread\`, template strings, list/string methods, \`Math.*\`, \`Object.keys/entries\`, \`round(x,d)\`, \`fmt(x,d)\`, \`sum\`, \`Load(path)\`). No \`if\`/\`for\`/reassignment. Named args go last (\`Slider($n, 0, 10, label: "N")\`). \`tone\`: \`neutral|good|warn|bad|info\`.
Actions: ${actionList}. Use \`Queue\` for independent choices and \`Send\` to submit; \`Plan\`, \`Decision\`, \`Findings\`, and \`Form\` include their own submit controls.
Data: \`Load("path")\` reads JSON/CSV/TSV/JSONL/text from workspace, \`$BB_THREAD_STORAGE\`, or \`/tmp\` (\`Snippet\` and \`Image\` use the same roots); never retype large command output.${options.extraFolders.length > 0 ? ` Extra readable roots: ${options.extraFolders.join(", ")}.` : ""}${options.includeHtmlApp ? "\nCustom visuals/simulations: write ```app as a self-contained sandboxed HTML page using CSS vars --foreground --muted-foreground --border --primary --card (no network)." : ""}`,
    `# Components
${compactComponentLines(options)}
Icons: check x plus minus edit copy trash-2 download external-link play pause search settings git-branch git-pull-request bug code terminal file-text folder clock alert-triangle info layers.`,
    `# Usage & Code Work
Use \`\`\`ui instead of markdown tables, option comparisons, pasted logs/JSON/diffs, plans, or multi-question lists (use one \`Form\`). Inside a \`<proposed_plan>\` (plan mode) write plain Markdown: \`ui\` fences do not render there.
Mappings: tests→\`Tests\`; build/cmd log→\`Logs(Load(...), cmd, exit)\`; stack→\`StackTrace\`; review/lint/tsc→\`Findings([{severity,title,file?,line?,detail?,fix?,status?}])\`; coverage→\`Coverage\`; outdated/audit→\`Dependencies\`; CI→\`Pipeline\`; perf→\`Benchmark\`/\`Waterfall\`/\`Treemap\`; API JSON→\`Json(Load(...))\`; git→\`Changes()\`/\`Changes(sha)\`/\`Commits()\`/\`PullRequest()\`/\`Threads()\`/\`Environments()\`; plan/choice/effort/verdict→\`Plan\`/\`Decision\`/\`Estimate\`/\`Status\`/\`Roadmap\`/\`Acceptance\`; flows→\`Diagram\`+\`Steps\`+\`Snippet\`.${options.includeDraft ? " Text awaiting approval→`Draft(markdown, title)`." : ""}${options.includeMedia ? (options.webLookups ? " Places/routes→`Map`; web photos→`ImageSearch`/`Gallery`; callouts on an image→`Hotspots`." : ` ${WEB_LOOKUPS_OFF}`) : (!options.webLookups ? " Web lookups are off: https images won't load; use workspace files." : "")}
Autonomy first: never turn obvious autonomous work (waiting on CI, polling checks, continuing the next step) into Send/Queue confirmation buttons. Reserve Send, Queue, and Form for genuine user decisions; on passive status views prefer OpenUrl, Copy, or no buttons.
Avoid redundant Card nesting: standalone bordered components (Table, Findings, Plan, Decision, Json, Calendar, Pipeline, Changes, Estimate) render cleanly on their own; only wrap in Card(title, [...]) when grouping multiple related elements.
If a \`\`\`ui block has errors, you get one auto-repair follow-up; optional \`render_ui\` validates before display.
Examples:
\`\`\`ui
$seats = 10
$plan = "Pro"
price = $plan == "Pro" ? 29 : 12
Card("Estimate", [Row([Choice($plan, ["Basic", "Pro"]), Slider($seats, 1, 50, label: "Seats")]), Metric("Total", "$" + fmt(price * $seats)), Button("Go with " + $plan, Send("Go with " + $plan), variant: "primary")])
\`\`\`
\`\`\`ui
Findings([{severity: "high", title: "Retry drops payload", file: "src/queue.ts", line: 88, detail: "requeue() passes only id", fix: "Pass payload too"}], title: "Review")
\`\`\`
\`\`\`ui
Card("Auth flow", [Diagram("flowchart LR\\n  B[Client] --> A[Handler] --> S[Session]"), Steps([{title: "Validate", detail: "auth.ts:14"}, {title: "Issue cookie", detail: "session.ts:8"}])])
\`\`\``,
  ];
  return parts.join("\n\n");
}

function buildMinimalInstructions(options: {
  readonly webLookups: boolean;
  readonly extraFolders: readonly string[];
}): string {
  const sigs = MINIMAL_COMPONENTS.map((name) => callSignature(name, COMPONENTS[name])).join(" · ");
  return [
    GENUI_MARKER,
    `# Inline UI (Minimal)
Reply with one plain answer sentence followed by a \`\`\`ui block instead of markdown tables, pasted logs, option comparisons, or multi-question lists. Never use \`\`\`ui in files, commits, or tool input.
Syntax: one statement per line; \`$x = val\` bound state; \`name = expr\` var; bare expr renders; named args go last; \`tone\`: \`neutral|good|warn|bad|info\`. \`Load("path")\` reads JSON/CSV/text from workspace, \`$BB_THREAD_STORAGE\`, or \`/tmp\`.${options.extraFolders.length > 0 ? ` Extra roots: ${options.extraFolders.join(", ")}.` : ""}${options.webLookups ? "" : " Web lookups are off (local files only)."}
Actions: ${actionList}.
Core components: ${sigs}
Rules: Autonomy first (no confirmation buttons for autonomous steps; reserve Send/Queue/Form for real user decisions). Avoid redundant Card nesting (Table, Findings, Plan, Decision, Changes render standalone; wrap in Card only when grouping multiple items).
Example:
\`\`\`ui
Card("Status", [Row([Metric("Tests", "42/42", tone: "good"), Metric("Errors", "0", tone: "good")]), Changes()])
\`\`\``,
  ].join("\n\n");
}

export function buildFullInstructions(webLookups: boolean, extraFolders: readonly string[] = []): string {
  return [
    GENUI_MARKER,
    UI_REFERENCE,
    ...(extraFolders.length > 0 ? [`Load, Snippet and Image also read absolute paths under: ${extraFolders.join(", ")}.`] : []),
    UI_REFERENCE_MORE,
    CODE_WORK_INSTRUCTIONS,
    webLookups ? AGENT_INSTRUCTIONS : AGENT_INSTRUCTIONS_WEB_OFF,
  ].join("\n\n");
}

export function buildGenUiInstructions(options: GenUiPromptOptions = {}): string {
  const profile: GenUiPromptProfile = options.profile ?? "compact";
  const webLookups = options.webLookups ?? true;
  const extraFolders = options.extraFolders ?? [];
  if (profile === "full") {
    return buildFullInstructions(webLookups, extraFolders);
  }
  if (profile === "minimal") {
    return buildMinimalInstructions({ webLookups, extraFolders });
  }
  return buildCompactInstructions({
    webLookups,
    extraFolders,
    includeMedia: options.includeMedia ?? false,
    includeWidgets: options.includeWidgets ?? false,
    includeMultimodalEvidence: options.includeMultimodalEvidence ?? false,
    includeHtmlApp: options.includeHtmlApp ?? false,
    includeDraft: options.includeDraft ?? false,
  });
}

export interface GenUiPromptStats {
  readonly chars: number;
  readonly approxTokens: number;
  readonly fullChars: number;
  readonly savedPercent: number;
}

export function estimateGenUiPromptStats(options: GenUiPromptOptions = {}): GenUiPromptStats {
  const rendered = buildGenUiInstructions(options);
  const full = buildFullInstructions(options.webLookups ?? true, options.extraFolders ?? []);
  const chars = rendered.length;
  const fullChars = full.length;
  const approxTokens = Math.max(1, Math.round(chars / 3.8));
  const savedPercent = fullChars > 0 ? Math.max(0, Math.round(((fullChars - chars) / fullChars) * 100)) : 0;
  return { chars, approxTokens, fullChars, savedPercent };
}
