# Webhook 共有 (`day.howamun.webhook-share`)

保存したキャプチャ画像と録画完了通知を Discord Webhook または汎用 JSON Webhook に送信します。視聴中の番組情報をクリップボードにコピーするコマンドもあります。

## 拡張

| ID | 種類 | 内容 |
| --- | --- | --- |
| `send-capture` | sink | キャプチャ保存時に画像と番組情報を送信します |
| `notify-events` | hook | 録画完了をテキストで通知します。`notify_capture_saved` を有効にするとキャプチャ保存もテキストのみで通知します |
| `copy-post` | command | 視聴中の番組情報を本文テンプレートで整形し、クリップボードにコピーします |

画像付きで送る場合は `send-capture` を使い、`notify_capture_saved` はオフのままにしてください。両方を有効にすると 1 回のキャプチャで 2 件投稿されます。

## 設定

| キー | 既定値 | 説明 |
| --- | --- | --- |
| `webhook_url` | なし | 送信先 URL |
| `mode` | `discord` | `discord`: `multipart/form-data` で `payload_json` と `files[0]` を送信 / `generic-json`: JSON で送信（画像は `capture.dataBase64`） |
| `username` | `marin` | 投稿者名 |
| `message_template` | `{work} {episode} {subtitle}\n{service}` | 本文。`{work}` `{episode}` `{subtitle}` `{program}` `{service}` `{broadcastTime}` `{tags}` `{filename}` を置換し、空になった行は削除します |
| `include_tags` | `true` | テンプレートに `{tags}` がない場合、タグをハッシュタグとして最終行に付けます |
| `notify_recording_finished` | `true` | 録画完了を通知します |
| `notify_capture_saved` | `false` | キャプチャ保存をテキストのみで通知します |
| `allowed_services` | `[]` | 送信対象の放送局名。空なら全放送局。全角/半角と空白の違いは無視して比較します |

## 送信先ホストの制限

marin の `permissions.hosts` は manifest に固定されるため、送信できるのは `discord.com`、`discordapp.com`、`localhost`、`127.0.0.1` のみです。`ptb.discord.com` など他のホストへ送るには `plugin.toml` の `hosts` を編集してください。

## generic-json の送信例

```json
{
  "event": "recording-finished",
  "username": "marin",
  "content": "録画完了: 番組名\n放送局: TOKYO MX\n長さ: 1:00\nファイル: test.ts",
  "recording": { "path": "/rec/test.ts", "filename": "test.ts", "durationMs": 60000 },
  "program": { "name": "番組名", "service": "TOKYO MX", "broadcastTime": "..." },
  "enrichment": null
}
```

`event` は `capture`、`capture-saved`、`recording-finished` のいずれかです。

## 動作確認

```sh
marin-plugin validate webhook-share
marin-plugin run webhook-share --ext send-capture --settings '{"webhook_url":"http://127.0.0.1:8765/hook"}'
marin-plugin run webhook-share --ext notify-events --settings '{"webhook_url":"http://127.0.0.1:8765/hook"}' \
  --event '{"type":"recording-finished","path":"/tmp/test.ts","durationMs":60000}'
marin-plugin run webhook-share --ext copy-post --input '{"program":{"name":"番組名","service":"TOKYO MX"}}' --json
```
