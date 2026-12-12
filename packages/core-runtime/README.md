# Core Runtime

Node 22.24 でリポジトリのルートから `pnpm build`。プロファイルはローカルディスクに置き、
Main がプロファイルごとの単一起動を保証する。Renderer にはポートもトークンも渡さない。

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
- 通常の親には任意の同期 `delegate(run)` で `{stepKey, childBotId, prompt}` を返せる。
  Routine は登録済みの委任先を使う。子の結果は親が消費するまで未解決の委任として残る。
  単一配信の対象は SQLite の最終メッセージであり、外部モデルの呼出回数ではない。
- `approve(request, signal)` を注入すると、親・子・再試行ごとのモデル呼出前に
  明示的な許可が必要になる。保存済みの予定は実行条件であり、操作承認ではない。
  この Core には外部書込ツールも、モデルからの承認経路もない。
- `createCliProvider` は信頼済みの POSIX アダプター専用。stdin に ProviderRequest を
  JSON 1行で渡し、stdout で ProviderEvent を1行ずつ受け取る。標準エラーは保存しない。
  子孫を専用プロセスグループから離脱させない。Linux の PID 1 には init が必要。
  Core 自体の強制終了時は OS のプロセス監督も併用する。再起動後に古い PID を使って終了しない。

## 検証

`pnpm test packages/core-runtime` は実 SQLite とループバックを使う。
再起動試験ではその場でコンパイルした Core を別プロセスで実行し、委任・子の取得・
子の完了・最終回答の各 COMMIT 直後に SIGKILL する。通常の停止経路は使用しない。
