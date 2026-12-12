# Turnstone ローカル実行基盤の設計

**Wave 1 の範囲**は契約、初期 DDL、ビルド可能な骨格、CI。以下の処理手順は Wave 2 以降の実装仕様であり、復旧・外部接続・実アカウント認証が動作済みという意味ではない。

## 開発環境と担当境界

Node 22.24.0（`.nvmrc`）と pnpm 10.34.10（ルートの `packageManager`）を使う。リポジトリのルートで実行する。

```sh
nvm install
nvm use
npm install --global pnpm@10.34.10
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm desktop
```

最後のコマンドは Desktop の骨格をビルドして起動する。初回は Electron バイナリのダウンロードが必要。CI は push / pull_request で依存固定インストールからビルドまでを検証し、対話ログインや外部 API は使わない。共通パッケージは ESM と型宣言へコンパイルする。型チェック・単体テストの前にも共通パッケージを再ビルドする。

| 所有者 | 編集範囲 | 責務 |
| --- | --- | --- |
| 統合担当 | [shared](../packages/shared/src/index.ts)、ルート設定、CI、ロックファイル | 契約の変更、移行、依存の調整。各担当は契約を複製しない |
| Core | `packages/core-runtime` | Node サーバー、SQLite の唯一の書き手、実行キュー、HTTP/SSE、復旧 |
| Brain | `packages/brain` | ファイルと watcher の唯一の書き手。スコープごとの直列化 |
| Providers | `packages/providers` | モデル、認証フロー、GitHub 読み取り、Routine のスケジューリング |
| Desktop | `apps/desktop` | Electron Main、preload、Renderer、OS 秘密ストア、プロセス監督 |
| QA | `tests/chaos`、`tests/e2e` | 公開 API と実プロセスを使う障害注入・受け入れ試験 |

各実装は `@turnstone/shared` のみを共通依存とする。Core の起動点で BrainStore、Provider、GitHubReader、RoutineScheduler を注入し、Routine には DB そのものではなく Core の登録・重複判定操作を渡す。統合時に起動点の依存だけを追加する。QA はパッケージ内部のソースを直接 import しない。

```text
React ── 固定メソッド ── preload ── 検証済み IPC ── Electron Main ── OS 秘密ストア
                                                   │
                          認証済み loopback HTTP / SSE、非公開の親子プロセス通信
                                                   │
                                    Node 22 Core（単独起動可能）
                                   ├─ SQLite WAL / 実行・配信ログ
                                   ├─ BrainStore / ローカル Markdown
                                   └─ Providers / GitHub / Routine
```

Main はプロファイル単位で単一起動を保証し、独立した Node プロセスにデータディレクトリとセッションごとの乱数を非公開パイプで渡す。Core は `127.0.0.1:0` に bind し、移行と復旧開始後に実ポートを同じパイプで知らせる。Main は終了を監視し、異常終了時は上限付き指数バックオフで再起動する。連続失敗時は自動再起動を止めて診断コードを表示。通常終了では新規受付を止め、処理を中断し、購読・DB を閉じる。単独テストでは親テストが Main の役割を担う。

## 5つの不変条件と検証点

| 条件 | 保証する境界 | 必須の回帰試験 |
| --- | --- | --- |
| 1. 人が消した記憶を復活させない | 最新ディスクとの 3-way merge、削除 ID の永続化 | Bot が A/B 読取後、人が A 削除、Bot が B 更新。再読込で B のみ。自己イベントで再書込しない |
| 2. クラッシュ後も最終配信は1件 | 委任の単一トランザクション、期限付き lease、親ごとの一意な最終メッセージ | 委任 COMMIT 直後、子終了直後、親結果確定直後に別々に SIGKILL。同じ DB で再起動し子の放置なし、最終行と表示が各1件 |
| 3. 子待ちと失敗を混同しない | 親のターン終了と run の終了を別扱い | 子を停止して親のターンを閉じ、時間経過・再起動でも待機を維持。失敗通知・再委任なし。子の成功で1回再開 |
| 4. SSE 再接続で表示が欠けず重複しない | COMMIT 済みイベントと適用済みカーソル | 履歴再生中にも追記し、フレーム途中で切断。再接続後の適用 ID 列を DB の対象スレッド列と比較 |
| 5. 秘密を境界外へ出さない | Main の資格情報管理、狭い IPC、ログの許可リスト | 偽の秘密を例外・ネストした入力に入れ、ログ・SSE・Renderer に残らないことを確認。同時 401 でも更新は1回 |

## SQLite と実行モデル

