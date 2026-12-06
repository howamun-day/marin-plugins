/* @marin-plugin
api_version = 1
id = "day.howamun.frame-stamp"
name = "フレームアクセントバー"
version = "0.1.0"
app_min_version = "0.1.0"
description = "キャプチャ画像の隅に放送波・設定に応じたアクセントバーを描画するサンプル画像処理プラグイン"
author = "howamun-day"
license = "MIT"
repository = "https://github.com/howamun-day/marin-plugins"

[permissions]
program = true

[settings_schema]
type = "object"
additionalProperties = false

[settings_schema.properties.corner]
type = "string"
title = "描画位置"
enum = ["top-left", "top-right", "bottom-left", "bottom-right"]
enumNames = ["左上", "右上", "左下", "右下"]
default = "bottom-right"

[settings_schema.properties.bar_width]
type = "integer"
title = "バーの幅 (px)"
default = 8
minimum = 1
maximum = 64

[settings_schema.properties.bar_height]
type = "integer"
title = "バーの高さ (px)"
default = 48
minimum = 4
maximum = 256

[settings_schema.properties.color_by_band]
type = "boolean"
title = "放送波別の色分け"
description = "GR/BS/CS に応じて色を自動選択"
default = true

[[extension]]
id = "accent-bar"
world = "processor"
label = "コーナーアクセントバー"
*/

type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
type PixelFormat = "yuv420p" | "rgb8";

interface Plane {
  data: Uint8Array;
  stride: number;
}

interface Frame {
  width: number;
  height: number;
  format: PixelFormat;
  planes: Plane[];
}

interface ProgramInfo {
  name: string | null;
  service: string | null;
  channelType: string | null;
}

interface ProcessorContext {
  extensionId: string;
  program: ProgramInfo | null;
}

interface FrameStampSettings {
  corner: Corner;
  bar_width: number;
  bar_height: number;
  color_by_band: boolean;
}

declare const console: {
  log(...args: unknown[]): void;
};

const VALID_CORNERS: ReadonlySet<string> = new Set([
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
]);

const COLOR_GR: readonly [number, number, number] = [0x3b, 0x82, 0xf6];
const COLOR_BS: readonly [number, number, number] = [0x22, 0xc5, 0x5e];
const COLOR_CS: readonly [number, number, number] = [0xf9, 0x73, 0x16];
const COLOR_DEFAULT: readonly [number, number, number] = [0x06, 0xb6, 0xd4];

let settings: FrameStampSettings = {
  corner: "bottom-right",
  bar_width: 8,
  bar_height: 48,
  color_by_band: true,
};

function isCorner(value: unknown): value is Corner {
  return typeof value === "string" && VALID_CORNERS.has(value);
}

function configure(raw: Partial<FrameStampSettings>): void {
  const corner = isCorner(raw.corner) ? raw.corner : "bottom-right";
  const barWidth =
    typeof raw.bar_width === "number" && Number.isFinite(raw.bar_width)
      ? Math.max(1, Math.min(64, Math.trunc(raw.bar_width)))
      : 8;
  const barHeight =
    typeof raw.bar_height === "number" && Number.isFinite(raw.bar_height)
      ? Math.max(4, Math.min(256, Math.trunc(raw.bar_height)))
      : 48;
  const colorByBand = typeof raw.color_by_band === "boolean" ? raw.color_by_band : true;

  settings = {
    corner,
    bar_width: barWidth,
    bar_height: barHeight,
    color_by_band: colorByBand,
  };
}

function selectColor(channelType: string | null | undefined): readonly [number, number, number] {
  if (!settings.color_by_band || !channelType) {
    return COLOR_DEFAULT;
  }
  switch (channelType.toUpperCase()) {
    case "GR":
      return COLOR_GR;
    case "BS":
      return COLOR_BS;
    case "CS":
      return COLOR_CS;
    default:
      return COLOR_DEFAULT;
  }
}

function processFrame(frame: Frame, ctx: ProcessorContext): void {
  if (frame.format !== "rgb8" || frame.planes.length === 0) return;
  if (frame.width <= 0 || frame.height <= 0) return;

  const plane = frame.planes[0];
  const data = plane.data;
  const stride = plane.stride;

  const drawWidth = Math.min(settings.bar_width, frame.width);
  const drawHeight = Math.min(settings.bar_height, frame.height);

  const isRight = settings.corner === "top-right" || settings.corner === "bottom-right";
  const isBottom = settings.corner === "bottom-left" || settings.corner === "bottom-right";

  const startX = isRight ? frame.width - drawWidth : 0;
  const startY = isBottom ? frame.height - drawHeight : 0;
  const endX = startX + drawWidth;
  const endY = startY + drawHeight;

  const [r, g, b] = selectColor(ctx.program?.channelType);

  for (let y = startY; y < endY; y++) {
    const rowBase = y * stride;
    for (let x = startX; x < endX; x++) {
      const offset = rowBase + x * 3;
      if (offset + 2 < data.length) {
        data[offset] = r;
        data[offset + 1] = g;
        data[offset + 2] = b;
      }
    }
  }

  const serviceName = ctx.program?.service ?? "(unknown)";
  const band = ctx.program?.channelType ?? "DEFAULT";
  console.log(
    `accent-bar applied: ${frame.width}x${frame.height} service=${serviceName} band=${band} corner=${settings.corner} rect=${drawWidth}x${drawHeight}`,
  );
}

export default {
  configure,
  processors: {
    "accent-bar": {
      accepts: () => ["rgb8"] as PixelFormat[],
      process: processFrame,
    },
  },
};
