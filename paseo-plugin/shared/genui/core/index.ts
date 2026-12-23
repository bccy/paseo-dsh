// The UI spec language: compile once (server and client), then evaluate on
// every state change. Pure TypeScript, no eval, no host globals.
import type { Program } from "./ast";
import { LIMITS } from "./catalog";
import { DiagnosticList, summarizeDisplayDiagnostics, type DisplayDiagnosticsSummary } from "./diagnostics";
import { tokenize } from "./lexer";
import { parse } from "./parser";
import type { Diagnostic } from "./types";
import { validate } from "./validate";

export type { Program } from "./ast";
export { collectLoads, dataKey, MAX_SNIPPET_LINES, parseDataFile, type DataRequest, type LoadedData } from "./data";
export { summarizeDisplayDiagnostics, type DisplayDiagnosticsSummary };
export { evaluate, initialState } from "./evaluate";
export { formMessage } from "./form";
export {
  imageSearches,
  specToMarkdown,
  toMarkdown,
  toMarkdownWithImages,
  type SearchedImage,
} from "./markdown";
export { compileStreaming } from "./streaming";

function isAsciiIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isAsciiIdentPart(code: number): boolean {
  return isAsciiIdentStart(code) || (code >= 48 && code <= 57);
}

function skipHorizontalSpace(source: string, index: number): number {
  let i = index;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) i++;
  return i;
}

function isLikelyValueStart(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (
    ch === '"' ||
    ch === "'" ||
    ch === "`" ||
    ch === "[" ||
    ch === "{" ||
    ch === "(" ||
    ch === "-" ||
    ch === "$" ||
    (code >= 48 && code <= 57) ||
    isAsciiIdentStart(code)
  );
}

function scanStringLiteralEnd(source: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") return i;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    i++;
  }
  return source.length;
}

