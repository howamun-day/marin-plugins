# チャプターツール (`day.howamun.chapter-toolbox`)

手動チャプターの追加、一覧からのジャンプ、OP/ED スキップ、OGM 形式のチャプターファイル書き出しを行います。

## 拡張

| ID | 種類 | 内容 |
| --- | --- | --- |
| `markers` | chapter | 保存した手動チャプターをシークバーに渡します |
| `panel` | panel | チャプター一覧（クリックでシーク）、名前付きマーカー追加、CM 開始/終了、OGM 書き出し、全削除 |
| `hud` | overlay | 再生位置のチャプター名を画面の隅に表示します |
| `skip-op` | command | `skip_seconds` 秒だけ先へシークします |
| `add-marker` | command | 現在位置に `default_kind` の種類でチャプターを追加します |
| `mark-cm-start` | command | 現在位置に CM（`commercial`）チャプターを追加します |
| `mark-cm-end` | command | 現在位置に本編（`main`）チャプターを追加します |

コマンドはショートカットキーに割り当てて使う想定です。

## 設定

| キー | 既定値 | 説明 |
| --- | --- | --- |
| `skip_seconds` | `85` | OP/ED スキップの秒数（5〜300） |
| `default_kind` | `marker` | `add-marker` とパネルの名前付き追加で使う種類（`main` / `commercial` / `marker`） |
| `hud_corner` | `bottom-left` | 現在のチャプター表示の位置 |

## 保存の仕組み

チャプターは `marin.storage` にメディアごとに保存します（キーは `m-` + 識別子のハッシュ）。

- 識別子は番組情報（`networkId` / `serviceId` / `eventId` / 開始時刻）から作ります。番組情報がない場合は、チャプター読込時に記録した直近のメディア（ファイルパスまたはタイトル）を使います。
- 同じ種類で 500 ms 以内のマーカーを追加すると、新規追加ではなく名前の更新になります。
- 1 メディアあたり 500 件までです。
- パネルの「手動チャプターを全削除」は、表示中のメディアの手動チャプターだけを削除します。

## OGM 書き出し

パネルの「OGM 書き出し」は、他のプラグインが提供したチャプターも含めた一覧を次の形式で保存します。

```text
CHAPTER01=00:00:30.000
CHAPTER01NAME=マーカー 1
CHAPTER02=00:01:35.500
CHAPTER02NAME=サビ
```

## 動作確認

```sh
marin-plugin validate chapter-toolbox
marin-plugin run chapter-toolbox --ext add-marker --data-dir /tmp/ct \
  --input '{"playback":{"mode":"file","paused":false,"positionMs":30000,"durationMs":1800000,"serviceItemId":null,"recording":false}}'
marin-plugin run chapter-toolbox --ext markers --data-dir /tmp/ct --input '{"source":"/rec/a.ts","title":"a","durationMs":1800000,"program":null}'
marin-plugin run chapter-toolbox --ext panel --data-dir /tmp/ct --action export-ogm --json
```