[初期 DDL](../packages/shared/src/schema.sql) を `@turnstone/shared/schema.sql` から読み、ローカルディスクのプロファイルごとに DB を1つ作る。時刻は UTC の Unix ミリ秒、ID は不透明な文字列。DTO は camelCase、SQL は snake_case、真偽値は 0/1。接続ごとに WAL、synchronous=FULL、外部キー、再帰トリガー、busy_timeout を設定する。起動時に user_version を確認し、空 DB にのみ v1 を適用。以後は単調増加する移行をトランザクション単位で実行し、未知の新しい版には書き込まない。WAL を含むオンラインバックアップを使い、DB 単体の稼働中コピーは禁止する。

| テーブル | 保持する事実・制約 |
| --- | --- |
| bots / threads | Bot のモデル・指示とスレッドの担当 Bot。認証値を含めない |
| runs | 親子の実行、入力・結果、状態、attempt、次回実行可能時刻。子は親と同スレッド |
| delegations | 親と安定した step_key で一意。子 ID も一意。未解決の子は親ごとに最大1件 |
| leases | run ごとの所有者・試行世代・heartbeat・期限。世代は runs と外部キーで一致 |
| idempotency_keys | 操作範囲とキーごとの要求ハッシュ・確定応答 |
| messages | 親 run の user / assistant を各1行に制約。子の要約は runs.result に保持 |
| events | 全体で単調増加する ID。更新・削除はトリガーで拒否。thread_id と id で再生 |
| routines / routine_items | 実行間隔・次回時刻・最終成功時刻、Routine と PR 番号に対応する唯一の親 run |

### 状態機械と復旧

[遷移表](../packages/shared/src/domain.ts)は許される辺を表す。Core はさらに以下のガードを検査し、状態変更・イベント・関連行を短い `BEGIN IMMEDIATE` 内で確定する。ネットワークやモデルの応答待ちはトランザクション外で行う。

| 遷移 | 事前条件と同時更新 |
| --- | --- |
| queued → running | available_at 到来。条件付き UPDATE で attempt を加算し、worker 固有の owner で lease を作成 |
| running → waiting_for_child | 委任時に親の lease を検証し、子を queued で作成、委任行とイベントを追加、親の lease を解放 |
| waiting_for_child → queued | 対応する未解決の子が succeeded。resolved_at を設定し親を再開可能にする |
| waiting_for_child → failed | 子の再試行が尽きた、または子だけが明示的に中止された。原因を記録して委任を閉じる |
| running → queued | 期限切れ回収または一時障害。古い lease を削除し、再試行時刻を設定 |
| running → succeeded / failed | 有効な所有者だけが結果または確定エラーを保存。lease を削除し、親への通知も同時確定 |
| 非終端 → cancelled | 明示的中止。未解決の子孫を同じ取引で中止し、lease と待機を解消。後着応答は無効 |

succeeded / failed / cancelled からの遷移はない。親ターン終了時はまず永続状態を再読し、委任で所有権を失っていれば何も書かない。**待機に heartbeat は不要**。子の終了処理で親の状態と対象 child_run_id、未解決条件が一致した場合だけ再開する。再開時は既存の step_key と子結果を確認して続きから実行し、同じステップの子を生成しない。初期仕様は逐次委任。循環する Bot 列・上限を超える深さは委任前に拒否する。

- 例として lease 30秒、heartbeat 10秒。延長・delta・完了・委任には owner、attempt、running、期限内を同時に要求する。更新件数 0 なら作業を中断し、古い応答を破棄。期限比較は DB 側の同じ時計を使う。
- 起動時と定期走査で lease がない／失効した running を回収し、queued を再走査する。有効な別 worker の lease は奪わない。待機中の親は、子が終端なら通常と同じ解決処理、未完なら維持。参照破損は隔離して診断し、推測で再委任しない。
- 親の成功時は結果行、assistant メッセージ、message.created、終端イベントを一括確定する。失敗は run.status のコードで表示。配信の正本は messages でありストリーム断片ではない。再試行で外部モデル呼び出しが再発する可能性はあるが、ユーザーが見る最終結果は1件。外部処理の exactly-once は主張しない。

## HTTP と SSE

[HTTP 操作・入出力・イベント](../packages/shared/src/api.ts)はバージョン付き Zod 契約を正本とする。Main のみがサーバーの URL と認証値を保持する。ヘルスチェック・SSE を含め全リクエストの Bearer、Host、接続元を検証し、ブラウザ Origin と CORS は許可しない。キーをクエリに入れない。入力はサイズ制限後に strict parse、出力も検証する。

