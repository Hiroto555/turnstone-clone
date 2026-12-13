# Core Runtime

Node 22.24 でリポジトリのルートから `pnpm build`。プロファイルはローカルディスクに置き、
Main がプロファイルごとの単一起動を保証する。Renderer にはポートもトークンも渡さない。

## 巡回予定と時計の変更

通常巡回の基準時刻を世代と一緒に保存する。時計が戻り、基準時刻が未来になった場合だけ、
次の確認時に世代を進めて旧応答を無効化し、そこから通常の間隔を取り直す。新規登録・再開直後の
初回は即時実行のまま。スリープなどで過ぎた期限は引き直さず、復帰時に一度だけ巡回する。
停止中は巡回しない。延期した予定と、基準の記録がない旧予定は時計補正の対象にしない。

## PR 詳細の 404

詳細の 404 は削除とは限らない。1 巡で累計 2 件になったらその場で停止し、現在の走査世代に限り
監視ごとに停止した PR 番号を保存する。次の通常巡回では新しい一覧を 1 回だけ読み、停止位置の
後ろから未登録の詳細を取得し、末尾で先頭へ戻る。停止位置の PR が一覧から消えたら現一覧の
先頭から取得する。保存した番号だけを根拠に通信することはない。

順番はリポジトリ固定の監視に属し、認証の切替後も引き継ぐ。権限と待機期限は各 GET の直前に
別途確認する。404 が 1 件でも残る巡回は成功時刻を進めず、全件成功したときに停止位置を消す。

## GitHub の待機期限

通常の巡回予定とは別に、同一プロファイルの同じ GitHub REST 認証（トークンの SHA-256
識別子、匿名は別枠）で最も遅い待機期限を保存する。トークンを交換した場合や同じ利用者の
別トークンとの利用枠の共有は判別できない。Desktop では GET を行う単一起動の Main が
手動プレビュー・定期巡回共通の期限を Vault ディレクトリに保存し、Core には期限だけを伝える。
Core に直接 Reader を渡す場合は SQLite を使う。走査が失効しても、受信した制限は残す。

旧 DB の次回予定だけでは、時計の巻き戻しと実際の制限（例：ともに 24 時間先）は区別できない。
初回移行時の予定を各監視の下限として保ち、停止・再開で短縮しない。旧記録に接続情報はなく、
そこから別監視・手動取得の待機期限を復元することはできない。

相対秒数は受信時から計算し、絶対時刻の差には有効な応答 Date を優先する。既存の
待機上限は 24 時間。同じプロファイル・接続では、壁時計と経過時計の両方の期限を確認する。
macOS と Linux で OS の起動識別子を取得できれば、同じ OS 起動中は GET を行うプロセスを
再起動しても経過時計の期限を引き継ぐ。接続ごとにハッシュ化した起動識別子と期限を
SQLite の同じ行、または Vault の `.deadline.clock` に保存する。以前の壁期限はそのまま読める。
OS 再起動後、起動識別子が取得できない環境でのプロセス再起動後、旧版の記録では壁期限だけを使う。
時計を進めて再確認したときも、巡回予定には受信時の壁期限を使い、残り時間を足し直さない。
受信時より時計が戻った場合や、休止中に経過時計が止まる環境では待ち過ぎることがある。
保存前に失われた応答は復元できない。Vault の壁期限と経過期限は別々に置き換えるため、
その間に Main が止まった場合も壁期限しか残らないことがある。

## 独立起動

Node の親プロセスから `@turnstone/core-runtime/main`（ビルド先 `dist/main.js`）を
`fork` し、非公開 IPC で `{type:'start', dataDir, token}` を送る。
`dataDir` は絶対パス、`token` は起動ごとに `randomBytes(32).toString('hex')` で生成する。
`{type:'ready', port}` を受け取ってから `http://127.0.0.1:<port>` に接続する。
起動失敗は `{type:'error', code:'startup_failed'}` またはプロセス終了。
`{type:'stop'}`、IPC 切断、SIGTERM で停止する。終了の確認には子の exit を使う。

この入口は単独テスト用で、標準の mock は最後の入力を返す。未注入の実モデルは
`auth_required`、Brain は HTTP 404 となり、Routine の自動走査も行わない。
本体との結合時は以下の起動関数にアダプターを渡す。

## アダプターの注入

```ts
import { startRuntime } from '@turnstone/core-runtime';

const runtime = await startRuntime({
  dataDir, token,
  providers: [provider],
  brain: createBrainStore(dataDir),
  scheduler: store => new PullRequestScheduler(reader, store),
});
// runtime.port で待受中
await runtime.close();
```

