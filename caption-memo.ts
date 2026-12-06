/* @marin-plugin
api_version = 1
id = "day.howamun.caption-memo"
name = "字幕メモ＆SRT書き出し"
version = "0.1.0"
app_min_version = "0.1.0"
description = "ARIB字幕の履歴記録・キーワード検出・コピー・SRT書き出しを行います"
author = "howamun-day"
license = "MIT"
repository = "https://github.com/howamun-day/marin-plugins"

[permissions]
storage = true
program = true
clipboard = true
notify = true
export = true

[settings_schema]
type = "object"
additionalProperties = false

[settings_schema.properties.keywords]
type = "array"
title = "監視キーワード"
default = []
items = { type = "string" }

[settings_schema.properties.max_entries]
type = "integer"
title = "最大保持件数"
default = 200
minimum = 10
maximum = 2000

[settings_schema.properties.export_header]
type = "string"
format = "textarea"
title = "テキスト書き出しヘッダ"
default = ""

[[extension]]
id = "capture"
world = "hook"
label = "字幕履歴を記録"
events = ["caption", "program-changed"]

[[extension]]
id = "log"
world = "panel"
label = "字幕ログパネル"

[[extension]]
id = "alert"
world = "overlay"
label = "キーワード検出バッジ"

[[extension]]
id = "copy-latest"
world = "command"
label = "直近の字幕をコピー"
*/

type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
type PlaybackMode = "idle" | "live" | "file" | "recorded";
type NotifyLevel = "info" | "warn" | "error";

interface ProgramInfo {
  name: string | null;
  service: string | null;
  broadcastTime: string | null;
  description: string | null;
  extended: Record<string, string>;
  genres: string[];
  startAt: string | null;
  durationMs: number | null;
  serviceId: number | null;
  networkId: number | null;
  eventId: number | null;
  channelType: string | null;
}

interface PlaybackState {
  mode: PlaybackMode;
  paused: boolean;
  positionMs: number | null;
  durationMs: number | null;
  serviceItemId: number | null;
  recording: boolean;
}

interface PlayerContext {
  extensionId: string;
  program: ProgramInfo | null;
  nextProgram: ProgramInfo | null;
  playback: PlaybackState;
  captionText: string | null;
}

interface OverlayItem {
  corner: Corner;
  text: string;
  subtext?: string | null;
  accentRgba?: number | null;
}

interface PanelBadge {
  text: string;
  accentRgba?: number | null;
}

interface PanelRow {
  label: string;
  value: string;
}

interface PanelInput {
  id: string;
  label?: string | null;
  placeholder?: string | null;
  initialValue?: string | null;
  submitLabel?: string | null;
  actionId: string;
}

interface PanelInputPayload {
  id: string;
  value: string;
}

interface PanelItem {
  title: string;
  subtitle?: string | null;
  badge?: string | null;
  action?: { id: string; payload?: unknown } | null;
}

interface PanelAction {
  id: string;
  label: string;
  primary?: boolean;
  payload?: unknown;
}

interface PanelView {
  title: string;
  badges?: PanelBadge[];
  rows?: PanelRow[];
  inputs?: PanelInput[];
  items?: PanelItem[];
  body?: string | null;
  actions?: PanelAction[];
}

type PluginEvent =
  | { type: "caption"; text: string }
  | { type: "program-changed"; program: ProgramInfo | null };

interface CaptionMemoSettings {
  keywords: string[];
  max_entries: number;
  export_header: string;
}

interface CaptionEntry {
  text: string;
  positionMs: number | null;
  timestampMs: number;
  program: string | null;
}

interface KeywordHit {
  keyword: string;
  text: string;
  timestampMs: number;
  program: string | null;
}

declare const TextEncoder: {
  new (): { encode(input: string): Uint8Array };
};

declare const marin: {
  storage: {
    getText(key: string): string | null;
    getJson<T = unknown>(key: string): T | null;
    set(key: string, value: string): void;
    setJson(key: string, value: unknown): void;
    delete(key: string): boolean;
  };
  ui: {
    notify(message: string, level?: NotifyLevel): void;
    saveFile(opts: { suggestedName: string; content: string; mime?: string | null }): void;
  };
  clipboard: {
    writeText(value: string): void;
  };
};

const ENTRIES_KEY = "caption-entries";
const HIT_KEY = "last-keyword-hit";
const FILTER_KEY = "caption-filter";
const PROGRAM_MARKER_KEY = "last-program-name";
const ALERT_TTL_MS = 20_000;
const MAX_STORAGE_BYTES = 950_000;
const MAX_PANEL_ITEMS = 20;