function scanTemplateLiteralEnd(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return i + 1;
    if (c === "$" && source[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const inner = source[i];
        if (inner === '"' || inner === "'") {
          i = scanStringLiteralEnd(source, i, inner);
          continue;
        }
        if (inner === "`") {
          i = scanTemplateLiteralEnd(source, i);
          continue;
        }
        if (inner === "/" && source[i + 1] === "/") {
          const nl = source.indexOf("\n", i + 2);
          i = nl === -1 ? source.length : nl + 1;
          continue;
        }
        if (inner === "{") depth++;
        else if (inner === "}") depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return source.length;
}

/**
 * Narrow syntax recovery for object-key quote typos that LLMs emit when mixing
 * unquoted JS keys and JSON quoted keys:
 * - `{"severity:"low"` (extra opening quote before an unquoted key)
 * - `{severity":"low"` (extra closing quote after an unquoted key)
 *
 * Only operates at object-key positions outside strings, templates, and comments.
 * Returns null if no candidate typo was found.
 */
export function repairMalformedObjectKeyQuotes(source: string): string | null {
  const frames: Array<{ kind: "{" | "[" | "("; expectKey: boolean }> = [];
  const parts: string[] = [];
  let changed = false;
  let i = 0;

  while (i < source.length) {
    const c = source[i]!;
    const top = frames.length > 0 ? frames[frames.length - 1] : undefined;

    if (c === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      const end = nl === -1 ? source.length : nl;
      parts.push(source.slice(i, end));
      i = end;
      continue;
    }

    if (c === "`") {
      const end = scanTemplateLiteralEnd(source, i);
      parts.push(source.slice(i, end));
      i = end;
      continue;
    }

    if (top !== undefined && top.kind === "{" && top.expectKey) {
      // Pattern A: `{"severity:"low"` / `{'severity:'low'` (extra leading quote on key).
      if ((c === '"' || c === "'") && i + 1 < source.length && isAsciiIdentStart(source.charCodeAt(i + 1))) {
        let j = i + 2;
        while (j < source.length && isAsciiIdentPart(source.charCodeAt(j))) j++;
        const colonIdx = skipHorizontalSpace(source, j);
        if (source[colonIdx] === ":") {
          const valIdx = skipHorizontalSpace(source, colonIdx + 1);
          if (source[valIdx] === c) {
            const afterSecondQuote = skipHorizontalSpace(source, valIdx + 1);
            // Keep valid quoted keys that contain a trailing colon such as `{"a:": "b"}`.
            if (source[afterSecondQuote] !== ":") {
              parts.push(source.slice(i + 1, colonIdx + 1));
              top.expectKey = false;
              changed = true;
              i = colonIdx + 1;
              continue;
            }
          }
        }
      }

      // Pattern B: `{severity":"low"` / `{severity':'low'` (extra trailing quote before colon).
      if (isAsciiIdentStart(source.charCodeAt(i))) {
        let j = i + 1;
        while (j < source.length && isAsciiIdentPart(source.charCodeAt(j))) j++;
        const q = source[j];
        if (q === '"' || q === "'") {
          const colonIdx = skipHorizontalSpace(source, j + 1);
          if (source[colonIdx] === ":") {
            const valIdx = skipHorizontalSpace(source, colonIdx + 1);
            if (isLikelyValueStart(source[valIdx])) {
              parts.push(source.slice(i, j), source.slice(j + 1, colonIdx + 1));
              top.expectKey = false;
              changed = true;
              i = colonIdx + 1;
              continue;
            }
          }
        }
      }
    }

    if (c === '"' || c === "'") {
      const end = scanStringLiteralEnd(source, i, c);
      parts.push(source.slice(i, end));
      i = end;
      continue;
    }

    if (c === "{") {
      frames.push({ kind: "{", expectKey: true });
    } else if (c === "[" || c === "(") {
      frames.push({ kind: c, expectKey: false });
    } else if (c === "}" || c === "]" || c === ")") {
      if (
        top !== undefined &&
        ((c === "}" && top.kind === "{") ||
          (c === "]" && top.kind === "[") ||
          (c === ")" && top.kind === "("))
      ) {
        frames.pop();
      }
    } else if (c === "," && top !== undefined && top.kind === "{") {
      top.expectKey = true;
    } else if (c === ":" && top !== undefined && top.kind === "{") {
      top.expectKey = false;
    }

    parts.push(c);
    i++;
  }

  return changed ? parts.join("") : null;
}

function compileDirect(source: string): { program: Program | null; diagnostics: Diagnostic[]; hasErrors: boolean } {
  const diagnostics = new DiagnosticList();
  const statements = parse(tokenize(source, diagnostics), diagnostics);
  // Validating after syntax errors would mostly report their fallout.
  const program = diagnostics.hasErrors ? null : validate(statements, diagnostics);
  const sorted = [...diagnostics.items].sort((a, b) => a.line - b.line || a.column - b.column);
  return { program: diagnostics.hasErrors ? null : program, diagnostics: sorted, hasErrors: diagnostics.hasErrors };
}

/** Parses and validates a spec. `program` is null iff there is at least one error. */
export function compile(source: string): { program: Program | null; diagnostics: Diagnostic[] } {
  if (source.length > LIMITS.sourceChars) {
    const diagnostics = new DiagnosticList();
    diagnostics.report(
      { line: 1, column: 1 },
      `the spec has ${source.length} characters; the limit is ${LIMITS.sourceChars}`,
    );
    return { program: null, diagnostics: diagnostics.items };
  }
  const initial = compileDirect(source);
  if (!initial.hasErrors && initial.program !== null) {
    return { program: initial.program, diagnostics: initial.diagnostics };
  }
  const repaired = repairMalformedObjectKeyQuotes(source);
  if (repaired !== null) {
    const recovered = compileDirect(repaired);
    if (!recovered.hasErrors && recovered.program !== null) {
      return { program: recovered.program, diagnostics: recovered.diagnostics };
    }
  }
  return { program: initial.program, diagnostics: initial.diagnostics };
}

/** One diagnostic per line: `3:5 error: message`. */
export function formatDiagnostics(diagnostics: readonly Diagnostic[]): string {
  return diagnostics.map((d) => `${d.line}:${d.column} ${d.severity}: ${d.message}`).join("\n");
}