- 共有契約の HTTP/SSE を使用する。全リクエストに Bearer、POST には JSON と
  `Idempotency-Key` が必要。同じ操作の再送ではキーと入力を維持する。
  SSE はスレッドごとに、適用済みの最後のイベント ID を `Last-Event-ID` に指定する。
  画面状態を失った場合は `getThread` の一覧と cursor から再開する。
- 通常の親には同期 `delegate(run)` で `{stepKey, childBotId, prompt}` 単体または
  1〜8 件の配列を返せる。stepKey は集合内で一意、入力合計は UTF-8 で 256 KiB まで。
  全成功時は指定順で結果を要約する（複数結果の指示文込みで 1 MiB まで）。
  一件でも失敗・隔離されたら未完の兄弟とその子孫を停止し、親も失敗にする。
  Routine は従来どおり登録済みの単一の委任先を使う。
- `store.delegate(lease, steps, batchKey?)` は同じキーと同じ計画なら既存の子を返す。
  省略時は stepKey 集合をキーにする。同じ stepKey 群を次の世代でも使う場合は、
  別の固定 batchKey を渡す。lease の attempt は計画の識別子ではない。
  子の終端結果を保存後、`reconcile()` が最後の結果の消費と親の再予約を同時に確定する。
  単一配信の対象は SQLite の最終メッセージであり、外部モデルの呼出回数ではない。
- `approve(request, signal)` を注入すると、親・子・再試行ごとのモデル呼出前に
  明示的な許可が必要になる。保存済みの予定は実行条件であり、操作承認ではない。
  MCP 書き込みの承認はモデルの許可とは独立している。
- `createCliProvider` は信頼済みの POSIX アダプター専用。stdin に ProviderRequest を
  JSON 1行で渡し、stdout で ProviderEvent を1行ずつ受け取る。標準エラーは保存しない。
  子孫を専用プロセスグループから離脱させない。Linux の PID 1 には init が必要。
  Core 自体の強制終了時は OS のプロセス監督も併用する。再起動後に古い PID を使って終了しない。

## MCP 外部書き込みと復旧

既定では無効。信頼済みホストが `@turnstone/providers` の `registerMcpWrites` で
接続先と公開フィールド、承認経路、実行計画を登録する。

```ts
const runtime = await startRuntime({
  dataDir, token,
  mcp: registerMcpWrites({
    target: 'calendar', account: 'work', version: 'v1',
    transport: { kind: 'http', endpoint, token: getCredential },
    tools: [{ name: 'schedule', kind: 'external-write', input: { day: 'integer' } }],
    knownSecrets, approve: askForWriteApproval,
  }, run => plans.get(run.id)), // { tool: 'schedule', arguments: { day: 12 } } または undefined
});

const pending = runtime.store.listUncertainOperations();
const row = runtime.store.getOperation(id);
await runtime.store.reconcileOperation(id, lookupExternalStatus);
```

- 計画は再起動しても同じ run に同じ操作を割り当てる。通常のモデル呼び出しの代わりに、
  委任しない run ごとに固定の 1 枠を使う。Routine とその子、合流後の要約は対象外。
  モデルの出力を計画や承認に使わない。`McpSandbox` がその試行・入力専用の許可を要求する。
- `runtime.sqlite`（WAL / FULL）の `external_operations` に保存するのは公開 ID、
  入力ハッシュ、状態、公開受領参照、試行番号、時刻のみ。資格情報や引数、応答本文は保存しない。
  `knownSecrets` は照会時も含め、ホストが保持する秘密を返すこと。
- 送信権を確保した試行の所有者が消失、失効、取消となった場合、未確定の送信は
  `uncertain` とし、再送せず run は `delivery_uncertain` で失敗する（取消は取消のまま）。
  起動時に MCP が未登録でも復旧する。別の有効な試行は回収しない。
- 照会はホスト専用の読み取り処理。元の run が実行中なら `conflict` となるので、終了後に照会する。
  受理を確認した場合だけ
  `{state:'confirmed', externalRef}`、効果なしと確定した場合だけ `{state:'failed'}`、
  それ以外は `{state:'uncertain'}` を返す。照会だけでは run を再開しない。

## 検証

初回起動時に旧プロファイルは SQLite の単一取引で v2 に移行する。更新前に Core を停止し
プロファイルをバックアップする。移行後は旧 Core で開かない。

`pnpm test packages/core-runtime` は実 SQLite とループバックを使う。
再起動試験ではその場でコンパイルした Core を別プロセスで実行し、委任・子の取得・
子の完了・最終回答の各 COMMIT 直後に SIGKILL する。通常の停止経路は使用しない。