let settings: CaptionMemoSettings = {
  keywords: [],
  max_entries: 200,
  export_header: "",
};

function configure(raw: Partial<CaptionMemoSettings>): void {
  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : [];
  const maxEntries =
    typeof raw.max_entries === "number" && Number.isFinite(raw.max_entries)
      ? Math.max(10, Math.min(2000, Math.trunc(raw.max_entries)))
      : 200;
  const exportHeader = typeof raw.export_header === "string" ? raw.export_header : "";

  settings = {
    keywords,
    max_entries: maxEntries,
    export_header: exportHeader,
  };
}

function normalizeCaptionText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function isCaptionEntry(value: unknown): value is CaptionEntry {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.text === "string" &&
    (typeof record.positionMs === "number" || record.positionMs === null) &&
    typeof record.timestampMs === "number" &&
    (typeof record.program === "string" || record.program === null)
  );
}

function loadEntries(): CaptionEntry[] {
  const stored = marin.storage.getJson<unknown>(ENTRIES_KEY);
  if (!Array.isArray(stored)) return [];
  return stored.filter(isCaptionEntry);
}

function saveEntries(entries: CaptionEntry[]): void {
  let trimmed = entries.slice(-settings.max_entries);
  const encoder = new TextEncoder();
  let serialized = JSON.stringify(trimmed);
  while (trimmed.length > 1 && encoder.encode(serialized).byteLength > MAX_STORAGE_BYTES) {
    trimmed = trimmed.slice(Math.max(1, Math.floor(trimmed.length * 0.2)));
    serialized = JSON.stringify(trimmed);
  }
  marin.storage.set(ENTRIES_KEY, serialized);
}

function loadFilter(): string {
  return marin.storage.getText(FILTER_KEY) ?? "";
}

function saveFilter(query: string): void {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    marin.storage.delete(FILTER_KEY);
  } else {
    marin.storage.set(FILTER_KEY, trimmed);
  }
}

function findMatchedKeyword(text: string): string | null {
  if (settings.keywords.length === 0) return null;
  const lower = text.toLowerCase();
  for (const kw of settings.keywords) {
    if (lower.includes(kw.toLowerCase())) {
      return kw;
    }
  }
  return null;
}

function loadRecentKeywordHit(nowMs: number): KeywordHit | null {
  const raw = marin.storage.getJson<KeywordHit>(HIT_KEY);
  if (
    !raw ||
    typeof raw.keyword !== "string" ||
    typeof raw.text !== "string" ||
    typeof raw.timestampMs !== "number"
  ) {
    return null;
  }
  if (nowMs - raw.timestampMs > ALERT_TTL_MS) {
    return null;
  }
  return raw;
}