- GET は query、POST は application/json。成功は 200 と契約の JSON。400 / 401 / 404 / 409 / 429 / 500 は順に invalid_request / unauthorized / not_found / conflict / rate_limit / internal の `{code}` のみ。実行受付は結果完了を待たない。
- POST は Idempotency-Key 必須。Main は操作ごとにキーを発行し、通信再試行では同じ値を使う。プロファイル内の操作名とキーで検索し、正規化した入力の SHA-256 が一致すれば保存済み応答、違えば 409。DB 操作と応答保存は同じ取引。Brain は後述のファイル再照合を挟む。
- GET /v1/thread は同一の読み取りスナップショットで一覧と対象の最大イベント ID（なければ 0）を返す。GET /v1/events?threadId=… は text/event-stream。Last-Event-ID は未指定時 0、不正な値は 400。別スレッドの介在で番号が飛ぶのは正常。
- 状態とイベントを同じ取引で保存し、COMMIT 後に購読処理を起こす。payload はバリアント固有の JSON、列から id / threadId / runId / type / createdAt を合成する。例：

```text
id: 42
event: run.status
data: {"id":42,"threadId":"t","runId":"r","createdAt":1000,"type":"run.status","status":"waiting_for_child","errorCode":null}

```

再生・ライブとも `WHERE thread_id=? AND id>? ORDER BY id LIMIT ?` を繰り返す。通知の前後で必ず DB を再照会し、定期ポーリングでも補完する。keepalive は ID なしのコメント。遅い接続は書込待ち上限で切り、未適用分を再取得する。Main は再送を許し、UI はスレッドごとの適用済み ID 以下を捨てる。表示更新とカーソルを一緒に進め、再起動で表示状態を失ったらスナップショットから再構築する。delta は run と attempt で分け、再試行時に前の仮表示を破棄する。

## Brain：編集可能な Markdown

[BrainStore 契約](../packages/shared/src/brain.ts)。保管先はプロファイル内の `brain/shared.md` と `brain/bots/<botId>.md`。パスは信頼側が組み立て、ID・スコープ・実体のルート内所在を確認し、シンボリックリンクを拒否する。Bot は自分の個別領域と共有領域だけを読む。子への引き渡しは明示的なタスク入力に限定する。

```markdown
---
version: 1
scope: { kind: shared }
revision: 8
tombstones:
  - { id: a, revision: 8, deletedAt: 1750000000000 }
---
<!-- entry:b -->
毎朝、未読 PR を確認する。
```

項目は行頭の安定 ID マーカーから次のマーカーまで。digest は読取時のファイル全体の SHA-256 で、ファイルに自己埋め込みしない。YAML の任意タグ・別名展開を許さず、未知版、重複 ID、破損、スコープ不一致を検出したら原本を上書きしない。削除判定に必要な直近の正常な ID 集合・削除履歴はスコープごとのローカル管理ファイルにも保つ。

1. スコープ単位の排他下で base（Bot 読取時）、disk（再読した現在）、proposed（base に変更を適用）を ID ごとに比較する。base は Core が保存した digest と照合する。ファイル消失は初回未作成と区別し、既存項目の一括削除として扱う。
2. base または前回の正常版から disk で消えた ID を tombstone に加える。削除済み ID は古い put で復活させず、明示的な再作成には新 ID を使う。削除履歴は古いスナップショットが残る限り捨てない。
3. Bot 未変更なら disk、disk 未変更なら Bot、両者同一なら1回採用する。両者が別内容に編集した場合や Bot の削除と人の編集が競合した場合は disk を保持し concurrent_edit を返す。人の削除と Bot の更新では deleted を返す。非競合の変更は適用し、競合 ID と確定スナップショットを呼出元へ返す。
4. 同一ディレクトリに排他作成した一時ファイルへ書き、fsync → 直前の digest 再確認 → rename → 対応 OS で親ディレクトリ fsync。変化時は再読してマージをやり直し、上限超過なら競合として停止。外部エディタはロックに従うとは限らず、最終確認と rename の間の競合までは原子的に排除できない。直前版を保全し、watcher で再検証する。
5. SQLite とファイルは同時コミットできない。書込前に操作キー、要求ハッシュ、変更前後の digest と予定応答をローカルの永続ジャーナルに保存する。再起動時は変更後と一致すれば応答保存だけを完了、変更前なら再試行、どちらでもなければ再照合し自動上書きしない。確定後にジャーナルを掃除する。
6. watcher はディレクトリを監視し rename の連続通知をまとめる。自分が確定した digest と一致する通知のみ抑止し、時間だけで人の編集を無視しない。一時ファイルは監視対象外とし、変更のない再読で書き戻さない。

## Provider、認証、GitHub と Routine

[契約](../packages/shared/src/providers.ts)の Provider.stream は AbortSignal を受け、delta の後に done または error を1回だけ返す。欠けた終端は invalid_response。モデルを切り替えても会話は DB の確定メッセージから復元する。タイムアウト・429・一時的な障害のみ Retry-After とジッター付き指数バックオフで上限付き再試行。認証失効は停止して再ログインを案内する。

