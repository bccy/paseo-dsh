#!/usr/bin/env node
/**
 * Discover what a model route can actually do, so its capabilities can be
 * declared in a DSH profile with evidence instead of guesswork.
 *
 * DSH resolves a route's reasoning support from its model metadata. A route the
 * installed catalog knows nothing about — any self-hosted or self-configured
 * provider — reports *no* reasoning at all, and DSH then rejects every effort
 * with `UNSUPPORTED_REASONING_EFFORT`. That reads like a model limitation but is
 * usually just a missing declaration, so this probes the endpoint itself.
 *
 * It answers the two questions that decide the profile config:
 *   1. Does the route do reasoning, and which `reasoning_effort` spellings does
 *      it accept? (`off` is special: the parameter must be omitted entirely,
 *      because most gateways reject the literal string.)
 *   2. Does it accept the OpenAI reasoning-model `developer` role? If not, the
 *      profile must set `compat.supportsDeveloperRole: false`, or every turn
 *      fails with a 422 the moment reasoning is declared.
 *
 * ### The key never reaches the output
 *
 * The key is read from the named environment variable and threaded through
 * {@link redact} on the way out. That is not decoration: a debug-mode proxy or a
 * misconfigured portal echoes the `Authorization` header back in its error body,
 * and this tool's stdout is read by an install agent and then pasted into a
 * chat. `--api-key-env` is checked to *look like* a variable name before it is
 * ever echoed, because "or I'll just give you the key" is a realistic way to
 * fill that flag in with the secret itself.
 *
 * ### A 200 is not an answer
 *
 * Self-hosted gateways answer `200` with `{"error": …}` for a bad model id, a
 * quota, or a failed auth, and a corporate portal answers `200` with HTML. An
 * `ok` that only looks at `response.ok` therefore reports every reasoning level
 * as accepted and prints a fragment declaring capabilities the route does not
 * have. {@link attempt} requires `choices[0].message` to be an object.
 *
 * ### A failure to answer is not a refusal
 *
 * `400`/`404`/`422` on one `reasoning_effort` spelling is evidence about that
 * spelling only when the error explicitly rejects the parameter under test. A `401`,
 * `402` or `403` is auth/quota/policy, a `429`, a `5xx` or a transport error
 * says the route never answered, and a generic 4xx does not point at the
 * parameter at all — eight consecutive calls make rate limiting likely, and a
 * revoked key answers like a capability rejection. All of those are reported as
 * *unknown* rather than folded into "no spelling was accepted", which used to
 * end in advice to declare a reasoning route as non-reasoning.
 *
 * Exposed as a function so the `paseo-dsh` CLI and the repo's standalone
 * `tools/probe-provider.mjs` share one implementation.
 *
 * @module paseo-dsh/lib/probe-provider
 */
import { pathToFileURL } from "node:url";
import { CREDENTIAL_REF, redactBaseUrlHost } from "../server/doctor-core.mjs";

