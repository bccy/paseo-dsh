import { parseInline } from "../diagram/markdown";
import { asRecord, isNode, text } from "./values";

/**
 * Column widths proportional to content.
 * Each column's grow weight is the average length of its cell text (longest line per cell; the first column,
 * usually row labels, uses its longest cell), never less than the header's longest word, clamped so no column grows more than 3x the narrowest one. Every column keeps a minimum
 * width; when the table is wider than its container it still scrolls horizontally.
 * (Average rather than longest: one long cell would otherwise starve every other column.)
 */
export const COL_MIN = 96;
const COL_RATIO_MAX = 3;
const HALF_CHAR_PX = 7;
const CELL_CHROME_PX = 22;
const COMPACT_COL_MIN = 72;
const DESKTOP_COL_MIN = 80;
const COMPACT_COL_MAX = 216;
const COMPACT_FIRST_COL_MAX = 148;
const DESKTOP_COL_MAX = 340;
const SHORT_COL_MAX_UNITS = 22;

/** Estimates visual text width in half-width character units (CJK/full-width/emoji count as 2). */
export function visualTextWidth(value: string): number {
  let width = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    width += cp > 0x2e7f ? 2 : 1;
  }
  return width;
}

function visibleMaxLineLength(value: string): number {
  let max = 0;
  let current = 0;
  for (const span of parseInline(value)) {
    const lines = span.text.split("\n");
    current += visualTextWidth(lines[0]!);
    for (let i = 1; i < lines.length; i += 1) {
      if (current > max) max = current;
      current = visualTextWidth(lines[i]!);
    }
  }
  return Math.max(max, current);
}
function nodeVisualLength(node: { readonly type: string; readonly props: Readonly<Record<string, unknown>> }): number {
  if (node.type === "Badge") {
    const label = text(node.props.text as never).trim();
    if (label) return Math.max(8, visualTextWidth(label) + 4);
  }
  return 8;
}
function partLength(value: unknown): number {
  if (isNode(value)) return nodeVisualLength(value);
  return visibleMaxLineLength(text(value as never));
}
function cellLength(value: unknown): number {
  if (Array.isArray(value)) {
    let total = 0;
    for (const part of value) {
      const len = partLength(part);
      if (len > 0) {
        if (total > 0) total += 1;
        total += len;
      }
    }
    return Math.max(total, 1);
  }
  return Math.max(partLength(value), 1);
}
function measureColumns(columns: string[], rows: readonly unknown[]): {
  readonly headerWord: number;
  readonly headerFull: number;
  readonly mean: number;
  readonly max: number;
  readonly hasRows: boolean;
}[] {
  return columns.map((col, i) => {
    const lengths: number[] = [];
    for (const row of rows) {
      const rec = asRecord(row as never);
      const cell = Array.isArray(row) ? row[i] : rec ? rec[col] : i === 0 ? row : undefined;
      lengths.push(cell === undefined || cell === null ? 0 : cellLength(cell));
    }
    const mean = lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 0;
    const max = lengths.length ? Math.max(...lengths) : 0;
    const headerWord = Math.max(0, ...col.split(/\s+/).map((w) => visualTextWidth(w)));
    const headerFull = visualTextWidth(col.trim());
    return { headerWord, headerFull, mean, max, hasRows: lengths.length > 0 };
  });
}
export function columnWeights(columns: string[], rows: readonly unknown[]): number[] {
  const metrics = measureColumns(columns, rows);
  if (metrics.length === 0) return [];
  const raw = metrics.map((m, i) => {
    // The first column usually names the row: size it by its longest cell so labels stay on one line.
    const body = i === 0 && m.hasRows ? m.max : m.mean;
    // Headers may wrap, so only their longest word sets a floor (a long header over short values stays narrow).
    return Math.max(4, m.headerWord, body);
  });
  const floor = Math.min(...raw);
  return raw.map((w) => Math.min(w, floor * COL_RATIO_MAX));
}

