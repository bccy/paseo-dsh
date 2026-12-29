/** File-type badge and labels for the `File` card, chosen from the path's extension. */

export type FileKind =
  | "presentation"
  | "document"
  | "spreadsheet"
  | "pdf"
  | "markdown"
  | "image"
  | "audio"
  | "video"
  | "archive"
  | "code"
  | "text"
  | "other";

export interface FileBadge {
  readonly kind: FileKind;
  /** Letter or short tag drawn on the colored tile. */
  readonly glyph: string;
  /** Tile color; white text sits on it. */
  readonly color: string;
}

const KIND_BY_EXTENSION: Readonly<Record<string, FileKind>> = {
  ppt: "presentation", pptx: "presentation", key: "presentation", odp: "presentation",
  doc: "document", docx: "document", odt: "document", rtf: "document", pages: "document",
  xls: "spreadsheet", xlsx: "spreadsheet", ods: "spreadsheet", numbers: "spreadsheet", csv: "spreadsheet", tsv: "spreadsheet",
  pdf: "pdf",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", bmp: "image", heic: "image", avif: "image",
  mp3: "audio", wav: "audio", m4a: "audio", aac: "audio", ogg: "audio", flac: "audio", opus: "audio",
  mp4: "video", mov: "video", webm: "video", mkv: "video", avi: "video",
  zip: "archive", tar: "archive", gz: "archive", tgz: "archive", "7z": "archive", rar: "archive", xz: "archive",
  ts: "code", tsx: "code", js: "code", jsx: "code", mjs: "code", cjs: "code", py: "code", rs: "code", go: "code",
  java: "code", kt: "code", swift: "code", c: "code", h: "code", cpp: "code", cs: "code", rb: "code", php: "code",
  sh: "code", html: "code", css: "code", json: "code", yaml: "code", yml: "code", toml: "code", xml: "code", sql: "code",
  txt: "text", log: "text",
};

const BADGES: Readonly<Record<FileKind, { glyph: string; color: string }>> = {
  presentation: { glyph: "P", color: "#E8833A" },
  document: { glyph: "W", color: "#2F6FDB" },
  spreadsheet: { glyph: "X", color: "#1F9254" },
  pdf: { glyph: "PDF", color: "#D64545" },
  markdown: { glyph: "M", color: "#2BA6A6" },
  image: { glyph: "IMG", color: "#8B5CF6" },
  audio: { glyph: "♪", color: "#DB2777" },
  video: { glyph: "▶", color: "#7C3AED" },
  archive: { glyph: "ZIP", color: "#A16207" },
  code: { glyph: "</>", color: "#475569" },
  text: { glyph: "T", color: "#64748B" },
  other: { glyph: "F", color: "#6B7280" },
};

const LABELS: Readonly<Record<FileKind, { zh: string; en: string }>> = {
  presentation: { zh: "演示文稿", en: "Presentation" },
  document: { zh: "文档", en: "Document" },
  spreadsheet: { zh: "表格", en: "Spreadsheet" },
  pdf: { zh: "PDF 文档", en: "PDF" },
  markdown: { zh: "Markdown 文档", en: "Markdown" },
  image: { zh: "图片", en: "Image" },
  audio: { zh: "音频", en: "Audio" },
  video: { zh: "视频", en: "Video" },
  archive: { zh: "压缩包", en: "Archive" },
  code: { zh: "代码", en: "Code" },
  text: { zh: "文本", en: "Text" },
  other: { zh: "文件", en: "File" },
};

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  key: "application/vnd.apple.keynote",
  odp: "application/vnd.oasis.opendocument.presentation",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  rtf: "application/rtf",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  csv: "text/csv;charset=utf-8",
  tsv: "text/tab-separated-values;charset=utf-8",
  pdf: "application/pdf",
  md: "text/markdown;charset=utf-8",
  markdown: "text/markdown;charset=utf-8",
  mdx: "text/markdown;charset=utf-8",
  txt: "text/plain;charset=utf-8",
  log: "text/plain;charset=utf-8",
  json: "application/json;charset=utf-8",
  html: "text/html;charset=utf-8",
  css: "text/css;charset=utf-8",
  xml: "application/xml;charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
};

export function fileExtension(path: string): string {
  return /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
}

export function fileMimeType(path: string): string {
  return MIME_BY_EXTENSION[fileExtension(path)] ?? "application/octet-stream";
}

export function fileBaseName(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  const name = trimmed.split(/[/\\]/).pop();
  return name && name.length > 0 ? name : path;
}

export function fileBadge(path: string): FileBadge {
  const kind = KIND_BY_EXTENSION[fileExtension(path)] ?? "other";
  return { kind, ...BADGES[kind] };
}

export function fileKindLabel(kind: FileKind, isZh: boolean): string {
  return isZh ? LABELS[kind].zh : LABELS[kind].en;
}

/** `11.6KB` style: one decimal under 100, none above. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value < 100 ? 1 : 0;
  return `${value.toFixed(digits).replace(/\.0$/, "")}${units[unit]}`;
}
