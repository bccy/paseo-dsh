import type { Diagnostic } from "./types";
import { defineClass } from "./define-class";

/** A 1-based source position. Tokens and AST nodes carry one. */
export interface Pos {
  readonly line: number;
  readonly column: number;
}

const MAX_DIAGNOSTICS = 20;

interface DiagnosticListFields {
  items: Diagnostic[];
  hasErrors: boolean;
  seen: Set<string>;
}

/** Collects up to 20 diagnostics, dropping exact duplicates. */
export const DiagnosticList = defineClass(
  function (this: DiagnosticListFields): void {
    this.items = [];
    this.hasErrors = false;
    this.seen = new Set<string>();
  },
  {
    report(pos: Pos, message: string, severity: Diagnostic["severity"] = "error"): void {
      if (severity === "error") this.hasErrors = true;
      const id = `${pos.line}:${pos.column}:${message}`;
      if (this.items.length >= MAX_DIAGNOSTICS || this.seen.has(id)) return;
      this.seen.add(id);
      this.items.push({ severity, line: pos.line, column: pos.column, message });
    },
  },
);
export type DiagnosticList = InstanceType<typeof DiagnosticList>;

const UNEXPECTED_CHAR_PREFIX = "unexpected character ";
const COLLAPSE_UNEXPECTED_CHAR_MIN = 4;

export interface DisplayDiagnosticsSummary {
  readonly visible: readonly Diagnostic[];
  readonly collapsedUnexpected: number;
  readonly likelyUnmatchedQuote: boolean;
}

/**
 * Collapses noisy per-character lexer cascades (typically caused by an
 * unmatched quote exposing non-ASCII text outside strings) while keeping the
 * first location and all non-cascade diagnostics intact.
 */
export function summarizeDisplayDiagnostics(
  diagnostics: readonly Diagnostic[],
): DisplayDiagnosticsSummary {
  let unexpectedCount = 0;
  for (const d of diagnostics) {
    if (d.message.startsWith(UNEXPECTED_CHAR_PREFIX)) unexpectedCount++;
  }
  if (unexpectedCount < COLLAPSE_UNEXPECTED_CHAR_MIN) {
    return {
      visible: diagnostics,
      collapsedUnexpected: 0,
      likelyUnmatchedQuote: false,
    };
  }
  const visible: Diagnostic[] = [];
  let keptUnexpected = false;
  for (const d of diagnostics) {
    if (d.message.startsWith(UNEXPECTED_CHAR_PREFIX)) {
      if (!keptUnexpected) {
        visible.push(d);
        keptUnexpected = true;
      }
      continue;
    }
    visible.push(d);
  }
  return {
    visible,
    collapsedUnexpected: unexpectedCount - 1,
    likelyUnmatchedQuote: true,
  };
}