function formatPositionLabel(entry: CaptionEntry): string {
  if (entry.positionMs !== null && entry.positionMs >= 0) {
    const totalSec = Math.floor(entry.positionMs / 1000);
    const hh = Math.floor(totalSec / 3600);
    const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
    const ss = String(totalSec % 60).padStart(2, "0");
    return hh > 0 ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
  }
  const jstMs = entry.timestampMs + 9 * 3600 * 1000;
  const d = new Date(jstMs);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(minutes).padStart(2, "0")}:` +
    `${String(seconds).padStart(2, "0")},` +
    `${String(millis).padStart(3, "0")}`
  );
}

function buildSrt(entries: CaptionEntry[]): string {
  if (entries.length === 0) return "";
  const baseTimestampMs = entries[0].timestampMs;
  const startTimes = entries.map((entry, idx) => {
    if (entry.positionMs !== null && entry.positionMs >= 0) {
      return entry.positionMs;
    }
    const rel = Math.max(0, entry.timestampMs - baseTimestampMs);
    return rel === 0 && idx > 0 ? idx * 3000 : rel;
  });

  const blocks: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const startMs = startTimes[i];
    let endMs = startMs + 3000;
    if (i + 1 < startTimes.length && startTimes[i + 1] > startMs) {
      endMs = Math.min(startMs + 5000, startTimes[i + 1]);
    }
    if (endMs <= startMs) {
      endMs = startMs + 2000;
    }
    blocks.push(
      `${i + 1}\n${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}\n${entries[i].text}`,
    );
  }
  return `${blocks.join("\n\n")}\n`;
}

function buildPlainText(entries: CaptionEntry[]): string {
  const lines: string[] = [];
  const header = settings.export_header.trim();
  if (header.length > 0) {
    lines.push(header, "");
  }
  let lastProgram: string | null = null;
  for (const entry of entries) {
    if (entry.program && entry.program !== lastProgram) {
      lines.push(`# ${entry.program}`);
      lastProgram = entry.program;
    }
    lines.push(`[${formatPositionLabel(entry)}] ${entry.text.replace(/\n/g, " / ")}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function sanitizeFilenamePart(raw: string | null | undefined): string {
  if (!raw) return "captions";
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = raw[i];
    if (code < 0x20 || '\\/:*?"<>|'.includes(ch)) {
      out += "_";
    } else {
      out += ch;
    }
  }
  const cleaned = out
    .replace(/\s+/g, "_")
    .slice(0, 60)
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "captions";
}

function effectiveEntriesForExport(ctx: PlayerContext): CaptionEntry[] {
  const entries = loadEntries();
  if (entries.length > 0) return entries;
  const fallback = ctx.captionText ? normalizeCaptionText(ctx.captionText) : "";
  if (fallback.length > 0) {
    return [
      {
        text: fallback,
        positionMs: ctx.playback.positionMs,
        timestampMs: Date.now(),
        program: ctx.program?.name ?? null,
      },
    ];
  }
  return [];
}

function onCaptureEvent(event: PluginEvent, ctx: PlayerContext): void {
  if (event.type === "program-changed") {
    const nextProgramName = event.program?.name?.trim() || null;
    if (nextProgramName) {
      marin.storage.set(PROGRAM_MARKER_KEY, nextProgramName);
    } else {
      marin.storage.delete(PROGRAM_MARKER_KEY);
    }
    return;
  }

  if (event.type === "caption") {
    const text = normalizeCaptionText(event.text);
    if (text.length === 0) return;

    const entries = loadEntries();
    const program = ctx.program?.name ?? marin.storage.getText(PROGRAM_MARKER_KEY) ?? null;
    const last = entries.length > 0 ? entries[entries.length - 1] : null;
    if (last && last.text === text && last.program === program) {
      return;
    }

    const nowMs = Date.now();
    const entry: CaptionEntry = {
      text,
      positionMs: ctx.playback.positionMs,
      timestampMs: nowMs,
      program,
    };
    entries.push(entry);
    saveEntries(entries);

    const matchedKeyword = findMatchedKeyword(text);
    if (matchedKeyword) {
      const hit: KeywordHit = {
        keyword: matchedKeyword,
        text,
        timestampMs: nowMs,
        program,
      };
      marin.storage.setJson(HIT_KEY, hit);
      marin.ui.notify(`キーワード「${matchedKeyword}」を検出: ${text.replace(/\n/g, " ")}`);
    }
  }
}

function isInputPayload(payload: unknown): payload is PanelInputPayload {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "id" in payload &&
    "value" in payload &&
    typeof (payload as PanelInputPayload).value === "string"
  );
}

function renderLogPanel(ctx: PlayerContext): PanelView {
  const entries = loadEntries();
  const filter = loadFilter();
  const lowerFilter = filter.toLowerCase();

  const matched =
    lowerFilter.length > 0
      ? entries.filter(
          (entry) =>
            entry.text.toLowerCase().includes(lowerFilter) ||
            (entry.program?.toLowerCase().includes(lowerFilter) ?? false),
        )
      : entries;

  const recentReversed = matched.slice(-MAX_PANEL_ITEMS).reverse();
  const items: PanelItem[] = recentReversed.map((entry) => {
    const kw = findMatchedKeyword(entry.text);
    const subtitleParts = [formatPositionLabel(entry)];
    if (entry.program) subtitleParts.push(entry.program);
    return {
      title: entry.text.replace(/\n/g, " "),
      subtitle: subtitleParts.join(" · "),
      badge: kw ? `KW:${kw}` : null,
      action: {
        id: "copy-line",
        payload: { text: entry.text },
      },
    };
  });

  const badges: PanelBadge[] = [{ text: `${entries.length}件` }];
  if (filter.length > 0) {
    badges.push({ text: `絞込: ${matched.length}件`, accentRgba: 0x3db2ffff });
  }
  if (settings.keywords.length > 0) {
    badges.push({ text: `監視KW ${settings.keywords.length}`, accentRgba: 0xf59e0bff });
  }

  const rows: PanelRow[] = [
    { label: "番組", value: ctx.program?.name ?? marin.storage.getText(PROGRAM_MARKER_KEY) ?? "-" },
    { label: "保持上限", value: `${entries.length} / ${settings.max_entries}` },
  ];

  const actions: PanelAction[] = [
    { id: "export-srt", label: "SRT書き出し", primary: true },
    { id: "export-txt", label: "TXT書き出し" },
    { id: "copy-all", label: "全文コピー" },
    { id: "clear-log", label: "履歴を消去" },
  ];

  return {
    title: "字幕ログ",
    badges,
    rows,
    inputs: [
      {
        id: "filter",
        placeholder: "字幕を検索...",
        initialValue: filter.length > 0 ? filter : null,
        submitLabel: "絞込",
        actionId: "set-filter",
      },
    ],
    items,
    body: entries.length === 0 ? (ctx.captionText ?? "記録された字幕はまだありません。") : null,
    actions,
  };
}

function onLogPanelAction(actionId: string, payload: unknown, ctx: PlayerContext): void {
  if (actionId === "set-filter" && isInputPayload(payload)) {
    saveFilter(payload.value);
    return;
  }

  if (
    actionId === "copy-line" &&
    typeof payload === "object" &&
    payload !== null &&
    "text" in payload &&
    typeof (payload as { text: unknown }).text === "string"
  ) {
    const text = (payload as { text: string }).text;
    marin.clipboard.writeText(text);
    marin.ui.notify("字幕をコピーしました");
    return;
  }

  if (actionId === "export-srt") {
    const entries = effectiveEntriesForExport(ctx);
    const baseName = sanitizeFilenamePart(
      ctx.program?.name ?? entries[entries.length - 1]?.program,
    );
    marin.ui.saveFile({
      suggestedName: `${baseName}.srt`,
      content: buildSrt(entries),
      mime: "application/x-subrip",
    });
    marin.ui.notify(`SRTを書き出しました (${entries.length}件)`);
    return;
  }

  if (actionId === "export-txt") {
    const entries = effectiveEntriesForExport(ctx);
    const baseName = sanitizeFilenamePart(
      ctx.program?.name ?? entries[entries.length - 1]?.program,
    );
    marin.ui.saveFile({
      suggestedName: `${baseName}.txt`,
      content: buildPlainText(entries),
      mime: "text/plain;charset=utf-8",
    });
    marin.ui.notify(`テキストを書き出しました (${entries.length}件)`);
    return;
  }

  if (actionId === "copy-all") {
    const entries = effectiveEntriesForExport(ctx);
    if (entries.length === 0) {
      marin.ui.notify("コピーできる字幕がありません", "warn");
      return;
    }
    const filter = loadFilter().toLowerCase();
    const targets =
      filter.length > 0
        ? entries.filter((entry) => entry.text.toLowerCase().includes(filter))
        : entries;
    const content = targets.map((entry) => entry.text).join("\n");
    marin.clipboard.writeText(content);
    marin.ui.notify(`${targets.length}件の字幕をコピーしました`);
    return;
  }

  if (actionId === "clear-log") {
    marin.storage.delete(ENTRIES_KEY);
    marin.storage.delete(HIT_KEY);
    marin.ui.notify("字幕履歴を消去しました");
  }
}

function renderAlertOverlay(ctx: PlayerContext): OverlayItem[] {
  const liveCaption = ctx.captionText ? normalizeCaptionText(ctx.captionText) : "";
  if (liveCaption.length > 0) {
    const liveKw = findMatchedKeyword(liveCaption);
    if (liveKw) {
      return [
        {
          corner: "top-right",
          text: `キーワード検出: ${liveKw}`,
          subtext: liveCaption.replace(/\n/g, " "),
          accentRgba: 0xf59e0bff,
        },
      ];
    }
  }

  const recentHit = loadRecentKeywordHit(Date.now());
  if (!recentHit) return [];
  return [
    {
      corner: "top-right",
      text: `キーワード検出: ${recentHit.keyword}`,
      subtext: recentHit.text.replace(/\n/g, " "),
      accentRgba: 0xf59e0bff,
    },
  ];
}

function runCopyLatest(ctx: PlayerContext): void {
  const liveText = ctx.captionText ? normalizeCaptionText(ctx.captionText) : "";
  const entries = loadEntries();
  const latestText = liveText || (entries.length > 0 ? entries[entries.length - 1].text : "");

  if (latestText.length === 0) {
    marin.ui.notify("コピーできる字幕がありません", "warn");
    return;
  }

  marin.clipboard.writeText(latestText);
  marin.ui.notify(`直近の字幕をコピーしました: ${latestText.replace(/\n/g, " ")}`);
}

export default {
  configure,
  hooks: {
    capture: {
      onEvent: onCaptureEvent,
    },
  },
  panels: {
    log: {
      render: renderLogPanel,
      onAction: onLogPanelAction,
    },
  },
  overlays: {
    alert: {
      render: renderAlertOverlay,
    },
  },
  commands: {
    "copy-latest": {
      run: runCopyLatest,
    },
  },
};
