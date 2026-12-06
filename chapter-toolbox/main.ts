import type {
  ChapterInfo,
  ChapterKind,
  Corner,
  MediaInfo,
  PanelItem,
  PanelView,
  PlayerContext,
  PluginDefinition,
  ProgramInfo,
} from "./marin-plugin";

interface Settings {
  skip_seconds: number;
  default_kind: ChapterKind;
  hud_corner: Corner;
}

interface StoredMarker {
  startMs: number;
  kind: ChapterKind;
  title: string | null;
}

interface MediaRecord {
  version: 1;
  identity: string;
  label: string | null;
  updatedAt: string;
  markers: StoredMarker[];
}

interface CurrentPointer {
  identity: string;
  label: string | null;
}

const KINDS: readonly ChapterKind[] = ["main", "commercial", "marker"];
const CORNERS: readonly Corner[] = ["top-left", "top-right", "bottom-left", "bottom-right"];
const KIND_LABEL: Record<ChapterKind, string> = { main: "本編", commercial: "CM", marker: "マーカー" };
const KIND_COLOR: Record<ChapterKind, number> = {
  main: 0x3db2ffff,
  commercial: 0xffa23dff,
  marker: 0x7ddc6fff,
};

const RECORD_PREFIX = "m-";
const POINTER_KEY = "current";
const MAX_MARKERS = 500;
// Markers of the same kind closer than this are treated as one marker.
const MERGE_WINDOW_MS = 500;

let settings: Settings = { skip_seconds: 85, default_kind: "marker", hud_corner: "bottom-left" };

const recordCache = new Map<string, MediaRecord | null>();
let pointerCache: CurrentPointer | null | undefined;

function readSettings(raw: Partial<Settings> | null | undefined): Settings {
  const r = raw ?? {};
  const skip =
    typeof r.skip_seconds === "number" && Number.isFinite(r.skip_seconds)
      ? Math.min(300, Math.max(5, Math.round(r.skip_seconds)))
      : 85;
  return {
    skip_seconds: skip,
    default_kind: KINDS.includes(r.default_kind as ChapterKind) ? (r.default_kind as ChapterKind) : "marker",
    hud_corner: CORNERS.includes(r.hud_corner as Corner) ? (r.hud_corner as Corner) : "bottom-left",
  };
}

