# marin-plugins

デジタルテレビ視聴アプリ `marin` 向けの拡張プラグイン集です（`api_version = 1` 対応）。フォルダ構成のプラグイン（`plugin.toml` + `main.ts`）と単一ファイル TypeScript プラグイン（`/* @marin-plugin ... */`）を収録しています。

## インストール方法

`marin` の **設定 → プラグイン → URL から追加** に以下のいずれかを指定します。

- リポジトリ全体から一括検出して追加する場合:
  ```text
  howamun-day/marin-plugins
  ```
- フォルダ構成のプラグインを個別に指定する場合:
  ```text
  https://github.com/howamun-day/marin-plugins/tree/main/discord-rpc
  ```
- 単一ファイルプラグインを個別に指定する場合:
  ```text
  https://github.com/howamun-day/marin-plugins/blob/main/caption-memo.ts
  ```

インストール直後は各拡張機能が無効状態になっています。権限内容を確認のうえ、使用する拡張を有効化してください。

## 収録プラグイン一覧

| パス / ID | 名前 | World | Permissions | 概要 |
| --- | --- | --- | --- | --- |
| `discord-rpc/`<br>`day.howamun.discord-rpc` | Discord Rich Presence | `hook`, `panel`, `command` | `ipc` (`discord-ipc`), `program`, `notify` | 視聴中の番組名・放送局・再生状態をローカル IPC 経由で Discord のアクティビティに表示します。 |
| `obs-ws-sync/`<br>`day.howamun.obs-ws-sync` | OBS WebSocket シーン連動 | `hook`, `panel`, `command` | `hosts` (`localhost:4455`, `127.0.0.1:4455`), `program`, `notify` | 番組切替や CM チャプター状態に応じて OBS Studio (WebSocket v5) のシーンを切替えます。 |
| `webhook-share/`<br>`day.howamun.webhook-share` | Webhook 共有 | `sink`, `hook`, `command` | `hosts` (`discord.com`, `discordapp.com`, `localhost`, `127.0.0.1`), `capture`, `program`, `clipboard`, `notify` | 保存したキャプチャ画像や録画完了通知を Discord Webhook 等へ送信し、視聴中テキストのコピーも行います。 |
| `chapter-toolbox/`<br>`day.howamun.chapter-toolbox` | チャプターツール | `chapter`, `panel`, `overlay`, `command` | `storage`, `program`, `control`, `notify`, `export` | 手動チャプター・CM 区間の記録、一覧からのシーク、OP/ED スキップ、OGM チャプター形式での書き出しを行います。 |
| `caption-memo.ts`<br>`day.howamun.caption-memo` | 字幕メモ＆SRT書き出し | `hook`, `panel`, `overlay`, `command` | `storage`, `program`, `clipboard`, `notify`, `export` | ARIB 字幕の履歴保存、監視キーワード検出バッジ表示、パネルからの絞り込み・コピー、`.srt` / `.txt` 書き出しを行います。 |
| `guide-zapper.ts`<br>`day.howamun.guide-zapper` | 番組表ザッパー | `panel`, `overlay`, `command` | `program`, `control`, `notify` | EPG 番組検索・放送中一覧からのワンクリック選局、次の番組 HUD 表示、放送中の別チャンネル切替コマンドを提供します。 |
| `frame-stamp.ts`<br>`day.howamun.frame-stamp` | フレームアクセントバー | `processor` | `program` | キャプチャ時の RGB8 フレーム四隅に放送波（GR / BS / CS）や設定に応じた色のアクセントバーを描画します。 |

## ローカル検証・開発

`marin-plugin` CLI を使用して、マニフェスト・設定スキーマ・QuickJS ランタイム上での初期化と実行を検証できます。

```sh
# マニフェストと拡張エクスポートの検証
marin-plugin validate ./discord-rpc
marin-plugin validate ./obs-ws-sync
marin-plugin validate ./webhook-share
marin-plugin validate ./chapter-toolbox
marin-plugin validate ./caption-memo.ts
marin-plugin validate ./guide-zapper.ts
marin-plugin validate ./frame-stamp.ts

# ローカルの marin プラグインディレクトリへ開発用コピー
marin-plugin install-dev ./caption-memo.ts
```

## ライセンス

[MIT](./LICENSE)