const CANDIDATE_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Parse `--flag value` and `--flag=value` pairs into a plain object. */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const equals = token.indexOf("=");
    if (equals !== -1) {
      out[token.slice(2, equals)] = token.slice(equals + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

/** Nothing that carries the key may be printed without coming through here. */
function redact(text, apiKey) {
  let out = String(text ?? "");
  if (apiKey !== undefined && apiKey !== "") out = out.split(apiKey).join("***");
  return out
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => redactBaseUrlHost(url) ?? "***")
    .replace(/\b(Bearer\s+)[^\s"'<>]+/gi, "$1***")
    .replace(/\b(?:sk|pk|ak|rk|ghp|gho|ghu|github_pat|xox[a-z]|AIza)[-_][A-Za-z0-9._-]{6,}/gi, "***")
    .replace(/\b((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s,"'&\]}]+/gi, "$1***")
    .replace(/[\x00-\x1f\x7f]/g, " ");
}

function displayText(cleaned, limit = 240) {
  return cleaned.slice(0, limit);
}

/** `error.message` plus undici's `cause`, which holds the DNS/TLS detail. */
function describeError(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  const causeText = cause instanceof Error ? cause.message : cause === undefined ? "" : String(cause);
  return causeText === "" ? error.message : `${error.message} (${causeText})`;
}

function usage(program, message) {
  const text = `usage: ${program} --base-url <url> --api-key-env <ENV_VAR> --model <id> [--model <id>...]\n`;
  if (message === undefined) {
    // Help is output, so it goes to stdout: `probe --help | less` has to work.
    process.stdout.write(text);
    return;
  }
  process.stderr.write(`error: ${message}\n\n${text}`);
  process.exitCode = 2;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The message object of the first choice, if the response carried one. */
function messageOf(body) {
  const message = body?.choices?.[0]?.message;
  return typeof message === "object" && message !== null ? message : undefined;
}

function reasoningChars(message) {
  return String(message?.reasoning_content ?? message?.reasoning ?? "").length;
}

function errorEvidence(parsed, text, apiKey) {
  const error = parsed?.error ?? parsed;
  const message = typeof error === "string" ? error : error?.message ?? parsed?.message;
  const source = parsed === undefined ? text : message;
  const cleaned = typeof source === "string" ? redact(source, apiKey) : "";
  const reason = cleaned.split(/\{\s*"(?:model|messages|max_tokens|reasoning_effort|request|body)"\s*:/i, 1)[0].trim();
  return {
    reason,
    param: typeof error?.param === "string" ? redact(error.param, apiKey) : undefined,
    code: typeof error?.code === "string" ? redact(error.code, apiKey) : undefined,
  };
}

function refusalPattern(target) {
  const before = String.raw`(?:unsupported|unrecognized|unknown|invalid|rejected|does not support|doesnt support)(?:\s+(?:parameter|argument|field|role|value(?: for)?))?[:\s]+`;
  const after = String.raw`[\s:]+(?:(?:is|was)\s+)?(?:unsupported|not supported|not allowed|not accepted|rejected|unrecognized)`;
  return new RegExp(String.raw`\b(?:${before}${target}|${target}${after})\b`, "i");
}

const REFUSALS = {
  developerRole: {
    param: /^(?:messages(?:\[0\]|\.0)\.role|role|developer)$/i,
    message: refusalPattern(String.raw`developer(?:\s+role|(?=\s*(?:[.,:;!?]|$|with\b|is\b|was\b|not\b|unsupported\b)))`),
  },
  reasoningEffort: {
    param: /^reasoning_effort$/i,
    message: refusalPattern(String.raw`reasoning[_ -]effort`),
  },
};

/**
 * Whether a failed attempt is evidence about *capability*.
 *
 * Only a 4xx that explicitly rejects the dimension this probe changed says "the route
 * refused this request". Everything else is evidence about the environment, not
 * the capability:
 *
 *   - `401`/`402`/`403` are auth, quota and policy failures. A revoked key or an
 *     exhausted quota answers exactly like a gateway that rejects a parameter,
 *     and folding that into "this route does not reason" turns a temporary
 *     outage into a permanent profile downgrade.
 *   - `408`, `429`, a `5xx` or a transport failure says the route never answered.
 *   - a generic `400`/`404`/`422` ("bad request", "model not found") does not
 *     point at the parameter under test either.
 *
 * `dimension` is the one request field that differs from the baseline call:
 * `"developerRole"` or `"reasoningEffort"`.
 */
function isVerdict(result, dimension) {
  if (result.ok) return true;
  if (result.status === 401 || result.status === 402 || result.status === 403) return false;
  if (result.status < 400 || result.status >= 500) return false;
  if (result.status === 408 || result.status === 429) return false;
  if (result.evidence === undefined) return false;
  const { reason, param, code } = result.evidence;
  const refusal = REFUSALS[dimension];
  if (param && !refusal.param.test(param)) return false;
  if (param && /^(?:unsupported_parameter|unsupported_value|invalid_value|unknown_parameter)$/i.test(code)) return true;
  return refusal.message.test(reason.replace(/['"`]/g, ""));
}

/** One chat completion, reporting whether the endpoint accepted the request. */
async function attempt(endpoint, apiKey, body) {
  let status = 0;
  let text;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    status = response.status;
    // Read the body inside the same guard: a reset or a timeout that lands
    // after the headers still throws, and it used to escape `attempt` entirely
    // and abort every remaining model.
    text = await response.text();
  } catch (error) {
    return { ok: false, status, detail: displayText(redact(describeError(error), apiKey)) };
  }

  const parsed = parseJson(text);
  if (status < 200 || status >= 300) {
    const evidence = errorEvidence(parsed, text, apiKey);
    const detail = displayText(evidence.reason || evidence.code || "no error message");
    return { ok: false, status, evidence, detail };
  }

  // HTTP 200 says nothing about the payload. See the module header.
  if (parsed === undefined || messageOf(parsed) === undefined) {
    const detail = parsed === undefined ? `non-JSON body: ${displayText(redact(text, apiKey), 160)}` : "no choices[0].message";
    return { ok: false, status, detail };
  }
  return { ok: true, status, body: parsed };
}

async function probeModel(endpoint, apiKey, model) {
  const findings = { levels: [], developerRole: undefined, reasonsAtBaseline: undefined };

  const baseline = await attempt(endpoint, apiKey, {
    model,
    messages: [{ role: "user", content: "What is 17*23? Reply with just the number." }],
    max_tokens: 256,
  });
  if (!baseline.ok) return { ...findings, fatal: baseline };

  const baselineMessage = messageOf(baseline.body);
  findings.reasonsAtBaseline =
    baselineMessage === undefined
      ? false
      : "reasoning_content" in baselineMessage || reasoningChars(baselineMessage) > 0;

  const developer = await attempt(endpoint, apiKey, {
    model,
    messages: [
      { role: "developer", content: "You are terse." },
      { role: "user", content: "What is 17*23? Reply with just the number." },
    ],
    max_tokens: 256,
  });
  // `undefined` means "could not tell", which must not print as REJECTED: the
  // advice attached to that verdict changes the user's profile.
  findings.developerRole = developer.ok ? true : isVerdict(developer, "developerRole") ? false : undefined;
  findings.developerDetail = developer.ok ? undefined : developer.detail;

  for (const level of CANDIDATE_LEVELS) {
    const result = await attempt(endpoint, apiKey, {
      model,
      messages: [{ role: "user", content: "What is 17*23? Reply with just the number." }],
      max_tokens: 256,
      reasoning_effort: level,
    });
    findings.levels.push({
      level,
      ok: result.ok,
      status: result.status,
      detail: result.detail,
      verdict: isVerdict(result, "reasoningEffort"),
    });
  }
  return findings;
}

/** Render the profile fragment a user can paste after the probe. */
function profileSnippet(model, findings) {
  const accepted = findings.levels.filter((entry) => entry.ok).map((entry) => entry.level);
  const lines = [`          - id: ${model}`, `            name: ${model}`];
  if (accepted.length === 0) return lines.join("\n");
  lines.push("            reasoningEfforts:");
  // `off` must carry no value: omitting the parameter is what turns thinking
  // off, while the literal string is rejected by most gateways.
  lines.push("              off:");
  for (const level of accepted) lines.push(`              ${level}: ${level}`);
  return lines.join("\n");
}

/**
 * Run the probe. `argv` excludes the node/script prefix.
 * @param {string[]} argv
 * @param {string} program - Program name shown in usage/errors.
 * @returns {Promise<void>} sets a non-zero exit code when nothing probed.
 */
export async function runProbe(argv, program = "paseo-dsh probe") {
  const args = parseArgs(argv);
  if (args.help === true) {
    usage(program);
    return;
  }
  const baseUrl = typeof args["base-url"] === "string" ? args["base-url"] : undefined;
  const keyEnv = typeof args["api-key-env"] === "string" ? args["api-key-env"] : undefined;
  const models = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--model" && argv[i + 1] !== undefined) models.push(argv[i + 1]);
  }
  if (baseUrl === undefined) {
    usage(program, "--base-url is required");
    return;
  }
  if (keyEnv === undefined) {
    usage(program, "--api-key-env is required");
    return;
  }
  if (!CREDENTIAL_REF.test(keyEnv)) {
    // Never echo the value: an install agent handed "or just give me the key"
    // tends to put the secret here instead of the variable's name, and this
    // message is exactly what would surface it.
    process.stderr.write("error: --api-key-env must be the *name* of an environment variable\n");
    process.exitCode = 2;
    return;
  }
  if (models.length === 0) {
    usage(program, "at least one --model is required");
    return;
  }

  const apiKey = process.env[keyEnv];
  if (apiKey === undefined || apiKey === "") {
    process.stderr.write("error: the --api-key-env environment variable is empty or unset\n");
    process.exitCode = 2;
    return;
  }

  const origin = redactBaseUrlHost(baseUrl);
  if (origin === undefined) {
    usage(program, "--base-url must be an HTTP or HTTPS URL");
    return;
  }
  const endpoint = new URL(baseUrl);
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}/chat/completions`;
  endpoint.hash = "";
  process.stdout.write(`endpoint: ${displayText(redact(origin, apiKey))}\n\n`);

  let probed = 0;
  for (const model of models) {
    const displayModel = displayText(redact(model, apiKey));
    process.stdout.write(`model: ${displayModel}\n`);
    const findings = await probeModel(endpoint.href, apiKey, model);
    if (findings.fatal !== undefined) {
      process.stdout.write(
        `  baseline call .......... FAILED (${findings.fatal.status || "network"}) ${findings.fatal.detail}\n`,
      );
      process.stdout.write("  cannot probe further; check the base URL, key, and model id\n\n");
      continue;
    }
    // A baseline that answered only proves the route is reachable. If no
    // spelling ever earned a verdict, nothing about its reasoning was
    // determined, and an exit code of 0 would read as "probe succeeded".
    if (findings.levels.some((entry) => entry.verdict)) probed += 1;
    process.stdout.write(
      `  baseline call .......... ok (reasoning content at baseline: ${
        findings.reasonsAtBaseline ? "yes" : "no"
      })\n`,
    );
    process.stdout.write(
      `  role=developer ......... ${
        findings.developerRole === true
          ? "accepted"
          : findings.developerRole === false
            ? "REJECTED -> needs compat.supportsDeveloperRole: false"
            : `unknown (${findings.developerDetail ?? "no answer"})`
      }\n`,
    );
    for (const entry of findings.levels) {
      const verdict = entry.ok
        ? "accepted"
        : entry.verdict
          ? `rejected (${entry.status})`
          : `unknown (${entry.status || "network"})`;
      process.stdout.write(`  reasoning_effort=${entry.level.padEnd(8)} ${verdict}`);
      if (!entry.ok && entry.detail !== undefined) process.stdout.write(`  ${entry.detail}`);
      process.stdout.write("\n");
    }
    if (displayModel === model) {
      process.stdout.write("\n  profile fragment:\n\n");
      process.stdout.write(`${profileSnippet(displayModel, findings)}\n`);
    } else {
      process.stdout.write("\n  profile fragment omitted because the displayed model id was redacted or shortened\n");
    }
    const accepted = findings.levels.filter((entry) => entry.ok);
    const unknown = findings.levels.filter((entry) => !entry.verdict);
    if (accepted.length === 0 && unknown.length > 0) {
      // Not a conclusion. Advising a config change here is how a rate-limited
      // reasoning route got declared as a non-reasoning one.
      process.stdout.write(
        `\n  ${unknown.length} of ${findings.levels.length} spellings never got an answer `
        + "(an auth/quota refusal, throttling, or a transport error), so this is not a result.\n"
        + "  Re-run before declaring anything about this route's reasoning support.\n",
      );
    } else if (accepted.length === 0) {
      process.stdout.write(
        "\n  no reasoning_effort spelling was accepted; declare `reasoningEfforts: false`\n"
        + "  for this model so DSH reports it as a non-reasoning route\n",
      );
    }
    process.stdout.write("\n");
  }

  if (probed === 0) {
    // The README tells the install agent to paste this snippet verbatim, and
    // `set -e` / `if ! node <plugin dir>/bin/paseo-dsh.mjs probe` read the exit
    // code. Reporting a successful run after every model failed is how that
    // becomes a bad config.
    process.stderr.write("error: no model could be probed; nothing was determined\n");
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  // `probe … | head -1` closes stdout early; unhandled, that dies with an
  // `'error'` event and a stack.
  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw error;
  });
  await runProbe(process.argv.slice(2), "node lib/probe-provider.mjs");
}
