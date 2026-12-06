# Discord Rich Presence

marin で視聴中の番組を Discord のアクティビティ（「〜を視聴中」）に表示します。ローカルの Discord クライアントと IPC ソケット（`discord-ipc`）で通信します。

## 表示内容

| 項目 | 内容 |
| --- | --- |
| アクティビティ名 | Discord アプリケーション名 |
| 1 行目 (`details`) | 作品名と話数（例: `灯台守のマリン #7`）。作品情報がない場合は番組名 |
| 2 行目 (`state`) | サブタイトル · 放送局 · 再生状態（`LIVE` / `録画再生` / `ファイル再生` / `一時停止中` / `録画中`） · 次の番組 |
| 時間 | ライブ: 番組の開始・終了時刻。ファイル: 再生位置から計算した経過・残り時間 |

作品名・話数・サブタイトルは enricher プラグイン（例: syobocal-enricher）の結果を使います。

## セットアップ

1. [Discord Developer Portal](https://discord.com/developers/applications) で **New Application** を作成します。アプリケーション名が Discord 上のアクティビティ名になります（例: `テレビ`）。
2. **General Information** の **Application ID** をコピーします。
3. 画像を表示する場合は **Rich Presence → Art Assets** に画像をアップロードし、アセット名を控えます（既定値は `marin`）。
4. marin の **設定 → プラグイン → Discord Rich Presence** で `Discord Application ID` に手順 2 の値を入力し、必要なら `大きい画像のキー` にアセット名を入力します。
5. `Discord 視聴状態同期`（hook）を有効にします。

Discord のユーザー設定 **アクティビティのプライバシー → アクティビティ状態を表示する** がオンになっている必要があります。

## 設定

| キー | 既定値 | 説明 |
| --- | --- | --- |
| `client_id` | なし | Discord Application ID |
| `show_service` | `true` | 放送局名を表示 |
| `show_episode` | `true` | 作品名の後ろに話数を表示 |
| `show_subtitle` | `true` | サブタイトルを表示 |
| `show_timestamps` | `true` | 経過・残り時間を表示（一時停止中は非表示） |
| `show_when_paused` | `true` | オフにすると一時停止中はアクティビティを消去 |
| `show_file_playback` | `true` | オフにするとライブ視聴中のみ表示 |
| `show_next_program` | `false` | 次の番組名を表示 |
| `privacy_mode` | `false` | 番組名・作品名・サブタイトル・次の番組を隠し「テレビ視聴中」と表示 |
| `large_image_key` | `marin` | Art Assets のアセット名または画像 URL。空欄で画像なし |
| `large_image_text` | `marin` | 画像のツールチップ |

## 拡張

- **Discord 視聴状態同期**（hook）: 番組・作品情報・再生状態・録画の変化と 15 秒ごとの tick でアクティビティを更新します。内容が変わらない場合は送信しません。Discord が起動していない場合は 5 秒から 60 秒まで間隔を倍にしながら再接続します。
- **Discord RPC ステータス**（panel）: 接続状態、送信中の内容、最終更新時刻、エラーを表示します。「再接続」と「アクティビティを消去」ボタンがあります。消去すると、再接続するまで同期を停止します。
- **Discord RPC 再接続**（command）: すぐに再接続して現在の状態を送信し、結果を通知します。

プラグインを無効にするか marin を終了すると、アクティビティを消去して接続を閉じます。

## 権限

- `ipc = ["discord-ipc"]`: Discord クライアントの IPC ソケット（`discord-ipc-0`〜`9`）への接続
- `program = true`: 番組情報・作品情報の読み取り
- `notify = true`: 再接続コマンドの結果通知