// ---------- formatting ----------

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** `H:MM:SS` or `MM:SS` for display. */
function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** `HH:MM:SS.mmm` as used by OGM chapter files. */
function formatOgmTime(ms: number): string {
  const v = Math.max(0, Math.round(ms));
  const h = Math.floor(v / 3_600_000);
  const m = Math.floor((v % 3_600_000) / 60_000);
  const s = Math.floor((v % 60_000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(v % 1000, 3)}`;
}

function chapterName(c: ChapterInfo): string {
  const t = c.title?.trim();
  return t ? t : KIND_LABEL[c.kind] ?? c.kind;
}

function safeFileName(label: string | null): string {
  const base = (label ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  const stem = Array.from(base || "chapters").slice(0, 200).join("");
  return `${stem}.chapters.txt`;
}

// ---------- media identity and storage ----------

function programIdentity(p: ProgramInfo | null | undefined): string | null {
  if (!p) return null;
  if (p.serviceId != null && p.eventId != null) {
    return `ev:${p.networkId ?? ""}:${p.serviceId}:${p.eventId}:${p.startAt ?? ""}`;
  }
  if (p.name) return `nm:${p.name}:${p.startAt ?? ""}`;
  return null;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** 64-bit FNV-1a over UTF-8 bytes, as 16 hex characters (two 32-bit lanes). */
function hashKey(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let a = 0x811c9dc5;
  let b = 0x84222325;
  for (const byte of bytes) {
    a = Math.imul(a ^ byte, 0x01000193) >>> 0;
    b = Math.imul(b ^ byte, 0x01000193 ^ 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

function storageKey(identity: string): string {
  return RECORD_PREFIX + hashKey(identity);
}

function readPointer(): CurrentPointer | null {
  if (pointerCache === undefined) {
    const p = marin.storage.getJson<CurrentPointer>(POINTER_KEY);
    pointerCache = p && typeof p.identity === "string" ? p : null;
  }
  return pointerCache;
}

function writePointer(p: CurrentPointer): void {
  const prev = readPointer();
  if (prev && prev.identity === p.identity && prev.label === p.label) return;
  marin.storage.setJson(POINTER_KEY, p);
  pointerCache = p;
}

/**
 * Resolves which stored record the player is showing.
 * Prefers the EPG program (available in every world); falls back to the media
 * last announced through the chapter provider because `PlayerContext` carries no source path.
 */
function resolveFromContext(ctx: PlayerContext): CurrentPointer {
  const id = programIdentity(ctx.program);
  if (id) return { identity: id, label: ctx.enrichment?.work ?? ctx.program?.name ?? null };
  return readPointer() ?? { identity: "unknown", label: null };
}

function resolveFromMedia(media: MediaInfo): CurrentPointer {
  const label = media.program?.name ?? media.title ?? (media.source ? basename(media.source) : null);
  const id =
    programIdentity(media.program) ??
    (media.source ? `src:${media.source}` : null) ??
    (media.title ? `ti:${media.title}` : null) ??
    "unknown";
  return { identity: id, label };
}

function isMarker(v: unknown): v is StoredMarker {
  if (!v || typeof v !== "object") return false;
  const m = v as Record<string, unknown>;
  return (
    typeof m.startMs === "number" &&
    Number.isFinite(m.startMs) &&
    m.startMs >= 0 &&
    KINDS.includes(m.kind as ChapterKind)
  );
}

function loadRecord(identity: string): MediaRecord | null {
  const key = storageKey(identity);
  if (recordCache.has(key)) return recordCache.get(key) ?? null;
  const raw = marin.storage.getJson<MediaRecord>(key);
  const rec =
    raw && raw.identity === identity && Array.isArray(raw.markers)
      ? { ...raw, markers: raw.markers.filter(isMarker) }
      : null;
  recordCache.set(key, rec);
  return rec;
}

function saveRecord(rec: MediaRecord): void {
  const key = storageKey(rec.identity);
  rec.markers.sort((x, y) => x.startMs - y.startMs);
  rec.updatedAt = new Date().toISOString();
  marin.storage.setJson(key, rec);
  recordCache.set(key, rec);
}

function deleteRecord(identity: string): number {
  const key = storageKey(identity);
  const count = loadRecord(identity)?.markers.length ?? 0;
  marin.storage.delete(key);
  recordCache.set(key, null);
  return count;
}

function storedMarkers(identity: string): StoredMarker[] {
  return loadRecord(identity)?.markers ?? [];
}

/** Adds a marker, or renames an existing one of the same kind within `MERGE_WINDOW_MS`. */
function addMarker(target: CurrentPointer, marker: StoredMarker, defaultTitle: string): StoredMarker {
  const rec: MediaRecord = loadRecord(target.identity) ?? {
    version: 1,
    identity: target.identity,
    label: target.label,
    updatedAt: "",
    markers: [],
  };
  if (target.label) rec.label = target.label;
  const near = rec.markers.find(
    (m) => m.kind === marker.kind && Math.abs(m.startMs - marker.startMs) < MERGE_WINDOW_MS,
  );
  if (near) {
    near.title = marker.title ?? near.title ?? defaultTitle;
  } else {
    marker.title = marker.title ?? defaultTitle;
    if (rec.markers.length >= MAX_MARKERS) {
      throw new Error(`1 メディアあたりのマーカー上限（${MAX_MARKERS} 件）に達しています`);
    }
    rec.markers.push(marker);
  }
  saveRecord(rec);
  return near ?? marker;
}

// ---------- chapter lists ----------

function toChapters(markers: readonly StoredMarker[], durationMs: number | null): ChapterInfo[] {
  const sorted = [...markers].sort((x, y) => x.startMs - y.startMs);
  return sorted.map((m, i) => ({
    startMs: m.startMs,
    endMs: i + 1 < sorted.length ? sorted[i + 1].startMs : durationMs ?? null,
    kind: m.kind,
    title: m.title ?? KIND_LABEL[m.kind],
  }));
}

interface ListedChapter extends ChapterInfo {
  stored: boolean;
}

/**
 * Chapters from all providers (`ctx.chapters`) plus this plugin's stored markers.
 * `ctx.chapters` lags behind a write until the host re-runs the providers.
 */
function mergedChapters(ctx: PlayerContext, identity: string): ListedChapter[] {
  const own = toChapters(storedMarkers(identity), ctx.playback.durationMs);
  const ownKeys = new Set(own.map((c) => `${c.startMs}|${c.kind}|${chapterName(c)}`));
  const byKey = new Map<string, ListedChapter>();
  for (const c of ctx.chapters ?? []) {
    const k = `${c.startMs}|${c.kind}|${chapterName(c)}`;
    byKey.set(k, { ...c, stored: ownKeys.has(k) });
  }
  for (const c of own) {
    const k = `${c.startMs}|${c.kind}|${chapterName(c)}`;
    if (!byKey.has(k)) byKey.set(k, { ...c, stored: true });
  }
  return [...byKey.values()].sort((x, y) => x.startMs - y.startMs);
}

function activeIndex(chapters: readonly ChapterInfo[], positionMs: number | null): number {
  if (positionMs == null) return -1;
  for (let i = chapters.length - 1; i >= 0; i--) {
    const c = chapters[i];
    if (c.startMs > positionMs) continue;
    if (c.endMs != null && positionMs >= c.endMs) return -1;
    return i;
  }
  return -1;
}

function buildOgm(chapters: readonly ChapterInfo[]): string {
  const width = chapters.length > 99 ? 3 : 2;
  const lines: string[] = [];
  chapters.forEach((c, i) => {
    const n = pad(i + 1, width);
    lines.push(`CHAPTER${n}=${formatOgmTime(c.startMs)}`);
    lines.push(`CHAPTER${n}NAME=${chapterName(c).replace(/[\r\n]+/g, " ")}`);
  });
  return lines.join("\n") + "\n";
}

// ---------- actions ----------

function markHere(ctx: PlayerContext, kind: ChapterKind, title: string | null): void {
  const pos = ctx.playback.positionMs;
  if (pos == null || !Number.isFinite(pos)) {
    marin.ui.notify("再生位置が取得できないためマーカーを追加できません", "warn");
    return;
  }
  const target = resolveFromContext(ctx);
  const startMs = Math.max(0, Math.round(pos));
  const count = storedMarkers(target.identity).filter((m) => m.kind === "marker").length;
  const defaultTitle = kind === "marker" ? `マーカー ${count + 1}` : KIND_LABEL[kind];
  const saved = addMarker(target, { startMs, kind, title }, defaultTitle);
  marin.player.refreshChapters();
  marin.ui.notify(`${formatClock(startMs)} に「${saved.title ?? KIND_LABEL[kind]}」を追加しました`);
}

function skipOp(): void {
  marin.player.seekRelativeMs(settings.skip_seconds * 1000);
  marin.ui.notify(`${settings.skip_seconds} 秒スキップしました`);
}

function exportOgm(ctx: PlayerContext): void {
  const target = resolveFromContext(ctx);
  const chapters = mergedChapters(ctx, target.identity);
  if (chapters.length === 0) {
    marin.ui.notify("書き出すチャプターがありません", "warn");
    return;
  }
  const label = target.label ?? loadRecord(target.identity)?.label ?? null;
  marin.ui.saveFile({
    suggestedName: safeFileName(label),
    content: buildOgm(chapters),
    mime: "text/plain",
  });
}

function clearMarkers(ctx: PlayerContext): void {
  const target = resolveFromContext(ctx);
  const removed = deleteRecord(target.identity);
  marin.player.refreshChapters();
  marin.ui.notify(removed > 0 ? `手動チャプター ${removed} 件を削除しました` : "削除する手動チャプターはありません");
}

function payloadStartMs(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const v = (payload as { startMs?: unknown }).startMs;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function payloadValue(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const v = (payload as { value?: unknown }).value;
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : Array.from(t).slice(0, 100).join("");
}

// ---------- panel ----------

function renderPanel(ctx: PlayerContext): PanelView {
  const target = resolveFromContext(ctx);
  const chapters = mergedChapters(ctx, target.identity);
  const pos = ctx.playback.positionMs;
  const dur = ctx.playback.durationMs;
  const active = activeIndex(chapters, pos);
  const storedCount = chapters.filter((c) => c.stored).length;

  const items: PanelItem[] = chapters.map((c, i) => ({
    title: `${formatClock(c.startMs)}  ${chapterName(c)}`,
    subtitle: `${KIND_LABEL[c.kind] ?? c.kind}${c.stored ? " ・手動" : ""}`,
    badge: i === active ? "再生中" : null,
    action: { id: "seek", payload: { startMs: c.startMs } },
  }));

  const rows = [
    { label: "対象", value: target.label ?? "（番組情報なし）" },
    { label: "再生位置", value: pos != null ? formatClock(pos) : "-" },
    { label: "現在のチャプター", value: active >= 0 ? chapterName(chapters[active]) : "-" },
    { label: "保存済みメディア", value: `${marin.storage.list(RECORD_PREFIX).length} 件` },
  ];

  return {
    title: "チャプター",
    badges: [
      { text: `${chapters.length} 件` },
      ...(storedCount > 0 ? [{ text: `手動 ${storedCount}`, accentRgba: KIND_COLOR.marker }] : []),
    ],
    progress:
      pos != null && dur != null && dur > 0
        ? { value: Math.min(1, Math.max(0, pos / dur)), label: `${formatClock(pos)} / ${formatClock(dur)}` }
        : null,
    rows,
    inputs: [
      {
        id: "marker-name",
        label: "名前付きマーカー",
        placeholder: "例: Aパート",
        submitLabel: "現在位置に追加",
        actionId: "add-named-marker",
      },
    ],
    items,
    body: chapters.length === 0 ? "チャプターはありません。名前を入力して現在位置に追加できます。" : null,
    actions: [
      { id: "skip-op", label: `${settings.skip_seconds} 秒スキップ`, primary: true },
      { id: "mark-cm-start", label: "CM 開始" },
      { id: "mark-cm-end", label: "CM 終了" },
      { id: "export-ogm", label: "OGM 書き出し" },
      { id: "clear-markers", label: "手動チャプターを全削除" },
    ],
  };
}

function handlePanelAction(actionId: string, payload: unknown, ctx: PlayerContext): void {
  switch (actionId) {
    case "add-named-marker": {
      const name = payloadValue(payload);
      if (!name) {
        marin.ui.notify("マーカー名を入力してください", "warn");
        return;
      }
      markHere(ctx, settings.default_kind, name);
      return;
    }
    case "seek": {
      const startMs = payloadStartMs(payload);
      if (startMs == null) throw new Error("seek: payload.startMs が不正です");
      marin.player.seekMs(startMs);
      return;
    }
    case "skip-op":
      skipOp();
      return;
    case "mark-cm-start":
      markHere(ctx, "commercial", null);
      return;
    case "mark-cm-end":
      markHere(ctx, "main", null);
      return;
    case "export-ogm":
      exportOgm(ctx);
      return;
    case "clear-markers":
      clearMarkers(ctx);
      return;
    default:
      marin.log("warn", "unknown panel action", actionId);
  }
}

const plugin: PluginDefinition<Partial<Settings>> = {
  configure(raw) {
    settings = readSettings(raw);
    recordCache.clear();
    pointerCache = undefined;
  },
  chapters: {
    markers: {
      provide(media) {
        const target = resolveFromMedia(media);
        writePointer(target);
        return toChapters(storedMarkers(target.identity), media.durationMs);
      },
    },
  },
  panels: {
    panel: {
      render: renderPanel,
      onAction: handlePanelAction,
    },
  },
  overlays: {
    hud: {
      render(ctx) {
        const target = resolveFromContext(ctx);
        const chapters = mergedChapters(ctx, target.identity);
        const i = activeIndex(chapters, ctx.playback.positionMs);
        if (i < 0) return [];
        const c = chapters[i];
        return [
          {
            corner: settings.hud_corner,
            text: chapterName(c),
            subtext: `${formatClock(c.startMs)} ・ ${i + 1}/${chapters.length}`,
            accentRgba: KIND_COLOR[c.kind] ?? null,
          },
        ];
      },
    },
  },
  commands: {
    "skip-op": { run: () => skipOp() },
    "add-marker": { run: (ctx) => markHere(ctx, settings.default_kind, null) },
    "mark-cm-start": { run: (ctx) => markHere(ctx, "commercial", null) },
    "mark-cm-end": { run: (ctx) => markHere(ctx, "main", null) },
  },
};

export default plugin;
