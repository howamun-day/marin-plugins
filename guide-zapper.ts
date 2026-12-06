/* @marin-plugin
api_version = 1
id = "day.howamun.guide-zapper"
name = "番組表ザッパー"
version = "0.1.0"
app_min_version = "0.1.0"
description = "番組表の検索・放送中一覧からのワンクリック選局・次の番組HUDを提供します"
author = "howamun-day"
license = "MIT"
repository = "https://github.com/howamun-day/marin-plugins"

[permissions]
program = true
control = true
notify = true

[settings_schema]
type = "object"
additionalProperties = false

[settings_schema.properties.default_query]
type = "string"
title = "初期検索キーワード"
default = ""

[settings_schema.properties.max_results]
type = "integer"
title = "最大表示件数"
default = 12
minimum = 1
maximum = 50

[settings_schema.properties.hud_corner]
type = "string"
title = "次の番組HUDの位置"
enum = ["top-left", "top-right", "bottom-left", "bottom-right"]
enumNames = ["左上", "右上", "左下", "右下"]
default = "bottom-right"

[[extension]]
id = "zapper"
world = "panel"
label = "放送中＆番組検索パネル"

[[extension]]
id = "next-hud"
world = "overlay"
label = "次の番組HUD"

[[extension]]
id = "tune-next-anime"
world = "command"
label = "放送中の別チャンネルへ切替"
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

interface ServiceInfo {
  id: number;
  serviceId: number;
  networkId: number;
  name: string;
  channelType: string | null;
  remoteControlKeyId: number | null;
}

interface GuideEntry {
  serviceItemId: number;
  startMs: number;
  durationMs: number;
  program: ProgramInfo;
}

interface NowNext {
  service: ServiceInfo;
  now: GuideEntry | null;
  next: GuideEntry | null;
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

interface GuideZapperSettings {
  default_query: string;
  max_results: number;
  hud_corner: Corner;
}

declare const marin: {
  guide: {
    services(): ServiceInfo[];
    nowNext(): NowNext[];
    search(query: string, opts?: { limit?: number | null }): GuideEntry[];
  };
  player: {
    nextChannel(): void;
    prevChannel(): void;
    tune(serviceId: number): void;
  };
  ui: {
    notify(message: string, level?: NotifyLevel): void;
  };
};

const VALID_CORNERS: ReadonlySet<string> = new Set([
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
]);

let settings: GuideZapperSettings = {
  default_query: "",
  max_results: 12,
  hud_corner: "bottom-right",
};

let activeQuery = "";

function isCorner(value: unknown): value is Corner {
  return typeof value === "string" && VALID_CORNERS.has(value);
}

function configure(raw: Partial<GuideZapperSettings>): void {
  const defaultQuery = typeof raw.default_query === "string" ? raw.default_query.trim() : "";
  const maxResults =
    typeof raw.max_results === "number" && Number.isFinite(raw.max_results)
      ? Math.max(1, Math.min(50, Math.trunc(raw.max_results)))
      : 12;
  const hudCorner = isCorner(raw.hud_corner) ? raw.hud_corner : "bottom-right";

  settings = {
    default_query: defaultQuery,
    max_results: maxResults,
    hud_corner: hudCorner,
  };
  activeQuery = defaultQuery;
}

function formatJstClockFromMs(unixMs: number): string {
  const jst = new Date(unixMs + 9 * 3600 * 1000);
  const hh = String(jst.getUTCHours()).padStart(2, "0");
  const mm = String(jst.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatIsoClock(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  return formatJstClockFromMs(parsed);
}

function buildServiceMap(): Map<number, ServiceInfo> {
  const map = new Map<number, ServiceInfo>();
  for (const svc of marin.guide.services()) {
    map.set(svc.id, svc);
  }
  return map;
}

function isAnimeProgram(program: ProgramInfo | null | undefined): boolean {
  if (!program) return false;
  for (const genre of program.genres) {
    if (genre.includes("アニメ") || genre.includes("特撮")) {
      return true;
    }
  }
  const name = program.name ?? "";
  return name.includes("アニメ");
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

function renderZapperPanel(ctx: PlayerContext): PanelView {
  const serviceMap = buildServiceMap();
  const isFiltered = activeQuery.length > 0;
  const items: PanelItem[] = [];

  if (isFiltered) {
    const results = marin.guide.search(activeQuery, { limit: settings.max_results });
    for (const hit of results) {
      const svc = serviceMap.get(hit.serviceItemId);
      const serviceName = hit.program.service ?? svc?.name ?? `Service ${hit.serviceItemId}`;
      const channelType = hit.program.channelType ?? svc?.channelType ?? "EPG";
      const startLabel = hit.startMs > 0 ? `${formatJstClockFromMs(hit.startMs)} ` : "";
      items.push({
        title: hit.program.name ?? "(番組名なし)",
        subtitle: `${startLabel}${serviceName}`,
        badge: channelType,
        action: {
          id: "tune",
          payload: {
            serviceItemId: hit.serviceItemId,
            serviceName,
          },
        },
      });
    }
  } else {
    const list = marin.guide.nowNext().slice(0, settings.max_results);
    for (const entry of list) {
      const serviceName = entry.service.name;
      const channelType = entry.service.channelType ?? entry.now?.program.channelType ?? "CH";
      const nowName = entry.now?.program.name ?? "(放送休止・未取得)";
      const nextPart = entry.next?.program.name ? ` · 次: ${entry.next.program.name}` : "";
      const isCurrent = ctx.playback.serviceItemId === entry.service.id;
      items.push({
        title: nowName,
        subtitle: `${serviceName}${nextPart}`,
        badge: isCurrent ? `${channelType}·視聴中` : channelType,
        action: {
          id: "tune",
          payload: {
            serviceItemId: entry.service.id,
            serviceName,
          },
        },
      });
    }
  }

  const badges: PanelBadge[] = [
    {
      text: isFiltered ? `検索: ${items.length}件` : `放送中: ${items.length}ch`,
      accentRgba: isFiltered ? 0x3db2ffff : 0x22c55eff,
    },
  ];
  if (serviceMap.size > 0) {
    badges.push({ text: `全${serviceMap.size}局` });
  }

  const rows: PanelRow[] = [
    { label: "視聴中", value: ctx.program?.service ?? "-" },
    { label: "現在番組", value: ctx.program?.name ?? "-" },
  ];
  if (ctx.nextProgram?.name) {
    rows.push({ label: "次の番組", value: ctx.nextProgram.name });
  }

  const actions: PanelAction[] = [];
  if (isFiltered) {
    actions.push({ id: "clear-search", label: "検索解除", primary: true });
  }
  actions.push(
    { id: "prev-ch", label: "前のチャンネル" },
    { id: "next-ch", label: "次のチャンネル", primary: !isFiltered },
  );

  const emptyMessage = isFiltered
    ? `「${activeQuery}」に一致する番組は見つかりませんでした。`
    : "番組表データがまだ読み込まれていません。";

  return {
    title: "番組表ザッパー",
    badges,
    rows,
    inputs: [
      {
        id: "query",
        placeholder: "番組名・説明を検索...",
        initialValue: isFiltered ? activeQuery : null,
        submitLabel: "検索",
        actionId: "search",
      },
    ],
    items,
    body: items.length === 0 ? emptyMessage : null,
    actions,
  };
}

function onZapperAction(actionId: string, payload: unknown, _ctx: PlayerContext): void {
  if (actionId === "search" && isInputPayload(payload)) {
    activeQuery = payload.value.trim();
    return;
  }

  if (actionId === "clear-search") {
    activeQuery = "";
    return;
  }

  if (
    actionId === "tune" &&
    typeof payload === "object" &&
    payload !== null &&
    "serviceItemId" in payload
  ) {
    const raw = payload as { serviceItemId: unknown; serviceName?: unknown };
    const serviceItemId = Number(raw.serviceItemId);
    if (!Number.isInteger(serviceItemId) || serviceItemId < 0) {
      marin.ui.notify("選局対象のサービスIDが不正です", "error");
      return;
    }
    const serviceName =
      typeof raw.serviceName === "string" && raw.serviceName.trim().length > 0
        ? raw.serviceName.trim()
        : `Service ${serviceItemId}`;
    marin.player.tune(serviceItemId);
    marin.ui.notify(`選局しました: ${serviceName}`);
    return;
  }

  if (actionId === "prev-ch") {
    marin.player.prevChannel();
    return;
  }

  if (actionId === "next-ch") {
    marin.player.nextChannel();
  }
}

function renderNextHud(ctx: PlayerContext): OverlayItem[] {
  const nextName = ctx.nextProgram?.name?.trim();
  if (!nextName) return [];

  const subParts: string[] = [];
  const startClock = formatIsoClock(ctx.nextProgram?.startAt ?? null);
  if (startClock) subParts.push(`${startClock}〜`);
  const svc = ctx.nextProgram?.service ?? ctx.program?.service;
  if (svc) subParts.push(svc);

  return [
    {
      corner: settings.hud_corner,
      text: `次の番組: ${nextName}`,
      subtext: subParts.length > 0 ? subParts.join(" · ") : null,
      accentRgba: 0x3db2ffff,
    },
  ];
}

function rotateAfterCurrent(list: NowNext[], currentServiceId: number | null): NowNext[] {
  if (currentServiceId === null || list.length <= 1) return list;
  const idx = list.findIndex((item) => item.service.id === currentServiceId);
  if (idx < 0) return list;
  return [...list.slice(idx + 1), ...list.slice(0, idx)];
}

function runTuneNextAnime(ctx: PlayerContext): void {
  const currentId = ctx.playback.serviceItemId;
  const ordered = rotateAfterCurrent(marin.guide.nowNext(), currentId).filter(
    (entry) => entry.service.id !== currentId,
  );

  if (ordered.length === 0) {
    marin.ui.notify("切替可能な別チャンネルが見つかりません", "warn");
    return;
  }

  const animeHit = ordered.find((entry) => isAnimeProgram(entry.now?.program));
  const target = animeHit ?? ordered.find((entry) => entry.now !== null) ?? ordered[0];
  marin.player.tune(target.service.id);

  const progTitle = target.now?.program.name;
  const label = progTitle ? `${target.service.name}「${progTitle}」` : target.service.name;
  marin.ui.notify(`チャンネル切替: ${label}`);
}

export default {
  configure,
  panels: {
    zapper: {
      render: renderZapperPanel,
      onAction: onZapperAction,
    },
  },
  overlays: {
    "next-hud": {
      render: renderNextHud,
    },
  },
  commands: {
    "tune-next-anime": {
      run: runTuneNextAnime,
    },
  },
};
