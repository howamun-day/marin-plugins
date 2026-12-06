import type {
  Capture,
  CaptureMeta,
  PlayerContext,
  PluginDefinition,
  PluginEvent,
} from "./marin-plugin";

type Mode = "discord" | "generic-json";

interface Settings {
  webhook_url: string;
  mode: Mode;
  username: string;
  message_template: string;
  include_tags: boolean;
  notify_recording_finished: boolean;
  notify_capture_saved: boolean;
  allowed_services: string[];
}

const DEFAULTS: Settings = {
  webhook_url: "",
  mode: "discord",
  username: "marin",
  message_template: "{work} {episode} {subtitle}\n{service}",
  include_tags: true,
  notify_recording_finished: true,
  notify_capture_saved: false,
  allowed_services: [],
};

// Discord rejects message content longer than 2000 characters.
const DISCORD_CONTENT_LIMIT = 2000;
const REQUEST_TIMEOUT_MS = 20_000;

let settings: Settings = { ...DEFAULTS };

function readSettings(raw: Partial<Settings> | null | undefined): Settings {
  const r = raw ?? {};
  const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  return {
    webhook_url: str(r.webhook_url, DEFAULTS.webhook_url).trim(),
    mode: r.mode === "generic-json" ? "generic-json" : "discord",
    username: str(r.username, DEFAULTS.username),
    message_template: str(r.message_template, DEFAULTS.message_template),
    include_tags: bool(r.include_tags, DEFAULTS.include_tags),
    notify_recording_finished: bool(r.notify_recording_finished, DEFAULTS.notify_recording_finished),
    notify_capture_saved: bool(r.notify_capture_saved, DEFAULTS.notify_capture_saved),
    allowed_services: Array.isArray(r.allowed_services)
      ? r.allowed_services.filter((s): s is string => typeof s === "string" && s.trim() !== "")
      : [],
  };
}

// ---------- text helpers ----------

