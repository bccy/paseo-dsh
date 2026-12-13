# DeepSeek Harness × Paseo (native)

English · [中文](README.md)

> **Provenance and what you actually install**: this branch is inherited from [liuxing7954/paseo-dsh](https://github.com/liuxing7954/paseo-dsh) (MIT, original author jixy) and is maintained by **bccy**; the `paseo-dsh` on npm is the **upstream stable line** — installing it gives you upstream code, not this branch's features.
> **To install this branch**: `paseo plugin add github:bccy/paseo-dsh:paseo-plugin` — only the GitHub source installs this branch's code.

Bring [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh) into Paseo as a
**first-class provider**. No Paseo fork, no DSH fork: everything goes through
public extension points — a direct-provider plugin on the Paseo side and a
profile bundle on the DSH side.

> This is not an ACP integration. ACP cannot carry three of the things below;
> Paseo's native provider protocol carries all of them.

**One-line install (this branch):** `paseo plugin add github:bccy/paseo-dsh:paseo-plugin` ·
repository [bccy/paseo-dsh](https://github.com/bccy/paseo-dsh) · after install the only
step left is [your model route](#install-one-line), described below.

| Capability | Over ACP | This project |
| --- | --- | --- |
| `ask_user_question` cards | ❌ the model never sees the tool and nothing can answer it | ✅ native Paseo card, step through every question, one submission |
| Plan mode | ❌ ACP carries no modes/plans | ✅ Build / Plan switch in the composer; the plan is shown before approval |
| Thinking effort | ⚠️ depends on the model | ✅ rendered from each model's **declared** levels |
| Steering | — | ✅ injected into the current turn instead of queued for the next |
| Images (multimodal) | ⚠️ usually not carried | ✅ attachments are admitted and delivered by route modality (the profile must declare image input) |
| Slash commands / skills | ⚠️ often a command subset | ✅ the `/` menu lists DSH commands and user-invocable skills; commands run in the runtime, skills are injected by `/name` |
| Permission modes (sandbox) | ❌ no shared switch | ✅ **Permissions** dropdown in the composer switches DSH's sandbox and approval presets |
| Agent presets | ❌ | ✅ when the profile mounts the agent-preset registry, a **Preset** dropdown appears (chosen at session creation, locked after the first turn) |
| DSH Plugins page | — | ✅ a sidebar page lists the profile's bundles; enable/disable, install registry packages that declare `dsh.bundle`, remove, check for updates and update them — package changes go through `dsh plugin` and apply to new sessions |
| Session resume / import | ❌ no history, no import | ✅ reopening replays history through Paseo's `history: replay`; **import** native DSH sessions (`session.list`, read from `~/.dsh/sessions`) |
| Background jobs | — | ✅ a composer pill shows DSH background jobs (a terminal icon with a running ring on its corner) only while some are running/stopping: it is labelled just "Background" (the count is in the panel) and hides once every job has finished; multiple pills on one row can be scrolled horizontally (the host's pill track scrolls from 0.15.3 on), and the goal, team and jobs pills each show on their own rule; expandable to each job, where a running job that can be stopped carries a stop button (no confirmation, a spinner while stopping, the push decides, and a failure reason is shown under the row) |
| Goal pill | — | ✅ a composer pill shows the DSH goal; its label and the phone sheet title are always "Goal" — the icon carries the state (a running ring on its corner while it runs, a green check once it is complete) and the panel's first row speaks it in full; the popover has the objective (with the DeepSeek mark; tap the text to edit it in a small composer-style field), "Round N · budget M", "Now: <current task>" and the blocked reason, with pause / resume / clear (clear asks for confirmation); a completed goal is shown once more (read-only, clear only, hidden only after you open and close its panel; sending a new message without opening it does not hide it); auto-continue stops after a reopen and the pill offers the resume entry point |
| Team (Agent Team) pill | — | ✅ sessions with shared team tasks get a "Team" composer pill (a people icon with a running ring on its corner while a teammate runs, red on a team record failure); an all-done board is shown once more and hidden only after you open and close its panel (sending a new message without opening it does not hide it); it opens a read-only panel: the members (lead, running / idle / starting / failed to start) and the shared tasks grouped by state (in progress / ready / waiting, done folded), tap a task for its full text; `team_task_*` results render as field cards, and refusals are translated in Chinese with DSH's words kept |
| Workspace status badges | — | ✅ sidebar summaries for goals, teams and running DSH jobs, using the existing pill subscriptions; hide them from the Show menu; requires the stable 0.16.0 App, with registration skipped on older Apps |
| Goal / workflow timeline | — | ✅ `goal/change` and `tool-workflow/*` events render as tool rows; each automatic goal round gets its own compact row ("Goal round · N"); goal changes show as a "Goal status" row right after the `/goal` command that caused them; goal tool results render as field cards and refused calls get a short explanation; a background workflow keeps its running state across turns |
| Tool approval cards | — | ✅ DSH's `approval/request` becomes a Paseo approval card (allow once / reject) |
| Rewind | — | ✅ the conversation and files both roll back (the message row disappears, files touched by edit tools are restored, the model no longer sees the withdrawn content); file rollback excludes files over 8 MiB, symlink targets and non-regular files; on Paseo 0.15+ the host refreshes the timeline natively, no Reload needed (0.15 still unverified on a real machine) |
| Session usage | — | ✅ `used / limit` next to the composer, reported per session (each session keeps its own numbers while one `dsh` process serves several Paseo sessions) |
| Session-level system prompt | — | ✅ each session may carry its own system prompt (the profile must mount the `systemPrompt` service) |
| Stop and keep chatting | — | ✅ cancels the current turn only; the session survives |

## 🤖 Copy this to your AI agent (recommended)

Paste the whole block below into Claude Code / Codex / Cursor / any agent that
can run commands. It reads the docs, probes your models, and installs
everything — **you only restart Paseo at the end**.

> It needs read/write access to `~/.dsh/` and `~/.paseo/` and permission to run
> shell commands. Grant that, but **read the block yourself first** — what it
> does should match what you want it to do.

````text
You are a deployment assistant. Connect Paseo on this machine to DeepSeek
Harness (DSH).

Repository: https://github.com/bccy/paseo-dsh (this branch; the `paseo-dsh` on npm is the
upstream stable line, not this code)
Read docs/ADOPTION.md completely before changing anything. Do not edit files by
guesswork.

■ Step 1: check prerequisites
Confirm that dsh, paseo and node are on PATH, that paseo is >= 0.19.0 stable and that
dsh is >= 0.2.1. If anything is missing, stop and tell me; do not install it for
me.

■ Step 2: pick the model route
First check whether I already have a DSH profile: ls ~/.dsh/profiles/
If one exists, read its cordis.patch.yml and 【reuse the provider I already
configured】 (baseURL, apiKeyEnv, model ids). Do not make me type it again.
Only if nothing exists, ask me these three things:
  1. the LLM endpoint baseURL
  2. which environment variable holds the API key (or let me give you the key)
  3. which model ids to use
Store the key in ~/.dsh/.credentials.yaml: `version: 1` at the top, the key
under `refs:`, and the file mode 600 (DSH refuses a credentials file other
users can read).
Never put the key in a file that could be committed, and never echo it in the
terminal.

■ Step 3: install (from this branch's GitHub source)
Translate Paseo's "Plugins are trusted, unsandboxed code..." security notice
【verbatim】and ask me whether to continue. Install only after I agree:
  paseo plugin add github:bccy/paseo-dsh:paseo-plugin
(The plugin provisions the DSH profile on first load; no script is needed.)
Note: the `paseo-dsh` on npm is the upstream stable line — it installs upstream
code without this branch's features, so do not substitute it for the line above.
Restart the Paseo daemon afterwards.

■ Step 4: probe model capabilities (critical, do not skip)
Find the plugin directory first: `paseo plugin ls` — the DIRECTORY column for
  dsh-paseo, e.g. ~/.paseo/plugins/dsh-paseo/<version-dir>/checkout/paseo-plugin
  node <plugin-dir>/bin/paseo-dsh.mjs probe --base-url <endpoint> --api-key-env <VAR> --model <model-id>
Do not use `npx paseo-dsh`: that runs the upstream npm CLI, not this branch's code.
Take its YAML output 【verbatim】. It also tells you about two traps:
  - if the developer role is rejected -> set compat.supportsDeveloperRole: false
  - the `off` reasoning level must stay empty (no value)
  - if it reports `max`, list it explicitly in the config
If the probe fails, paste the full error to me; do not invent a config.

■ Step 5: write the config
Put the fragment from step 4 into ~/.dsh/profiles/paseo/cordis.patch.yml and add
an agent-default-model entry pointing at my main model.
If that file already has content, only append; never overwrite.

■ Step 6: verify (do not skip)
  node <plugin-dir>/bin/paseo-dsh.mjs doctor     # same <plugin-dir> as above (paseo plugin ls DIRECTORY)
(Do not use `npx paseo-dsh doctor`: it runs the upstream npm stable line, not this branch.)
Require it to be green (dsh/paseo versions, profile, bridge, route, key). Fix
any problem and run it again.
Then restart the Paseo daemon.

■ Step 7: report
Tell me:
  - what must be restarted (the Paseo daemon)
  - which provider to pick in Paseo afterwards
  - anything you could not do or are unsure about

If you get stuck, stop and ask. Do not guess, do not skip verification, and do
not fake success to finish the flow.
````

## Install (one line)

Install this branch from its GitHub source — **the only way to get this branch's code**:

```bash
paseo plugin add github:bccy/paseo-dsh:paseo-plugin
paseo plugin ls          # confirm dsh-paseo is installed; its DIRECTORY column is the plugin directory
```

> **The `paseo-dsh` on npm (latest `0.2.17`) is the upstream stable line**: it installs
> upstream code and **does not carry this branch's features**. Use
> `paseo plugin add npm:paseo-dsh` only when you explicitly want the upstream stable line.
>
> Note that `bccy/paseo-dsh` (**without** the `github:` prefix) is treated by Paseo as a
> **registry** source; `--path` is the old spelling of the `:plugin/path` suffix and
> fails outright on a registry source.

The plugin **provisions the DSH profile on first load** (default
`~/.dsh/profiles/paseo`; `DSH_PASEO_PROFILE` renames it — and the daemon must
then use the same value) together with the embedded stdio bridge — no clone, no
script. Updates use the same single path: `paseo plugin update` (works for both
npm and Git-hosted sources), then restart the daemon and the profile moves with
the plugin. A local `directory` source (`install.sh`) instead takes `git pull` +
a restart, see the next section.

After that, **one step remains: the model route** (it differs per setup and
cannot be automated). Two small steps:

### a) Tell DSH which endpoint and models to use

Edit `~/.dsh/profiles/paseo/cordis.patch.yml`. The plugin writes a commented
template and **never overwrites an existing file**. A complete example (replace
`my-gateway`, the endpoint and the model id with yours):

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      my-gateway:                       # route name, any value, keep it consistent below
        displayName: My Gateway
        apiKeyEnv: MY_GATEWAY_API_KEY   # key name in .credentials.yaml (see b)
        api: openai-completions
        baseURL: https://your-gateway/v1
        # Required when the gateway only accepts the system role and rejects
        # developer, otherwise every turn fails with 422.
        compat:
          supportsDeveloperRole: false
        # Only when the gateway supports vision; otherwise defaults to [text]
        # and images become placeholder text.
        defaultInput: [text, image]
        models:
          - id: your-model-id           # model id on the endpoint
            name: your-model-id
            reasoningEfforts:           # only with reasoning; otherwise false
              off:                      # empty = send nothing (most gateways reject the literal "off")
              low: low
              medium: medium
              high: high
              max: max                  # max/xhigh must be explicit; a missing key means unsupported
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: my-gateway
    model: your-model-id
```

### b) Store the API key

Write it to `~/.dsh/.credentials.yaml` (**never** into a file that could be
committed):

```yaml
version: 1
refs:
  MY_GATEWAY_API_KEY: sk-xxxxxxxx
```

`version: 1` is required — without it DSH rejects the file as the pre-release
flat layout — and a ref name must match `[A-Za-z_][A-Za-z0-9_]*`. The file must
also be owner-only: an editor or `cat >` creates it 0644, and DSH refuses to
start with a credentials file other users can read:

```bash
chmod 600 ~/.dsh/.credentials.yaml
```

### c) Self-check and restart

```bash
# plugin directory = the DIRECTORY column for dsh-paseo in `paseo plugin ls`
# (a GitHub-source install looks like ~/.paseo/plugins/dsh-paseo/<version-dir>/checkout/paseo-plugin)
node <plugin-dir>/bin/paseo-dsh.mjs doctor
```

It checks the `dsh`/`paseo` versions, that the profile is ready, that the bridge
landed, that the route is filled in and that the key for `apiKeyEnv` exists — and
names whatever is missing. Its composition check runs `dsh --dump-config`, which rewrites the profile’s generated `cordis.yml`; it does not change the route patch or credentials. When it is green,
**restart the Paseo daemon** (`paseo daemon restart`) and pick the
**DeepSeek Harness** provider when you create a session.

> Do not use `npx paseo-dsh`: it resolves to the **upstream stable line** on npm, not this branch.

> **Unsure whether the endpoint supports reasoning / thinking levels / vision?**
> Probe it with the same CLI; it calls the endpoint and prints the fragment for
> step a) (no repository clone needed either):
>
> ```bash
> node <plugin-dir>/bin/paseo-dsh.mjs probe \
>   --base-url https://your-gateway/v1 \
>   --api-key-env MY_GATEWAY_API_KEY \
>   --model your-model-id
> ```
>
> It confirms the two most common traps: a gateway that rejects the `developer`
> role (add `compat.supportsDeveloperRole: false`) and the `off` level that must
> stay empty.

**The full walkthrough and pitfall list are in
[docs/ADOPTION.md](docs/ADOPTION.md).**

Links: this branch's repository <https://github.com/bccy/paseo-dsh> · issues
<https://github.com/bccy/paseo-dsh/issues> · npm package (**upstream stable line**)
<https://www.npmjs.com/package/paseo-dsh> · upstream community directory
<https://paseo.sh/plugins/liuxing7954/dsh-paseo> · upstream discussion
<https://github.com/getpaseo/paseo/discussions/6375>

## Local development / offline install

When changing this repository, use `install.sh` to attach the checkout as a
**directory source**: it creates (or reuses) the DSH profile and registers the
plugin. The `dsh-bridge` symlink only covers the window before the plugin has
loaded: every load **replaces the whole bridge** in the profile from the embedded
copy in `paseo-plugin/server/bridge-assets.ts` — it writes a staging directory,
verifies every file, then swaps atomically, keeping the old generation if the
swap fails — so what actually runs is always the embedded asset, never this
checkout directory.

```bash
git clone https://github.com/bccy/paseo-dsh && cd paseo-dsh
./install.sh --check     # show the prerequisites and which profile would be used, change nothing
./install.sh             # create/initialise the profile and register the plugin
```

> **After editing `dsh-bridge/` you must regenerate the embedded bridge**:
> `node paseo-plugin/scripts/generate-bridge-assets.mjs` (`npm publish`'s
> `prepack` runs it too), then reload the plugin / restart the daemon, or the
> plugin keeps bootstrapping from the old one. **`git pull` + a restart alone
> does not update the bridge.**

`--profile NAME` must match the daemon's `DSH_PASEO_PROFILE` — the plugin picks
which profile to start from that variable, and `install.sh` refuses a mismatch.
Run a custom profile like this, and persist the variable into `paseo.service`:

```bash
DSH_PASEO_PROFILE=dev ./install.sh --profile dev
# paseo.service: Environment=DSH_PASEO_PROFILE=dev
```

The install script never overwrites an existing model configuration, and backs
up every file it touches.

## Layout

```
paseo-dsh/
├── dsh-bridge/          # DSH side: stdio bridge bundle
│   ├── lib/index.js     #   entry: command line, stdin lifecycle, question bridging
│   ├── lib/transport.js #   built-in JSON-RPC line transport (server→client requests)
│   ├── lib/server.js    #   sessions / plan / thinking levels / catalog
│   └── cordis.patch.yml #   bundle patch: mounts the bridge and question tool on dsh-base
├── paseo-plugin/        # Paseo side: provider plugin (direct provider; the same-named npm package is published upstream)
│   ├── index.server.ts  #   registerProvider() + profile bootstrap on first load
│   ├── server/
│   │   ├── provider.ts  #   connection, catalog, session lifecycle, permission cards
│   │   ├── session.ts   #   one session: prompts → cards, plan, thinking, usage
│   │   ├── dsh-process.ts # the dsh child process one connection shares (cwd/route/MCP per session)
│   │   ├── timeline.ts  #   DSH session events → Paseo timeline
│   │   ├── bootstrap.ts #   bootstrap: profile files + embedded bridge on disk
│   │   └── bridge-assets.ts # generated: base64 copy of the bridge
│   ├── lib/             #   doctor (self-check) / probe (capability discovery)
│   └── bin/paseo-dsh.mjs#   CLI: doctor / probe
├── tools/               # thin launchers for the probe tools (implemented in paseo-plugin/lib)
├── templates/           # profile config template (with the traps commented)
├── harness/             # standalone probes; verify the bridge and plugin without Paseo
└── docs/                # adoption guide + real-world defect notes
```

## How it works

```
the model calls ask_user_question
   └─ dsh-tool-ask-user → ctx.userQuestions.ask()
        └─ dsh-bridge: ctx.on('user-questions/request')
             └─ transport.request('paseo/question')   ← server→client request
                  └─ paseo-plugin: session.permission (kind: 'question', input.questions[])
                       └─ Paseo renders one card, steps through every question, submits once
                  ← returns { behavior:'allow', updatedInput:{ answers: { <header>: "B" } } }
             ← returns { answers:[{id, selected:['canary']}] }
        ← the tool returns, the model continues
```

The key point: **neither of DSH's official automation protocols has a
"server asks the client" channel** — ACP explicitly does not carry elicitation,
and the SDK protocol supports it in transport but the server never sends it. So
the bridge ships its own transport and fills that gap.

All Paseo sessions of **one** provider connection share **one**
`dsh --profile <name>` child process, talking newline-delimited JSON-RPC over
stdio. The working directory, the model route and the MCP servers are handed to
that process **per session** (DSH keeps them per session and needs no `chdir` at
runtime), so several sessions can be open in different workspaces at once; what
that saves is the 1.5–2.7 s CLI cold start on every new session. **Environment
variables are the exception** — they are process-wide, so only the environment at
the time the first session opened applies; when a later session asks for a
different value, the difference shows up as a warning on the timeline (key names
only, never values) instead of being silently ignored. **The daemon's three
per-agent identity keys (`PASEO_AGENT_ID`, `PASEO_AGENT_CWD`, `PASEO_WORKSPACE_ID`)
are not passed to that process at all** (a process-wide value could only be the
first session's). They travel per session instead: the bridge republishes them as
`DSH_PASEO_*` and a `BASH_ENV` hook maps them back, so **model bash tools,
background jobs and the sandbox see the session's own `PASEO_*`**; persistent
shells, the sidebar terminal and `run_code`'s `process.env` do not (DSH has no
per-session env injection point there). In those shells Paseo CLI calls run
without a caller identity (`paseo heartbeat` fails; `agent send` carries no
sender and defaults to interrupt; `agent run` creates a top-level agent/workspace).
See FIELD-NOTES #99.

## Turn folding after reopening a session (known issue)

This repository **no longer ships a host patch**: the old `local-patches/` did one
thing — put the lost `turnId` back on replay, so a reopened long session folds its
turns correctly. It rewrote the `dist` of the **installed** `@getpaseo/server`
(upstream has no extension point for this), was never a release artifact (the
package published by `npm publish` does not contain it), and upstream has still
not fixed it in 0.16.0 (`agent-manager.js:3508,3563`). So the defect stays
on record as a **known issue, waiting on upstream**.

| Capability | Current behaviour (no patch) |
|---|---|
| **Rewind** (conversation + files) | the rewind **has already taken effect**: the conversation, the files the agent changed and the model's memory of them in context are all rolled back; the timeline is refreshed **immediately** by the host (since Paseo 0.15.0 — upstream PR #8368 fixes #4667: `revert()` closes the provider session, reopens it with the negotiated persistence handle and replays the persisted DSH session), no Reload needed. The "rewind applied" canary is still emitted before the receipt; the 0.15+ replay clears it together with the old history (not seeing it is expected — judge by whether the message rows disappear). Files tracked by the editing tools are also re-scanned at every human message boundary, so bash/external-process changes to them are kept in the pre-image of a later rewind |
| **Turn folding after reopening a session** | **partly broken**: system-triggered turns merge into the previous turn, and steered turns get split apart (the `turnId` is lost on replay). Waiting on upstream [#8053](https://github.com/getpaseo/paseo/issues/8053) / PR [#8054](https://github.com/getpaseo/paseo/pull/8054); 0.16.0 still has it |
| **"Running" on a second subagent dispatch** | the card stays on the previous turn's terminal state. Upstream [#8080](https://github.com/getpaseo/paseo/pull/8080) is fixed and effective from Paseo 0.15.0 |

> Two things are unrelated to the patch: content a memory plugin has already
> collected may still be recalled (the model "remembers"); and a rewind itself
> cannot be undone.
>
> Canary visibility: never live; the Paseo 0.15.0+ replay clears it (expected).
> The evidence is the 0.15.0 `plugin-provider.js` source (`ensureReplay` /
> `replayBinding` call `clearBinding()` first); a real-daemon rewind is **not yet
> verified**, so do not remove or change the canary before that check.

## Self-test / local verification (no Paseo needed)

**Run the CLI from this checkout first** (composition rewrites the generated `cordis.yml`; run it in the
checkout, never through `npx` — that is the upstream npm package):

```bash
node paseo-plugin/bin/paseo-dsh.mjs doctor          # install integrity: CLIs/versions/profile/bridge/route/key
node paseo-plugin/bin/paseo-dsh.mjs probe --base-url <endpoint> --api-key-env <VAR> --model <model-id>   # endpoint capabilities
```

> The plugin installed from the GitHub source ships the same CLI: its path is the
> DIRECTORY column from `paseo plugin ls` plus `/bin/paseo-dsh.mjs`.

**Then assert on the protocol layer** (the UI is not trustworthy; the event
stream is):

```bash
node harness/catalog.mjs      # providers / models / each model's real thinking levels
node harness/probe.mjs        # one end-to-end question round trip
node harness/route-test.mjs   # test every route

# plugin-layer check (asserts event shapes, ignores the UI)
cd paseo-plugin
npx tsc --noEmit false --outDir .dbg --declaration false \
  --module commonjs --moduleResolution node
# ↑ under --moduleResolution node this prints TS2307 for @getpaseo/plugin/client,
#   which is expected: only the emitted JS is needed here; for type checking use
#   `npx tsc --noEmit`
echo '{"type":"commonjs"}' > .dbg/package.json
cp ../harness/plugin-check.cjs .dbg/ && cd .dbg && node plugin-check.cjs
rm -rf ../.dbg
```

`plugin-check.cjs` covers three things that **once failed silently**: whether
usage events carry real numbers, whether non-text content blocks were quietly
dropped, and whether an unknown input reports failure or lies about success.
None of those bugs are visible in the UI — nothing errors, it is just wrong.

The verification approach itself is worth reading: the UI is optimistic, cached
and can lie, so assertions belong on the protocol layer.
[ADOPTION.md section 5](docs/ADOPTION.md) explains how, including
counter-intuitive traps (such as `waitFor` matching a stale event and producing
a false diagnosis).

## Requirements

- **Paseo host ≥ 0.19.0 stable**. See `requirements.paseo` in `paseo-plugin/paseo-plugin.json` for the host floor and `devDependencies` in `paseo-plugin/package.json` for the SDK versions. App and daemon versions can differ. An older app without the badge API skips that contribution. Composer settings still use `controls` / `providerOptions`. The [0.16 adaptation matrix](docs/PASEO-016-ADAPTATION.md) records the earlier capability decisions.
- **DSH ≥ 0.2.1** (on the 0.2.x line): the bridge imports nine DSH internal
  packages directly (`@deepseek-ai/dsh-cmdline` / `dsh-brand` / `dsh-llm` /
  `dsh-attachment` / `dsh-agent` / `dsh-tools` / `dsh-subprocess` / `dsh-host-plugin-inventory` /
  `schemastery`), and 0.2.1 changed both prompt-variable registration and catalog
  materialisation timing. The latest tracked DSH release is `0.2.2-rc.3`; a minimum-version check is separate from end-to-end acceptance; **0.2.0 and earlier are unverified**, and `doctor` reports
  anything below 0.2.1 as blocking.
- Node ≥ 20.4 (on the 20.x line): the bridge uses `AbortSignal.any` (available
  since Node 20.3) and `Symbol.dispose` (since Node 20.4, in
  `dsh-bridge/lib/session-projections.js`). Only Node 22.23.1 was actually
  tested; 20.4 itself is unverified. The plugin itself runs on the Paseo daemon's
  Node, so the package does **not** declare `engines` — a minimum that was never
  tested does not go into a declaration.

## Interface language (Chinese / English)

The mode, thinking levels and permission/preset dropdowns in the composer, plus
the `/` slash menu and plan cards, follow the **daemon environment's** language
(`DSH_PASEO_LANG` / `LC_ALL` etc. — **not** the Paseo app's own language
setting). Tool cards (including their row labels) default to Chinese: the server
puts the resolved locale on every tool-call item's `metadata.locale`, and the
client switches only after the first tool call; rows already rendered are not
re-rendered — a known limit of the plugin protocol, which has no locale channel.
**Display only — the values that get sent never change**: switching language
changes no id sent to DSH.

- The modes `build` / `plan`, the permission preset keys (`read-only` /
  `workspace-write` / `danger-full-access`), model and thinking-level ids and
  command names all travel through untouched.
- Slash commands **translate only the description and the argument hint; the
  command name stays English**, and the menu looks like this:

  ```text
  /goal       设置或查看长任务的目标
  /compact    压缩较早的对话历史
  /permission 切换权限预设（沙箱模式 + 审批策略）
  ```

  The control words inside an argument hint (`clear` / `pause` / `resume` /
  `edit` / `off`) also stay English — they are the syntax the command actually
  accepts, not copy. **No Chinese ever goes on the wire**: what DSH receives and
  what the session echoes back is always `/goal`.

  Why not translate the command name too? Paseo's command protocol
  (`AgentSlashCommand`) only carries `name` / `description` / `argumentHint` /
  `kind` — there is **no separate display-name field**, so whatever the menu shows
  is what goes back to the plugin. Translating `name` would put a Chinese name on
  the wire, and DSH's own slash parser only accepts `[a-z][a-z0-9_-]*`, so it
  would have to be mapped back; better to keep the name as the real one.

- Skills (`/paseo`, `/paseo-help`, `/paseo-plugin` and friends) **translate only
  the description in the menu**; the name stays, and so does the description the
  model reads (that text is what the model judges "should I use this skill" on).
  Why go through this indirection instead of editing the skill files: those skills
  are managed by Paseo — each skill directory carries a `.paseo-managed-files.json`
  with the hash of `SKILL.md`, and Paseo's sync rewrites the file whenever the
  content differs, so a manual edit is reverted. The Chinese descriptions
  therefore live in the plugin's `SKILL_COPY` table (`server/locale.ts`); a skill
  with no entry keeps its own text.

The language is decided in this order (**this is the server-side copy; the
client bundle cannot read the daemon environment and defaults to `zh-CN`**):

1. the `DSH_PASEO_LANG` environment variable — starts with `zh` → Chinese,
   anything else → English, overriding everything explicitly;
2. the daemon's own `LC_ALL` / `LC_MESSAGES` / `LANG` — starts with `zh` → Chinese;
3. neither → English.

So a Chinese system defaults to Chinese and an English system to English. To
force the other language, set it in **the environment that starts the daemon**
(restart the daemon afterwards; environment variables do not change inside a
running process):

```bash
DSH_PASEO_LANG=en paseo ...
```

When a command the dictionary does not cover shows up in the menu (the profile
mounts one more command plugin, or a DSH upgrade adds a command), that entry is
shown unchanged rather than disappearing — adding Chinese is one more entry in
`COMMAND_COPY` in `paseo-plugin/server/locale.ts`.

## Permission modes (opening the sandbox)

DSH defaults to **`workspace-write`**: it can only modify files inside the
session working directory, and anything else needs approval. Once a session
exists, the **Permissions** dropdown in the composer switches presets at any
time (equivalent to `/permission <preset>`):

- `read-only` — read only; ask for every change
- `workspace-write` — may modify the workspace (default)
- `danger-full-access` — no directory limit, no approval (**full trust**, use
  carefully)

To make **every new session start with full access**, add these two entries to
your profile `~/.dsh/profiles/paseo/cordis.patch.yml` (alongside the model
route):

```yaml
- id: sandbox-policy
  config:
    mode: danger-full-access
    workspaceRoot: !!js process.cwd()
- id: approval
  config:
    policy: never
```

Set `mode` back to `workspace-write` and `policy` back to `ask` to restore the
defaults, then restart the daemon.

## Agent presets (optional)

A DSH agent preset packages a persona and a set of capabilities as one choice.
The plugin does **not** require it — the **Preset** dropdown appears only when
your profile mounts `@deepseek-ai/dsh-agent-preset-registry` and declares
presets.

Semantics match DSH: **choose at session creation, locked after the first turn**
(a later change is rejected and snaps back).

Example (in the profile's `cordis.patch.yml`):

```yaml
- insert:
    - id: agent-preset-registry
      name: '@deepseek-ai/dsh-agent-preset-registry'
      config:
        default: standard
        selectedDefault: standard
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        order: 1
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a helpful assistant.
              # Note: since DSH 0.2.1 only provider/model are registered
              # variables; {{cwd}} makes every turn fail.
```

> To give a preset extra tools (for example a domain plugin), add it to that
> preset's `plugins:`. Presets are additive: host tools stay available and a
> preset only owns the persona and incremental capabilities. Prefer clearing the
> host `system-prompt` persona (`personaPrefix: ''`) and letting each preset own
> its own, to avoid duplication.

## DSH Plugins page

The sidebar has a **DSH Plugins** entry that manages the profile this plugin
drives (by default `~/.dsh/profiles/paseo`). It lists `@deepseek-ai/dsh-base`,
the bridge and every bundle and dependency in the profile; each row shows its
version, whether the bundle declares a `dsh.bundle` (a plain dependency never
becomes a profile layer) and whether it ships a DSH Web/Desktop client UI — that
UI is not hosted by Paseo, so the row is marked rather than hidden.

Switch a bundle on or off to edit only the ordered `dsh.profile.bundles` list
(installed code stays, so disabling needs no download) under the profile's own
`package.json.lock`; install, remove and update go through `dsh plugin`, which
also re-activates a newly installed bundle and refuses packages without a
`dsh.bundle`. Every change applies to new sessions; running sessions keep the
bundles they started with. Nothing is installed without an explicit check and
confirmation, and the page never edits a profile file on its own beyond the
bundle list. Package operations need `pnpm` on the daemon's `PATH` (the same
requirement `dsh plugin` has) and a working npm registry; failures are shown as
a sentence plus the raw `dsh` output, never as a silent success.

## Version policy

The plugin's `major.minor` **follows the DSH line it targets**: a `0.2.x`
plugin targets DSH `0.2.x`, and the patch number is the plugin's own release
counter. Pick the version on the same line as `dsh` on your daemon.

The repository's version number has a single source of truth:
`paseo-plugin/package.json` (verified `0.2.16` in this round). The latest npm
release is `0.2.17` (`npm view paseo-dsh version`, 2026-10-30) — that is the
**upstream stable line**'s version: the npm package `paseo-dsh` is maintained
upstream, this branch has no publishing rights for it, so **nothing is published
to npm from here** and this branch is delivered through the GitHub source only.
Pick the version on the same line as `dsh` on your daemon.

## Changelog

User-visible changes per patch, in npm release order. For `0.2.x` the minor
follows the DSH line and the patch is this plugin's own counter. **The version
numbers and npm links below come from the upstream release line** (the
`paseo-dsh` on npm); this branch's own changes are in
[bccy's commits](https://github.com/bccy/paseo-dsh/commits/main).

| Version | Date | Changes |
| --- | --- | --- |
| [0.2.17](https://www.npmjs.com/package/paseo-dsh/v/0.2.17) (upstream, not yet merged into this branch) | 2026-10-30 | **The stats row tucks under the footer again**: it measures where the footer was actually painted, so both the newest turn and a turn pushed down by a newer one settle at about a 4.5px gap under the default theme, and the row adopts the footer's 13px type. When the footer cannot be measured, found, or the gap is implausible, the row keeps the host spacing; native never compensates, and theme placement stays with the theme. |
| [0.2.16](https://www.npmjs.com/package/paseo-dsh/v/0.2.16) | 2026-10-29 | **The stats row returns to its default position**: the automatic tucking, DOM measurement and settings page from 0.2.15 are gone. The row only carries content (turns/steps, first token, tok/s, context, cache hit; tap to expand details) and leaves placement to Paseo and the theme, so it no longer moves when expanded, collapsed or under a theme. `0.2.15` is deprecated. |
| [0.2.15](https://www.npmjs.com/package/paseo-dsh/v/0.2.15) | 2026-10-29 | **The stats row sits with the turn footer**: the gap to the copy / model / time footer stays the same under the default theme and theme plugins. A completed turn flags its last row `final`; on web the row measures where the footer actually painted and tucks under it, native keeps a constant fallback.<br>**Configurable**: Settings → Plugins → "回答统计行" adjusts the gap (0–24px, default 6) and font size (10–16px, default 13); with no saved settings nothing changes.<br>**Type**: defaults to the footer's 13px with tabular numbers. |
| [0.2.14](https://www.npmjs.com/package/paseo-dsh/v/0.2.14) | 2026-10-28 | **Clearer stats line**: the session token total in the collapsed line became a context percentage (for example `上下文 77%`); the exact `used / limit` stays in the expanded details. Counts and cache-hit semantics are unchanged. |
| [0.2.13](https://www.npmjs.com/package/paseo-dsh/v/0.2.13) | 2026-10-28 | **Richer stats line**: the collapsed line always shows `N turns N steps · first token · tok/s · total tokens · cache hit`, matching DSH Web's accounting (total = uncached input + cache read + cache write + output; hit = cache read ÷ prompt-side total). Turns, steps and tokens are rebuilt from the session log on resume. Expanding still shows context, token buckets, route and tool details. |
| [0.2.12](https://www.npmjs.com/package/paseo-dsh/v/0.2.12) | 2026-10-28 | **Real streaming**: subscribes to DSH's live `agent/assistant-stream` frames (text and reasoning) and renders while the model writes instead of replaying after the step; the first character appears when the model emits it.<br>**Answer stats row**: `first token · tok/s` under each answer, expandable to context, input/cache/output tokens, route and thinking level, tool count and time; speed uses DSH's own chunk timestamps and drops burst artifacts. |
| [0.2.11](https://www.npmjs.com/package/paseo-dsh/v/0.2.11) | 2026-10-28 | **Context usage**: shows `used / limit` next to the composer. The bridge gained `paseo/usage`, reading occupancy from DSH's `contextPressure` (falling back to `tokenMeter.measure()`) and capacity from `resolveModelInfo()` for the current route; refreshes on open/resume, turn end, model switch and compaction, so a resumed session has numbers without a new turn. This fork reports per session (`usage(sessionId)`), so each session keeps its own numbers while one `dsh` process serves several Paseo sessions.<br>**Install compatibility with Paseo 0.9–0.11**: dropped the `@getpaseo/protocol` type-only import (a local `json-value.ts` instead), so older installers stop failing to resolve it.<br>**Character-by-character answers**: upstream replays text with a `data.stream` timer in `server/stream-replay.ts` once `assistant/message` arrives; **this fork does not adopt it** — the bridge subscribes to DSH's live frames and emits `paseo/assistant-delta`, which is already real streaming, and stacking both would stream twice, so that file has been deleted. |
| [0.2.10](https://www.npmjs.com/package/paseo-dsh/v/0.2.10) | 2026-10-27 | **Attachments no longer kill the session**: `uploaded_file`, review and GitHub/forge attachments become text references (name, type, size, path, or title/url/body) the model can still read; content conversion moved inside `try`, so one bad message no longer escalates to `session.runtime_failed`.<br>**Registry overview**: added `OVERVIEW.md` and a package description for the paseo.sh listing. |
| [0.2.9](https://www.npmjs.com/package/paseo-dsh/v/0.2.9) | 2026-10-17 | **Model picker no longer empty**: DSH 0.2.1 materializes its catalog asynchronously while Paseo's probe skips `initialize`; the catalog now warms the default route and polls briefly (about 3s) until models register. |
| [0.2.8](https://www.npmjs.com/package/paseo-dsh/v/0.2.8) | 2026-10-17 | **Fix every turn failing on DSH 0.2.1**: 0.2.1-rc registers only `provider` and `model` prompt variables, so `{{cwd}}` in the persona failed each turn with `unknown prompt variable`; removed it and left cwd to the runtime context. |
| [0.2.7](https://www.npmjs.com/package/paseo-dsh/v/0.2.7) | 2026-10-14 | **Distinguishable import list**: each row shows the session title and the first real user message; log prefixes are read concurrently so 40 sessions list in under a second. |
| [0.2.6](https://www.npmjs.com/package/paseo-dsh/v/0.2.6) | 2026-10-14 | **Chinese text**: the npm page and the paseo.cafe listing show Chinese and English descriptions together. |
| [0.2.5](https://www.npmjs.com/package/paseo-dsh/v/0.2.5) | 2026-10-14 | **Reopen replays history**: the bridge gained `paseo/sessions` and `paseo/history`, reading the log by DSH session id and replaying real user turns and tool items.<br>**Import native DSH sessions**: declares `session.list` and lists sessions from `~/.dsh/sessions`. |
| [0.2.4](https://www.npmjs.com/package/paseo-dsh/v/0.2.4) | 2026-10-09 | **Sessions survive a plugin reload or daemon restart**: added a `session.persistence` handle (`plugin:` prefix) and reached the uninjected `sessions` service through `ctx.get()`, fixing two consecutive errors on reopen. |
| [0.2.3](https://www.npmjs.com/package/paseo-dsh/v/0.2.3) | 2026-10-09 | **Preset dropdown**: when the profile mounts `agent-preset-registry`, the composer offers persona plus capability bundles; chosen at creation, locked after the first turn.<br>**More upgrade-tolerant profile**: existing `package.json`, `cordis.yml` and `pnpm-workspace.yaml` are no longer overwritten. |
| [0.2.2](https://www.npmjs.com/package/paseo-dsh/v/0.2.2) | 2026-10-09 | **Permissions dropdown**: switch DSH sandbox presets (`read-only`, `workspace-write`, `danger-full-access`) from the composer, equivalent to `/permission <preset>`; the bridge gained `paseo/permission`. |
| [0.2.1](https://www.npmjs.com/package/paseo-dsh/v/0.2.1) | 2026-10-09 | **Bundled CLI**: `npx paseo-dsh doctor` read-only checks the CLIs, profile, bridge, route and key; `npx paseo-dsh probe` discovers real endpoint capabilities. No clone needed to self-check and probe models after install.<br>The walkthrough gained a complete model-route example. |
| [0.2.0](https://www.npmjs.com/package/paseo-dsh/v/0.2.0) | 2026-10-09 | **First public release**: DSH as a native Paseo provider (not ACP); native `ask_user_question` cards, Build / Plan modes, thinking levels from each model's real declaration, steering, end-to-end images, `/` command and skill menu; the plugin bootstraps the DSH profile on first load, so `paseo plugin add npm:paseo-dsh` is the whole install. |

> `0.1.x` was local-only and never published to npm; `0.0.0-stage` was a placeholder before the first release.

## Documentation

- [docs/ADOPTION.md](docs/ADOPTION.md) — adoption guide: what changes, how to configure it, the pitfall list
- [docs/FIELD-NOTES.md](docs/FIELD-NOTES.md) — seventy-odd real defects: symptom → root cause → fix
- [docs/GOAL.md](docs/GOAL.md) — how DSH goals work inside Paseo: data source, the pill and its
  buttons, sending messages while a goal runs, recovery after a reopen
- [docs/REWIND.md](docs/REWIND.md) — rewind: host-side behaviour, canary ordering, the 0.15 native refresh and the degradation behaviour
- [docs/TEAM.md](docs/TEAM.md) — Agent Team: shared tasks, member states, the pill's show/hide rules
- [AGENTS.md](AGENTS.md) — notes for AI agents (Codex and others read it automatically). Read it first whether you were asked to install or to change this repository (written in Chinese)

## Contact

Stuck while using it, found a doc error, or connected it to another runtime? Open an
issue:

**<https://github.com/bccy/paseo-dsh/issues>**

That is this branch's only contact channel (no email support).

## License

MIT. This branch is inherited from [liuxing7954/paseo-dsh](https://github.com/liuxing7954/paseo-dsh)
(MIT, original author jixy); modifications and additions are maintained and credited by
bccy. See [LICENSE](LICENSE).
