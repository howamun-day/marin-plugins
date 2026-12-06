// Discord Rich Presence for marin.
//
// Talks to the local Discord client over its IPC socket (`marin.ipc`, target `discord-ipc`).
// Frame format: [opcode: u32 LE][length: u32 LE][UTF-8 JSON].

import type {
  Enrichment,
  PanelBadge,
  PanelRow,
  PlaybackState,
  PlayerContext,
  PluginDefinition,
  PluginEvent,
  ProgramInfo,
} from "./marin-plugin";

interface Settings {
  client_id: string;
  show_service: boolean;
  show_episode: boolean;
  show_subtitle: boolean;
  show_timestamps: boolean;
  show_when_paused: boolean;
  show_file_playback: boolean;
  show_next_program: boolean;
  privacy_mode: boolean;
  large_image_key: string;
  large_image_text: string;
}

interface Activity {
  type: 3;
  details: string;
  state?: string;
  timestamps?: { start?: number; end?: number };
  assets?: { large_image?: string; large_text?: string };
}

interface Frame {
  op: number;
  data: any;
}

type ErrorKind = "none" | "offline" | "protocol" | "config";

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

const IPC_TARGET = "discord-ipc";
const CONNECT_TIMEOUT_MS = 1000;
const READY_TIMEOUT_MS = 3000;
const RESPONSE_TIMEOUT_MS = 1500;
const DISPOSE_RESPONSE_TIMEOUT_MS = 200;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** Timestamps that differ by at most this many seconds count as unchanged. */
const TIMESTAMP_TOLERANCE_S = 3;
const FIELD_MAX_CHARS = 128;
const DEVELOPER_PORTAL_URL = "https://discord.com/developers/applications";

const DEFAULTS: Settings = {
  client_id: "",
  show_service: true,
  show_episode: true,
  show_subtitle: true,
  show_timestamps: true,
  show_when_paused: true,
  show_file_playback: true,
  show_next_program: false,
  privacy_mode: false,
  large_image_key: "marin",
  large_image_text: "marin",
};

let settings: Settings = { ...DEFAULTS };

// Connection state.
let handle: number | null = null;
let rx = new Uint8Array(0);
let discordUser: string | null = null;
let retryDelayMs = 0;
let nextRetryAt = 0;
let lastError: string | null = null;
let errorKind: ErrorKind = "none";
let nonceSeq = 0;

// Activity state. `undefined` means nothing was sent on the current connection.
let lastSent: Activity | null | undefined = undefined;
let lastUpdateAt: number | null = null;
let suspended = false;

// Player state, refreshed from every context and event.
const player: {
  program: ProgramInfo | null;
  nextProgram: ProgramInfo | null;
  enrichment: Enrichment | null;
  playback: PlaybackState;
} = {
  program: null,
  nextProgram: null,
  enrichment: null,
  playback: {
    mode: "idle",
    paused: false,
    positionMs: null,
    durationMs: null,
    serviceItemId: null,
    recording: false,
  },
};

// ---------------------------------------------------------------------------
// IPC framing

function encodeFrame(op: number, payload: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const frame = new Uint8Array(8 + body.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, op, true);
  view.setUint32(4, body.byteLength, true);
  frame.set(body, 8);
  return frame;
}

/** Removes and returns one complete frame from the receive buffer, if there is one. */
function takeFrame(): Frame | null {
  if (rx.byteLength < 8) return null;
  const view = new DataView(rx.buffer, rx.byteOffset, rx.byteLength);
  const op = view.getUint32(0, true);
  const len = view.getUint32(4, true);
  if (rx.byteLength < 8 + len) return null;
  const text = new TextDecoder().decode(rx.subarray(8, 8 + len));
  rx = rx.slice(8 + len);
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { op, data };
}

function append(chunk: Uint8Array): void {
  const merged = new Uint8Array(rx.byteLength + chunk.byteLength);
  merged.set(rx, 0);
  merged.set(chunk, rx.byteLength);
  rx = merged;
}

function send(op: number, payload: unknown): void {
  if (handle === null) throw new Error("not connected");
  marin.ipc.write(handle, encodeFrame(op, payload));
}

/** Next frame within `timeoutMs`, or `null`. Throws when Discord closed the socket. */
function readFrame(timeoutMs: number): Frame | null {
  if (handle === null) throw new Error("not connected");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const frame = takeFrame();
    if (frame) return frame;
    const left = deadline - Date.now();
    if (left < 0) return null;
    const chunk = marin.ipc.read(handle, 65536, left);
    if (chunk === null) return null;
    append(chunk);
  }
}

/**
 * Reads frames until `match` accepts one or `timeoutMs` passes. Answers pings and throws on a
 * close frame.
 */