function normalizeServiceName(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

function serviceAllowed(service: string | null | undefined): boolean {
  if (settings.allowed_services.length === 0) return true;
  if (!service) return false;
  const target = normalizeServiceName(service);
  return settings.allowed_services.some((s) => normalizeServiceName(s) === target);
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function hashtags(tags: readonly string[]): string {
  return tags
    .map((t) => t.replace(/[\s#]+/g, ""))
    .filter((t) => t !== "")
    .map((t) => `#${t}`)
    .join(" ");
}

interface TemplateValues {
  work?: string | null;
  episode?: string | null;
  subtitle?: string | null;
  program?: string | null;
  service?: string | null;
  broadcastTime?: string | null;
  tags?: readonly string[];
  filename?: string | null;
}

/** Replaces `{name}` placeholders, then drops blank lines and doubled spaces left by empty values. */
function renderTemplate(template: string, values: TemplateValues): string {
  const tags = values.tags ?? [];
  const lookup: Record<string, string> = {
    work: values.work ?? "",
    episode: values.episode ?? "",
    subtitle: values.subtitle ?? "",
    program: values.program ?? "",
    service: values.service ?? "",
    broadcastTime: values.broadcastTime ?? "",
    tags: hashtags(tags),
    filename: values.filename ?? "",
  };
  const body = template
    .replace(/\{(\w+)\}/g, (whole, key: string) => (key in lookup ? lookup[key] : whole))
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t　]+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
  const usesTagPlaceholder = template.includes("{tags}");
  const tagLine = settings.include_tags && !usesTagPlaceholder ? hashtags(tags) : "";
  return [body, tagLine].filter((s) => s !== "").join("\n");
}

function truncate(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return chars.slice(0, limit - 1).join("") + "…";
}

function formatDuration(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function metaValues(meta: CaptureMeta, filename: string | null): TemplateValues {
  return {
    work: meta.work ?? meta.program,
    episode: meta.episode ? `#${meta.episode}` : null,
    subtitle: meta.subtitle ? `「${meta.subtitle}」` : null,
    program: meta.program,
    service: meta.service,
    broadcastTime: meta.broadcastTime,
    tags: meta.tags,
    filename,
  };
}

// ---------- binary helpers ----------

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

interface MultipartPart {
  name: string;
  value: string | Uint8Array;
  filename?: string;
  contentType?: string;
}

function escapeParam(value: string): string {
  return value.replace(/[\r\n]/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function randomBoundary(): string {
  let s = "----marinWebhookShare";
  for (let i = 0; i < 24; i++) s += Math.floor(Math.random() * 36).toString(36);
  return s;
}

/** Builds a `multipart/form-data` body from text fields and binary file parts. */
function buildMultipart(parts: MultipartPart[]): { contentType: string; body: Uint8Array } {
  const boundary = randomBoundary();
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeParam(part.name)}"`;
    if (part.filename !== undefined) head += `; filename="${escapeParam(part.filename)}"`;
    const type =
      part.contentType ??
      (part.filename !== undefined ? "application/octet-stream" : undefined);
    if (type !== undefined) head += `\r\nContent-Type: ${type.replace(/[\r\n]/g, " ")}`;
    head += "\r\n\r\n";
    chunks.push(enc.encode(head));
    chunks.push(typeof part.value === "string" ? enc.encode(part.value) : part.value);
    chunks.push(enc.encode("\r\n"));
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`));
  const size = chunks.reduce((n, c) => n + c.byteLength, 0);
  const body = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    body.set(c, offset);
    offset += c.byteLength;
  }
  return { contentType: `multipart/form-data; boundary=${boundary}`, body };
}

// ---------- HTTP ----------

function requireUrl(): string {
  const url = settings.webhook_url;
  if (!url) throw new Error("webhook_url が設定されていません");
  if (!/^https?:\/\//i.test(url)) throw new Error("webhook_url は http:// または https:// で始めてください");
  return url;
}

function checkResponse(res: { ok: boolean; status: number; text(): string }): void {
  if (res.ok) return;
  let detail = "";
  try {
    detail = res.text().slice(0, 300);
  } catch {
    // Non-UTF-8 body; the status code is enough.
  }
  throw new Error(`Webhook がエラーを返しました: HTTP ${res.status}${detail ? ` ${detail}` : ""}`);
}

function discordPayload(content: string): Record<string, unknown> {
  return {
    content: truncate(content, DISCORD_CONTENT_LIMIT),
    username: settings.username || undefined,
    allowed_mentions: { parse: [] },
  };
}

function postText(content: string, generic: Record<string, unknown>): void {
  const url = requireUrl();
  const json =
    settings.mode === "discord"
      ? discordPayload(content)
      : { username: settings.username, content, ...generic };
  checkResponse(marin.http.post(url, { json, timeoutMs: REQUEST_TIMEOUT_MS }));
}

function sendCapture(capture: Capture): void {
  const url = requireUrl();
  const meta = capture.meta;
  const filename = basename(capture.path) || (capture.mime === "image/jpeg" ? "capture.jpg" : "capture.png");
  const content = renderTemplate(settings.message_template, metaValues(meta, filename));

  if (settings.mode === "discord") {
    const payload = {
      ...discordPayload(content),
      attachments: [{ id: 0, filename }],
    };
    const form = buildMultipart([
      { name: "payload_json", value: JSON.stringify(payload), contentType: "application/json" },
      { name: "files[0]", value: capture.data, filename, contentType: capture.mime },
    ]);
    const res = marin.http.post(url, {
      headers: { "content-type": form.contentType },
      body: form.body,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    checkResponse(res);
    return;
  }

  const res = marin.http.post(url, {
    json: {
      event: "capture",
      username: settings.username,
      content,
      capture: {
        filename,
        mime: capture.mime,
        width: meta.width,
        height: meta.height,
        capturedAt: meta.capturedAt,
        dataBase64: bytesToBase64(capture.data),
      },
      meta: {
        work: meta.work,
        episode: meta.episode,
        subtitle: meta.subtitle,
        tags: meta.tags,
        extra: meta.extra,
        program: meta.program,
        service: meta.service,
        broadcastTime: meta.broadcastTime,
      },
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  checkResponse(res);
}

function onRecordingFinished(
  event: Extract<PluginEvent, { type: "recording-finished" }>,
  ctx: PlayerContext,
): void {
  if (!settings.notify_recording_finished) return;
  const service = ctx.program?.service ?? null;
  if (!serviceAllowed(service)) return;
  const title = ctx.enrichment?.work ?? ctx.program?.name ?? null;
  const filename = basename(event.path);
  const duration = formatDuration(event.durationMs);
  const lines = [
    `録画完了: ${title ?? filename}`,
    service ? `放送局: ${service}` : null,
    duration ? `長さ: ${duration}` : null,
    `ファイル: ${filename}`,
  ].filter((l): l is string => l !== null);
  postText(lines.join("\n"), {
    event: "recording-finished",
    recording: { path: event.path, filename, durationMs: event.durationMs },
    program: ctx.program
      ? { name: ctx.program.name, service, broadcastTime: ctx.program.broadcastTime }
      : null,
    enrichment: ctx.enrichment,
  });
}

function onCaptureSaved(event: Extract<PluginEvent, { type: "capture-saved" }>): void {
  if (!settings.notify_capture_saved) return;
  if (!serviceAllowed(event.meta.service)) return;
  const filename = basename(event.path);
  const body = renderTemplate(settings.message_template, metaValues(event.meta, filename));
  postText([`キャプチャ保存: ${filename}`, body].filter((s) => s !== "").join("\n"), {
    event: "capture-saved",
    capture: { path: event.path, filename },
    meta: event.meta,
  });
}

function formatCurrentProgram(ctx: PlayerContext): string | null {
  const p = ctx.program;
  const e = ctx.enrichment;
  if (!p?.name && !e?.work) return null;
  const values: TemplateValues = {
    work: e?.work ?? p?.name ?? null,
    episode: e?.episode ? `#${e.episode}` : null,
    subtitle: e?.subtitle ? `「${e.subtitle}」` : null,
    program: p?.name ?? null,
    service: p?.service ?? null,
    broadcastTime: p?.broadcastTime ?? null,
    tags: e?.tags ?? [],
    filename: null,
  };
  return renderTemplate(settings.message_template, values);
}

const plugin: PluginDefinition<Partial<Settings>> = {
  configure(raw) {
    settings = readSettings(raw);
  },
  sinks: {
    "send-capture": {
      send(capture) {
        if (!serviceAllowed(capture.meta.service)) {
          marin.log("debug", "skip capture: service not in allowed_services", capture.meta.service);
          return;
        }
        sendCapture(capture);
      },
    },
  },
  hooks: {
    "notify-events": {
      onEvent(event, ctx) {
        if (event.type === "recording-finished") onRecordingFinished(event, ctx);
        else if (event.type === "capture-saved") onCaptureSaved(event);
      },
    },
  },
  commands: {
    "copy-post": {
      run(ctx) {
        const text = formatCurrentProgram(ctx);
        if (!text) {
          marin.ui.notify("番組情報がないためコピーできません", "warn");
          return;
        }
        marin.clipboard.writeText(text);
        marin.ui.notify(`コピーしました: ${text.split("\n")[0]}`);
      },
    },
  },
};

export default plugin;
