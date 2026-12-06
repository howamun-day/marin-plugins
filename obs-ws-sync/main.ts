// OBS Studio scene sync for marin.
//
// Connects to obs-websocket v5 (`marin.ws`) and calls SetCurrentProgramScene when the player
// moves between the main program, a CM chapter and (optionally) pause.

import type {
  ChapterInfo,
  PanelBadge,
  PanelRow,
  PlaybackState,
  PlayerContext,
  PluginDefinition,
  PluginEvent,
} from "./marin-plugin";

interface Settings {
  url: string;
  password: string;
  main_scene: string;
  cm_scene: string;
  paused_scene: string;
  auto_switch: boolean;
}

interface ObsMessage {
  op: number;
  d: any;
}

type ErrorKind = "none" | "offline" | "auth" | "protocol" | "config";

// obs-websocket v5 opcodes.
const OP_HELLO = 0;
const OP_IDENTIFY = 1;
const OP_IDENTIFIED = 2;
const OP_REQUEST = 6;
const OP_REQUEST_RESPONSE = 7;

const RPC_VERSION = 1;
/** WebSocketCloseCode.AuthenticationFailed */
const CLOSE_AUTH_FAILED = 4009;

const CONNECT_TIMEOUT_MS = 2000;
const HANDSHAKE_TIMEOUT_MS = 3000;
const REQUEST_TIMEOUT_MS = 2000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;

const DEFAULTS: Settings = {
  url: "ws://127.0.0.1:4455",
  password: "",
  main_scene: "本編",
  cm_scene: "CM",
  paused_scene: "",
  auto_switch: true,
};

let settings: Settings = { ...DEFAULTS };

// Connection state.
let handle: number | null = null;
let obsVersion: string | null = null;
let retryDelayMs = 0;
let nextRetryAt = 0;
let lastError: string | null = null;
let errorKind: ErrorKind = "none";
let requestSeq = 0;

// Scene state. `lastApplied` is the target scene already handled for the current player state;
// automatic switching only sends a request when the target differs from it.
let lastApplied: string | null = null;
let lastSwitchScene: string | null = null;
let lastSwitchAt: number | null = null;

// Player state.
let playback: PlaybackState = {
  mode: "idle",
  paused: false,
  positionMs: null,
  durationMs: null,
  serviceItemId: null,
  recording: false,
};
let chapter: ChapterInfo | null = null;

// ---------------------------------------------------------------------------
// SHA-256 (QuickJS has no crypto.subtle)

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  const padded = new Uint8Array((((len + 9 + 63) / 64) | 0) * 64);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.byteLength - 8, Math.floor(len / 0x20000000));
  view.setUint32(padded.byteLength - 4, (len << 3) >>> 0);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i]);
  return out;
}