function waitFor(match: (f: Frame) => boolean, timeoutMs: number): Frame | null {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left < 0) return null;
    const frame = readFrame(left);
    if (frame === null) return null;
    if (frame.op === OP_PING) {
      send(OP_PONG, frame.data);
      continue;
    }
    if (frame.op === OP_CLOSE) {
      const code = frame.data?.code ?? "?";
      const message = frame.data?.message ?? "closed";
      throw new ProtocolError(`Discord が接続を閉じました (${code}): ${message}`);
    }
    if (match(frame)) return frame;
  }
}

class ProtocolError extends Error {}

/** Consumes frames that already arrived, so a closed socket or ping is noticed. */
function drain(): void {
  if (handle === null) return;
  try {
    waitFor(() => false, 0);
  } catch (e) {
    fail(e);
  }
}

// ---------------------------------------------------------------------------
// Connection

function closeHandle(): void {
  if (handle !== null) {
    try {
      marin.ipc.close(handle);
    } catch {
      // Already closed.
    }
  }
  handle = null;
  rx = new Uint8Array(0);
  discordUser = null;
  lastSent = undefined;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Drops the connection, records the error and schedules the next retry. */
function fail(e: unknown, now = Date.now()): void {
  closeHandle();
  lastError = message(e);
  errorKind = e instanceof ProtocolError ? "protocol" : "offline";
  retryDelayMs = retryDelayMs === 0 ? RETRY_MIN_MS : Math.min(retryDelayMs * 2, RETRY_MAX_MS);
  nextRetryAt = now + retryDelayMs;
  marin.log("warn", `discord-rpc: ${lastError} (retry in ${retryDelayMs / 1000}s)`);
}

function configError(): string | null {
  if (!settings.client_id) return "Discord Application ID が未設定です";
  if (!/^\d{15,22}$/.test(settings.client_id)) {
    return "Discord Application ID は 15〜22 桁の数字で入力してください";
  }
  return null;
}

function connect(now: number): boolean {
  if (handle !== null) return true;
  const invalid = configError();
  if (invalid) {
    lastError = invalid;
    errorKind = "config";
    return false;
  }
  try {
    handle = marin.ipc.connect(IPC_TARGET, { timeoutMs: CONNECT_TIMEOUT_MS });
  } catch (e) {
    handle = null;
    fail(new Error(`Discord に接続できません: ${message(e)}`), now);
    return false;
  }
  try {
    send(OP_HANDSHAKE, { v: 1, client_id: settings.client_id });
    const ready = waitFor((f) => f.op === OP_FRAME && f.data?.evt === "READY", READY_TIMEOUT_MS);
    if (!ready) throw new ProtocolError("Discord から READY が返りません");
    const user = ready.data?.data?.user;
    discordUser = user ? String(user.global_name || user.username || "") || null : null;
  } catch (e) {
    fail(e, now);
    return false;
  }
  retryDelayMs = 0;
  nextRetryAt = 0;
  lastError = null;
  errorKind = "none";
  lastSent = undefined;
  marin.log("info", `discord-rpc: connected${discordUser ? ` as ${discordUser}` : ""}`);
  return true;
}

function nextNonce(): string {
  nonceSeq += 1;
  return `marin-${Date.now().toString(36)}-${nonceSeq}`;
}

/** Sends SET_ACTIVITY and waits up to `timeoutMs` for the matching reply. */
function setActivity(activity: Activity | null, timeoutMs: number): void {
  const nonce = nextNonce();
  send(OP_FRAME, { cmd: "SET_ACTIVITY", args: { pid: marin.app.pid, activity }, nonce });
  const reply = waitFor((f) => f.op === OP_FRAME && f.data?.nonce === nonce, timeoutMs);
  if (reply?.data?.evt === "ERROR") {
    const detail = reply.data?.data?.message ?? "unknown error";
    lastError = `SET_ACTIVITY が拒否されました: ${detail}`;
    errorKind = "protocol";
    marin.log("warn", `discord-rpc: ${lastError}`);
  } else if (errorKind === "protocol") {
    lastError = null;
    errorKind = "none";
  }
}

// ---------------------------------------------------------------------------
// Activity

function clean(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Fits a string into Discord's 2..128 character limit. */
function field(value: string): string {
  const chars = Array.from(value);
  if (chars.length > FIELD_MAX_CHARS) return chars.slice(0, FIELD_MAX_CHARS - 1).join("") + "…";
  if (chars.length === 1) return value + "​";
  return value;
}

function episodeLabel(episode: string): string {
  return /^\d+(\.\d+)?$/.test(episode) ? `#${episode}` : episode;
}

function statusLabels(pb: PlaybackState): string[] {
  const labels: string[] = [];
  if (pb.paused) labels.push("一時停止中");
  else if (pb.mode === "live") labels.push("LIVE");
  else if (pb.mode === "recorded") labels.push("録画再生");
  else if (pb.mode === "file") labels.push("ファイル再生");
  if (pb.recording) labels.push("録画中");
  return labels;
}

function buildTimestamps(now: number): Activity["timestamps"] | undefined {
  const pb = player.playback;
  if (!settings.show_timestamps || pb.paused) return undefined;
  if (pb.mode === "live") {
    const startMs = player.program?.startAt ? Date.parse(player.program.startAt) : NaN;
    if (!Number.isFinite(startMs)) return undefined;
    const ts: { start?: number; end?: number } = { start: Math.floor(startMs / 1000) };
    const dur = player.program?.durationMs;
    if (typeof dur === "number" && dur > 0) ts.end = Math.floor((startMs + dur) / 1000);
    return ts;
  }
  if (pb.positionMs === null || pb.positionMs === undefined) return undefined;
  const startMs = now - pb.positionMs;
  const ts: { start?: number; end?: number } = { start: Math.floor(startMs / 1000) };
  if (typeof pb.durationMs === "number" && pb.durationMs > 0) {
    ts.end = Math.floor((startMs + pb.durationMs) / 1000);
  }
  return ts;
}

/** The activity for the current player state, or `null` to clear it. */
function buildActivity(now: number): Activity | null {
  const pb = player.playback;
  if (pb.mode === "idle") return null;
  if ((pb.mode === "file" || pb.mode === "recorded") && !settings.show_file_playback) return null;
  if (pb.paused && !settings.show_when_paused) return null;

  const work = clean(player.enrichment?.work);
  const episode = clean(player.enrichment?.episode);
  const subtitle = clean(player.enrichment?.subtitle);
  const programName = clean(player.program?.name);
  const service = clean(player.program?.service);
  const next = clean(player.nextProgram?.name);

  let details: string;
  if (settings.privacy_mode) {
    details = "テレビ視聴中";
  } else if (work) {
    details = settings.show_episode && episode ? `${work} ${episodeLabel(episode)}` : work;
  } else if (programName) {
    details = programName;
  } else {
    details = pb.mode === "live" ? "テレビ視聴中" : "動画を再生中";
  }

  const parts: string[] = [];
  if (settings.show_subtitle && !settings.privacy_mode && subtitle) parts.push(subtitle);
  if (settings.show_service && service) parts.push(service);
  parts.push(...statusLabels(pb));
  if (settings.show_next_program && !settings.privacy_mode && next) parts.push(`次: ${next}`);

  const activity: Activity = { type: 3, details: field(details) };
  if (parts.length > 0) activity.state = field(parts.join(" · "));
  const timestamps = buildTimestamps(now);
  if (timestamps) activity.timestamps = timestamps;
  const imageKey = clean(settings.large_image_key);
  if (imageKey) {
    activity.assets = { large_image: imageKey };
    const imageText = clean(settings.large_image_text);
    if (imageText) activity.assets.large_text = field(imageText);
  }
  return activity;
}

function closeEnough(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return Math.abs(a - b) <= TIMESTAMP_TOLERANCE_S;
}

function sameActivity(a: Activity | null, b: Activity | null | undefined): boolean {
  if (b === undefined) return false;
  if (a === null || b === null) return a === b;
  const { timestamps: ta, ...restA } = a;
  const { timestamps: tb, ...restB } = b;
  if (JSON.stringify(restA) !== JSON.stringify(restB)) return false;
  if (!ta || !tb) return ta === tb;
  return closeEnough(ta.start, tb.start) && closeEnough(ta.end, tb.end);
}

/**
 * Pushes the current activity to Discord when it changed. Reconnects when the retry time has
 * come, or right away with `force`.
 */
function sync(now: number, force: boolean): void {
  if (suspended) return;
  const desired = buildActivity(now);
  if (handle === null) {
    if (desired === null && !force) return;
    if (!force && now < nextRetryAt) return;
    if (!connect(now)) return;
  }
  if (!force && sameActivity(desired, lastSent)) {
    drain();
    return;
  }
  try {
    setActivity(desired, RESPONSE_TIMEOUT_MS);
    lastSent = desired;
    lastUpdateAt = now;
  } catch (e) {
    fail(e, now);
  }
}

function forceReconnect(now: number): boolean {
  suspended = false;
  closeHandle();
  retryDelayMs = 0;
  nextRetryAt = 0;
  if (!connect(now)) return false;
  sync(now, true);
  return handle !== null;
}

function clearActivity(now: number): void {
  suspended = true;
  if (handle === null) return;
  try {
    setActivity(null, RESPONSE_TIMEOUT_MS);
    lastSent = null;
    lastUpdateAt = now;
  } catch (e) {
    fail(e, now);
  }
}

function absorb(ctx: PlayerContext): void {
  player.program = ctx.program;
  player.nextProgram = ctx.nextProgram;
  player.enrichment = ctx.enrichment;
  player.playback = { ...ctx.playback };
}

function applyEvent(event: PluginEvent): void {
  switch (event.type) {
    case "program-changed":
      player.program = event.program;
      break;
    case "enrichment-changed":
      player.enrichment = event.enrichment;
      break;
    case "playback-changed":
      player.playback = { ...event.playback };
      break;
    case "recording-started":
      player.playback = { ...player.playback, recording: true };
      break;
    case "recording-finished":
      player.playback = { ...player.playback, recording: false };
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Panel

const GREEN = 0x3fb950ff;
const GREY = 0x8b949eff;
const YELLOW = 0xd29922ff;
const RED = 0xf85149ff;

function statusBadge(): PanelBadge {
  if (handle !== null) return { text: "接続中", accentRgba: GREEN };
  if (errorKind === "config" || configError()) {
    return settings.client_id
      ? { text: "エラー", accentRgba: RED }
      : { text: "client_id未設定", accentRgba: YELLOW };
  }
  if (errorKind === "protocol") return { text: "エラー", accentRgba: RED };
  return { text: "未接続", accentRgba: GREY };
}

function formatJst(ms: number | null): string {
  if (ms === null) return "-";
  return new Date(ms + 9 * 3600_000).toISOString().slice(11, 19);
}

// ---------------------------------------------------------------------------
// Plugin definition

const plugin: PluginDefinition<Partial<Settings>> = {
  configure(raw) {
    const next: Settings = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
      const value = raw?.[key];
      if (value === undefined || value === null) continue;
      if (typeof value === typeof DEFAULTS[key]) (next as any)[key] = value;
    }
    next.client_id = next.client_id.trim();
    settings = next;
    const invalid = configError();
    lastError = invalid;
    errorKind = invalid ? "config" : "none";
  },

  dispose() {
    if (handle !== null && lastSent !== undefined && lastSent !== null) {
      try {
        setActivity(null, DISPOSE_RESPONSE_TIMEOUT_MS);
      } catch {
        // Best effort: Discord also clears the activity when the socket closes.
      }
    }
    closeHandle();
  },

  hooks: {
    presence: {
      onEvent(event, ctx) {
        absorb(ctx);
        applyEvent(event);
        const now = event.type === "tick" ? event.nowMs : Date.now();
        sync(now, false);
      },
    },
  },

  panels: {
    status: {
      render() {
        const rows: PanelRow[] = [];
        if (discordUser) rows.push({ label: "ユーザー", value: discordUser });
        rows.push({ label: "詳細", value: lastSent?.details ?? "-" });
        rows.push({ label: "状態", value: lastSent?.state ?? "-" });
        rows.push({ label: "最終更新", value: formatJst(lastUpdateAt) });
        if (suspended) rows.push({ label: "同期", value: "停止中 (再接続で再開)" });
        if (handle === null && nextRetryAt > 0 && errorKind === "offline") {
          rows.push({ label: "次の再接続", value: formatJst(nextRetryAt) });
        }
        if (lastError) rows.push({ label: "エラー", value: lastError });
        return {
          title: "Discord Rich Presence",
          badges: [statusBadge()],
          rows,
          body: settings.client_id
            ? null
            : "設定で Discord Application ID を入力してください。Developer Portal でアプリケーションを作成すると取得できます。",
          actions: [
            { id: "reconnect", label: "再接続", primary: true },
            { id: "clear", label: "アクティビティを消去" },
          ],
          links: [{ label: "Discord Developer Portal", url: DEVELOPER_PORTAL_URL }],
        };
      },
      onAction(actionId, _payload, ctx) {
        absorb(ctx);
        const now = Date.now();
        if (actionId === "reconnect") forceReconnect(now);
        else if (actionId === "clear") clearActivity(now);
      },
    },
  },

  commands: {
    reconnect: {
      run(ctx) {
        absorb(ctx);
        const invalid = configError();
        if (invalid) {
          marin.ui.notify(invalid, "warn");
          return;
        }
        if (forceReconnect(Date.now())) {
          const who = discordUser ? ` (${discordUser})` : "";
          marin.ui.notify(`Discord に再接続しました${who}`, "info");
        } else {
          marin.ui.notify(lastError ?? "Discord に接続できません", "warn");
        }
      },
    },
  },
};

export default plugin;