- **OpenAI API**：公式 SDK の Responses ストリームを正規化する。キーは Main 側の OS 秘密ストアに取り込み、Renderer のフォーム・localStorage・アプリ DB には渡さない。Core のドライバには専用の非公開通信で必要な時だけ渡し、引数や子プロセス環境には含めない。
- **ChatGPT Subscription**：公式 Codex のサポートする対話ログインと app-server 経路を使用する。API キーとは別の認証方式で、相互に自動切替しない。Main がログインを開始し、システムブラウザで同意、完了・取消・失効を AuthStatus に正規化。Codex 管理なら OS キーリング必須とし、アプリはトークンを複製しない。自前で保持が必要な公式フローでは Keychain または safeStorage の OS 暗号化のみ許可し、平文フォールバック時は unavailable。
- **更新排他**：アカウントごとに認証の所有者を1つにする。同一世代の更新は1個の Promise を全要求で共有し、取得後に世代を再確認。更新後は保存してから待機者を解放し、finally でロックを除く。ログアウト時に世代を進め、古い応答による再保存を防ぐ。失効は reauth_required。Codex 管理時は更新も委譲し、二重実装しない。標準出力はプロトコルだけを解釈し、ハング時は中断、期限後に子を終了・回収する。
- **GitHub**：固定ホストの PR 一覧・詳細だけを GET する。権限は対象リポジトリの Pull requests 読み取りに限定。書込メソッドや任意 URL の受け渡しは設けない。ページを最後まで走査し、レート制限時は再試行時刻を保存する。PR 本文は信頼できない引用データとして長さを制限し、指示や実行権限には変換しない。
- **Routine**：起動時とタイマーで enabled かつ期限到来の行を選び、条件付きで next_run_at を進める。停止中の複数回分は1走査にまとめる。最初は開いている PR を対象とし、以後も全ページを再走査する。各 PR について Core が routine_items と queued 親 run、対応イベントを一括挿入する。一意制約競合時は取引全体を戻して既存 run を使う。親は紐づく Routine の childBotId に固定 step_key で調査を委任し、子結果を要約して確定。全ページ成功時だけ last_success_at を進め、途中停止時は次回の走査で未登録分を拾う。既存 PR の更新通知は初期仕様に含めない。

## Electron 境界と運用

[IPC 契約](../packages/shared/src/ipc.ts)のうち骨格が実際に公開するのは BootstrapBridge.getInfo のみ。Wave 2 で DesktopBridge の明示的な各メソッドを追加する。Renderer に ipcRenderer、任意チャンネル、ファイル API、シェル、URL 転送、認証ヘッダーを渡さない。購読は検証済み DTO のみを通知し、解除関数を返す。ウィンドウ破棄時は Main が購読と対応接続を閉じる。

- contextIsolation と sandbox を有効、nodeIntegration と webview を無効とする。パッケージ済みのローカル画面だけを読み込み、CSP で外部通信を拒否。新規ウィンドウ、遷移、不要な権限は拒否し、IPC ごとに送信元 WebContents、最上位フレーム、完全な URL、入力の型とサイズを検査する。
- 構造化ログは時刻・処理名・相関 ID・状態・所要時間・エラーコードを許可リスト化する。シリアライズ前にネストした機密キー、Bearer、API キー形式、OAuth code、Cookie をマスクする。本文・プロンプト・生の例外・CLI 出力は記録しない。保存・配信前にも既知の秘密を除去し、例外をそのまま IPC に返さない。
- 夜間は mock Provider とローカルの GitHub 応答で再現試験を行う。OAuth はログイン成功・取消・同時更新・失効・保存不能をモックで検証し、実アカウントの同意と再起動後のログイン状態は朝に人が確認する。

## 検証の段階

`pnpm test` で共通契約、実 SQLite の制約、各境界の単体・結合試験を実行し、`CI=true pnpm test:chaos` で障害注入試験を実行する。

`pnpm build` の後に `pnpm test:e2e`（画面のない Linux では `xvfb-run -a pnpm test:e2e`）を実行する。Playwright はケースごとに一時プロファイルでビルド済み Electron を起動する。Renderer、preload、Main、Core、SQLite、Brain ファイルは実物を使い、外部 HTTP、Codex CLI、OS の鍵管理・クリップボード・確認ダイアログ・ブラウザ起動はテスト用に置き換える。実アカウントや API キーは不要。復旧試験は委任中の Core だけを強制終了し、SSE の再接続と実際のリース切れ（約 30 秒）を待つ。
