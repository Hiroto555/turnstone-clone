# OSS 回帰試験と実パッケージの障害注入

リポジトリのルートで Node 22.24.0、pnpm 10.34.10 を使う。外部サービス、認証情報、Electron は不要。

```sh
pnpm install --frozen-lockfile
pnpm test:chaos
```

専用の Vitest 設定で shared、core-runtime、brain、providers を依存順にビルドする。通常の `pnpm test` はこのディレクトリを収集しないため、CI でも別ステップとして実行する。
`reference.test.ts` の合格は**試験と参照実装の確認**であって、製品の合格ではない。

## 実装版

`pnpm test:chaos live-` は実装版だけを実行する。Core は SQLite とループバック HTTP/SSE、Brain は実ファイルと chokidar を使う。各プロセスはビルドしたパッケージを読み込む。
OAuth の鍵ストア・発行元、GitHub の HTTP 応答、モデル・再開 RPC はローカルの模擬境界に置き換える。UI の検証対象はデスクトップ本体ではなく取得用 HTTP レスポンス。

`*.contract.ts` の関数は、対象を引数に取って同じ Vitest の試験を登録する。
新しい `*.test.ts` から必要な関数だけを呼び、公開 API への変換と障害注入をアダプタに置く。
登録例は [Brain の実装版](./live-brain.test.ts) を参照。

参照版と実装版を同時に走らせる。実装が未対応のときに参照版へ自動で切り替えない。
試験ごとに新しい一時プロファイルを使い、再起動時だけ同じものを開く。監視や接続の終了処理は `onTestFinished` に登録する。

| 登録関数 | アダプタ側の仕事 | 回帰の判定点 |
| --- | --- | --- |
| `brainContracts` | `createBrainStore(profileDir)` の公開 `BrainStore`、外部エディタ、監視の排出、正本への書込計数、停止点を提供 | [Track 3](../../docs/research/track3-brain-files.md)：未通知の削除、再送、同サイズの編集と復元、別スコープの同じ ID |
| `publicationContracts` | 一時ファイルの書込関数と同期・公開の通知を注入 | 短い書込と進捗ゼロ。SIGKILL はプロセス停止であり電源断ではない |
| `recoveryContracts` | 下記の子プロセス経由で停止・起動し、再生元と購読者を渡す | [Track 2](../../docs/research/track2-durable-execution.md)：実 WAL の親子、未解決の委任、イベントと最終メッセージ、画面適用列 |
| `workerContracts` | 実行キューを手動駆動。初期時計 1000 ms、lease 100 ms。start は指定 ID の queued 行とその状態イベントを用意。自動走査は止める | 親ターン終了と子決着の前後、取消、別接続の再取得、古い世代の副作用 |
| `sseContracts` | 同じキューと `Replay`（指定スレッド・ヘッダーに対する生バイト列）、`Subscribe`（表示への適用）を渡す。常時接続は対象の末尾を読み終えたら閉じる | [Track 1](../../docs/research/track1-agent-harness.md)：部分フレーム、再接続失敗、正常 EOF、再生中の追記、別スレッドの欠番 |
| `authContracts` | 模擬 IdP と世代だけを持つ模擬鍵ストアを注入。再起動では同じストアで別の更新担当を作る。診断は加工前の入力と最終出力の観測点を接続 | [Track 4](../../docs/research/track4-electron-auth-mcp.md)：20 並列、消費後の応答喪失、保存失敗、ログアウト競合、ログ・UI・履歴・再配信への漏出 |
| `routineContracts` | 保存済み予定と現時点の権限を分け、模擬 GitHub・Provider・再開 RPC に接続 | [Track 5](../../docs/research/track5-direct-clones-unknowns.md)：保存承認と操作許可、再開と履歴取得、古い質問と今回の PR |

### 子プロセスの停止点

`killAt` は fork した試験用 Node に IPC で `{ type: 'start', dataDir, point, now }` を送り、
指定点の通知を受けてから SIGKILL し、終了シグナルを検査する。待ち時間で停止位置を推測しない。
実装版のラッパーでは `startRuntime` にモック Provider、委任先と同期的な `onCommit` を渡す。
対象イベントで `process.send(point)` の直後に処理を止める（参照版の `checkpoint` 参照）。
`beforeCommit` のみ COMMIT **前**の別フックが必要。通常の ready 通知や HTTP 応答を停止点にしない。

| point | 停止時点 |
| --- | --- |
| beforeCommit | 委任を変更したが未確定 |
| delegated | 委任 COMMIT 済み、子の取得前 |
| claimed | 子の lease 取得後、結果保存前 |
| settled | 子の成功確定後、親の再開前 |
| final | 親の最終結果と会話行の確定後、配信前 |

モックの子結果は `review #42`、親は `summary: review #42`。起動時は新規入力を送らず、同じ
`dataDir/runtime.sqlite` で走査が落ち着くまで待つ。`probe.ts` は別の読み取り専用接続で共有 DDL を検査する。
配信 1 回は会話上の最終回答の保証で、外部モデルの呼出し回数ではない。