function sha256Base64(text: string): string {
  const digest = sha256(new TextEncoder().encode(text));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** obs-websocket v5 authentication string. */
function authenticate(password: string, salt: string, challenge: string): string {
  return sha256Base64(sha256Base64(password + salt) + challenge);
}

// ---------------------------------------------------------------------------
// Connection

class AuthError extends Error {}
class ClosedError extends Error {
  constructor(code: number | null, reason: string) {
    super(`OBS が接続を閉じました (${code ?? "-"})${reason ? `: ${reason}` : ""}`);
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function closeHandle(): void {
  if (handle !== null) {
    try {
      marin.ws.close(handle);
    } catch {
      // Already closed.
    }
  }
  handle = null;
  obsVersion = null;
}

function fail(e: unknown, now = Date.now()): void {
  closeHandle();
  lastError = message(e);
  errorKind = e instanceof AuthError ? "auth" : e instanceof ClosedError ? "protocol" : "offline";
  retryDelayMs = retryDelayMs === 0 ? RETRY_MIN_MS : Math.min(retryDelayMs * 2, RETRY_MAX_MS);
  nextRetryAt = now + retryDelayMs;
  marin.log("warn", `obs-ws-sync: ${lastError} (retry in ${retryDelayMs / 1000}s)`);
}

function sendMessage(op: number, d: unknown): void {
  if (handle === null) throw new Error("not connected");
  marin.ws.send(handle, JSON.stringify({ op, d }));
}

/** Reads messages until `match` accepts one or `timeoutMs` passes. Throws on close. */
function waitFor(match: (m: ObsMessage) => boolean, timeoutMs: number): ObsMessage | null {
  if (handle === null) throw new Error("not connected");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left < 0) return null;
    const msg = marin.ws.recv(handle, left);
    if (msg === null) return null;
    if (msg.type === "close") {
      handle = null;
      if (msg.code === CLOSE_AUTH_FAILED) throw new AuthError("パスワードが一致しません");
      throw new ClosedError(msg.code, msg.reason);
    }
    if (msg.type !== "text") continue;
    let parsed: ObsMessage;
    try {
      parsed = JSON.parse(msg.data);
    } catch {
      continue;
    }
    if (match(parsed)) return parsed;
  }
}

/** Consumes messages that already arrived, so a closed connection is noticed. */
function drain(now: number): void {
  if (handle === null) return;
  try {
    waitFor(() => false, 0);
  } catch (e) {
    fail(e, now);
  }
}

function configError(): string | null {
  if (!/^wss?:\/\//i.test(settings.url)) return "URL は ws:// または wss:// で始めてください";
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
    handle = marin.ws.connect(settings.url, { timeoutMs: CONNECT_TIMEOUT_MS });
  } catch (e) {
    handle = null;
    fail(new Error(`OBS に接続できません: ${message(e)}`), now);
    return false;
  }
  try {
    const hello = waitFor((m) => m.op === OP_HELLO, HANDSHAKE_TIMEOUT_MS);
    if (!hello) throw new ClosedError(null, "Hello が届きません");
    const identify: Record<string, unknown> = { rpcVersion: RPC_VERSION, eventSubscriptions: 0 };
    const auth = hello.d?.authentication;
    if (auth) {
      if (!settings.password) throw new AuthError("OBS がパスワードを要求しています");
      identify.authentication = authenticate(settings.password, String(auth.salt), String(auth.challenge));
    }
    sendMessage(OP_IDENTIFY, identify);
    const identified = waitFor((m) => m.op === OP_IDENTIFIED, HANDSHAKE_TIMEOUT_MS);
    if (!identified) throw new ClosedError(null, "Identified が届きません");
    obsVersion = hello.d?.obsWebSocketVersion ? String(hello.d.obsWebSocketVersion) : null;
  } catch (e) {
    fail(e, now);
    return false;
  }
  retryDelayMs = 0;
  nextRetryAt = 0;
  lastError = null;
  errorKind = "none";
  lastApplied = null;
  marin.log("info", `obs-ws-sync: connected${obsVersion ? ` (obs-websocket ${obsVersion})` : ""}`);
  return true;
}

/** Sends SetCurrentProgramScene and waits for the response. Throws on a lost connection. */
function switchScene(sceneName: string, now: number): boolean {
  requestSeq += 1;
  const requestId = `marin-${requestSeq}`;
  sendMessage(OP_REQUEST, {
    requestType: "SetCurrentProgramScene",
    requestId,
    requestData: { sceneName },
  });
  const res = waitFor(
    (m) => m.op === OP_REQUEST_RESPONSE && m.d?.requestId === requestId,
    REQUEST_TIMEOUT_MS,
  );
  if (!res) {
    lastError = `「${sceneName}」への切替に応答がありません`;
    errorKind = "protocol";
    return false;
  }
  const status = res.d?.requestStatus;
  if (!status?.result) {
    const comment = status?.comment ? `: ${status.comment}` : "";
    lastError = `「${sceneName}」に切り替えられません (code ${status?.code ?? "?"})${comment}`;
    errorKind = "protocol";
    marin.log("warn", `obs-ws-sync: ${lastError}`);
    return false;
  }
  lastSwitchScene = sceneName;
  lastSwitchAt = now;
  if (errorKind === "protocol") {
    lastError = null;
    errorKind = "none";
  }
  marin.log("info", `obs-ws-sync: switched to ${sceneName}`);
  return true;
}

// ---------------------------------------------------------------------------
// Scene selection

function isCommercial(): boolean {
  return chapter?.kind === "commercial";
}

/** The scene for the current player state, or `null` to leave OBS alone. */
function targetScene(): string | null {
  if (playback.mode === "idle") return null;
  const paused = settings.paused_scene.trim();
  if (playback.paused && paused) return paused;
  const scene = isCommercial() ? settings.cm_scene : settings.main_scene;
  return scene.trim() || null;
}

/** The chapter covering the playback position, ignoring point markers. */
function chapterAt(chapters: ChapterInfo[], positionMs: number): ChapterInfo | null {
  const ranges = chapters.filter((c) => c.kind !== "marker").sort((a, b) => a.startMs - b.startMs);
  for (let i = ranges.length - 1; i >= 0; i--) {
    const c = ranges[i];
    if (c.startMs > positionMs) continue;
    const end = c.endMs ?? ranges[i + 1]?.startMs ?? Infinity;
    return positionMs < end ? c : null;
  }
  return null;
}

function absorb(ctx: PlayerContext): void {
  playback = { ...ctx.playback };
  if (ctx.chapters.length > 0 && typeof ctx.playback.positionMs === "number") {
    chapter = chapterAt(ctx.chapters, ctx.playback.positionMs);
  }
}

function applyEvent(event: PluginEvent): void {
  if (event.type === "playback-changed") {
    playback = { ...event.playback };
  } else if (event.type === "chapter-changed") {
    if (event.chapter?.kind !== "marker") chapter = event.chapter;
  }
}

/** Switches to the target scene when it changed since the last switch. */
function sync(now: number, force: boolean): void {
  if (!settings.auto_switch && !force) return;
  const target = targetScene();
  if (target === null || (!force && target === lastApplied)) {
    drain(now);
    return;
  }
  if (handle === null) {
    if (!force && now < nextRetryAt) return;
    if (!connect(now)) return;
  }
  try {
    switchScene(target, now);
    lastApplied = target;
  } catch (e) {
    fail(e, now);
  }
}

function forceReconnect(now: number): boolean {
  closeHandle();
  retryDelayMs = 0;
  nextRetryAt = 0;
  if (!connect(now)) return false;
  if (settings.auto_switch) sync(now, true);
  return handle !== null;
}

/** Manual switch from the panel. Automatic switching resumes on the next state change. */
function manualSwitch(sceneName: string, now: number): void {
  const scene = sceneName.trim();
  if (!scene) {
    lastError = "シーン名が未設定です";
    errorKind = "config";
    return;
  }
  if (handle === null) {
    retryDelayMs = 0;
    if (!connect(now)) return;
  }
  try {
    switchScene(scene, now);
    lastApplied = targetScene();
  } catch (e) {
    fail(e, now);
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
  if (errorKind === "auth") return { text: "認証エラー", accentRgba: RED };
  if (errorKind === "protocol" || errorKind === "config") return { text: "エラー", accentRgba: RED };
  return { text: "未接続", accentRgba: GREY };
}

function formatJst(ms: number | null): string {
  if (ms === null) return "-";
  return new Date(ms + 9 * 3600_000).toISOString().slice(11, 19);
}

function stateLabel(): string {
  if (playback.mode === "idle") return "停止";
  if (playback.paused) return "一時停止";
  return isCommercial() ? "CM" : "本編";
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
    next.url = next.url.trim() || DEFAULTS.url;
    settings = next;
    const invalid = configError();
    lastError = invalid;
    errorKind = invalid ? "config" : "none";
  },

  dispose() {
    closeHandle();
  },

  hooks: {
    sync: {
      onEvent(event, ctx) {
        absorb(ctx);
        applyEvent(event);
        sync(event.type === "tick" ? event.nowMs : Date.now(), false);
      },
    },
  },

  panels: {
    status: {
      render(ctx) {
        absorb(ctx);
        const badges: PanelBadge[] = [statusBadge()];
        if (!settings.auto_switch) badges.push({ text: "自動切替 OFF", accentRgba: YELLOW });
        const rows: PanelRow[] = [{ label: "接続先", value: settings.url }];
        if (obsVersion) rows.push({ label: "obs-websocket", value: obsVersion });
        rows.push({ label: "再生状態", value: stateLabel() });
        rows.push({ label: "目標シーン", value: targetScene() ?? "-" });
        rows.push({
          label: "最終切替",
          value: lastSwitchScene ? `${lastSwitchScene} (${formatJst(lastSwitchAt)})` : "-",
        });
        if (handle === null && nextRetryAt > 0 && settings.auto_switch) {
          rows.push({ label: "次の再接続", value: formatJst(nextRetryAt) });
        }
        if (lastError) rows.push({ label: "エラー", value: lastError });
        return {
          title: "OBS シーン連動",
          badges,
          rows,
          actions: [
            { id: "switch-main", label: `「${settings.main_scene}」に切替`, primary: true },
            { id: "switch-cm", label: `「${settings.cm_scene}」に切替` },
            { id: "reconnect", label: "再接続" },
          ],
        };
      },
      onAction(actionId, _payload, ctx) {
        absorb(ctx);
        const now = Date.now();
        if (actionId === "switch-main") manualSwitch(settings.main_scene, now);
        else if (actionId === "switch-cm") manualSwitch(settings.cm_scene, now);
        else if (actionId === "reconnect") forceReconnect(now);
      },
    },
  },

  commands: {
    reconnect: {
      run(ctx) {
        absorb(ctx);
        if (forceReconnect(Date.now())) {
          const version = obsVersion ? ` (obs-websocket ${obsVersion})` : "";
          marin.ui.notify(`OBS に再接続しました${version}`, "info");
        } else {
          marin.ui.notify(lastError ?? "OBS に接続できません", "warn");
        }
      },
    },
  },
};

export default plugin;