export interface TableLayout {
  readonly tableWidth: number;
  readonly widths: readonly number[];
  readonly minWidths: readonly number[];
  readonly overflow: boolean;
}

/**
 * Computes content-aware pixel column widths and total table width.
 * Short columns stay compact instead of wasting 96px, short paths/labels keep
 * single-line room, and long prose columns expand up to a readable cap and
 * scroll horizontally when needed instead of crushing all columns to equal 96px.
 */
export function resolveTableLayout(
  columns: string[],
  rows: readonly unknown[],
  boxWidth: number,
  options?: { readonly compact?: boolean },
): TableLayout {
  if (columns.length === 0) {
    return { tableWidth: boxWidth > 0 ? boxWidth : 0, widths: [], minWidths: [], overflow: false };
  }
  const compact = options?.compact === true;
  const metrics = measureColumns(columns, rows);
  const colMin = compact ? COMPACT_COL_MIN : DESKTOP_COL_MIN;
  const colMax = compact ? COMPACT_COL_MAX : DESKTOP_COL_MAX;
  const hasWideLaterColumn =
    columns.length >= 3 && metrics.slice(1).some((m) => m.max > SHORT_COL_MAX_UNITS + 2);

  const desired = metrics.map((m, i) => {
    const bodyUnits = !m.hasRows
      ? 0
      : m.max <= SHORT_COL_MAX_UNITS
        ? m.max
        : Math.max(m.mean, Math.min(m.max, 26));
    const headerUnits = Math.min(Math.max(m.headerWord, m.headerFull), 18);
    const units = Math.max(4, headerUnits, bodyUnits);
    const cap = compact && i === 0 && hasWideLaterColumn ? COMPACT_FIRST_COL_MAX : colMax;
    const px = Math.ceil(units * HALF_CHAR_PX) + CELL_CHROME_PX;
    return Math.max(colMin, Math.min(cap, px));
  });

  if (boxWidth <= 0) {
    return { tableWidth: 0, widths: [], minWidths: desired, overflow: false };
  }

  const innerBox = Math.max(0, Math.floor(boxWidth) - 2);
  const desiredSum = desired.reduce((a, b) => a + b, 0);

  if (desiredSum > innerBox) {
    const tableWidth = desiredSum + 2;
    return {
      tableWidth,
      widths: desired,
      minWidths: desired,
      overflow: tableWidth > boxWidth + 1,
    };
  }

  // Fits within the viewport: distribute spare room proportionally to desired widths.
  const spare = innerBox - desiredSum;
  const safeSum = desiredSum || 1;
  const widths = desired.map((w) => w + Math.floor((spare * w) / safeSum));
  let remainder = innerBox - widths.reduce((a, b) => a + b, 0);
  if (remainder > 0) {
    let widestIdx = 0;
    for (let i = 1; i < widths.length; i += 1) {
      if (widths[i]! > widths[widestIdx]!) widestIdx = i;
    }
    widths[widestIdx] = widths[widestIdx]! + remainder;
    remainder = 0;
  }
  return {
    tableWidth: boxWidth,
    widths,
    minWidths: desired,
    overflow: false,
  };
}

/** Pixel widths from weights: proportional share of `total`, never below COL_MIN (columns under the minimum are fixed and the rest re-shared). */
export function columnWidths(weights: number[], total: number): number[] {
  const widths = weights.map(() => 0);
  let free = weights.map((_, i) => i);
  let room = total;
  for (let guard = 0; guard < weights.length + 1; guard++) {
    const sum = free.reduce((a, i) => a + weights[i]!, 0) || 1;
    const small = free.filter((i) => (room * weights[i]!) / sum < COL_MIN);
    if (small.length === 0) {
      for (const i of free) widths[i] = (room * weights[i]!) / sum;
      break;
    }
    for (const i of small) widths[i] = COL_MIN;
    room -= small.length * COL_MIN;
    free = free.filter((i) => !small.includes(i));
    if (free.length === 0) break;
  }
  return widths.map((w) => Math.floor(w));
}
