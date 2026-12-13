# Turnstone

専門の違う Bot に同じ依頼を送り、進捗と回答を一つの会話で追える、ローカル中心のデスクトップアプリです。Electron 上でチャット、共有・個別の Markdown メモ（Brain）、GitHub のプルリクエストの定期確認を扱えます。

## 空の環境で試す

Mac でインストールとビルドが済んでいれば、[Turnstone-Demo.command](scripts/Turnstone-Demo.command) をダブルクリックして起動できます。毎回、新しい一時フォルダを使います。

開発版です。通常起動では保存済みの定期実行が再開し、データベースも更新されます。まずは一時プロファイルで試してください。依存関係の取得にはネットワークが必要です。

Node.js は [`.nvmrc`](.nvmrc) の 22.24.0、pnpm は [`package.json`](package.json) の 10.34.10 を使います。Mac または Linux でリポジトリのルートから実行します。

```sh
pnpm install --frozen-lockfile
pnpm build
demo=$(mktemp -d) && pnpm --filter @turnstone/desktop exec electron --user-data-dir="$demo" .
```

1. 初回画面で **デモチームを作成** を選ぶと、まとめ役・操作性担当・復旧担当と空の会話ができます。
2. **並列委任デモ** で内容を確認し、**承認して実行** を押します。担当ごとの完了と、まとめ役が返す一つのレビュー結果を確認できます。狭いウィンドウでは **進捗** で実行ツリーを開きます。
3. 好きな文章を入力し、**委任先を選択** で最大8体を指定します。**選択を反映** → **依頼を確認** → **承認して実行** で送信します。次の依頼では再び自分で宛先を選びます。

デモ用の Mock は外部の API キーを使いません。通常の文章は入力を返し、並列委任デモでは決められた内容を返します。実モデルで推論する場合は「接続設定」を確認し、対応するプロバイダーの Bot を作成してください。外部モデルの実行時には、指示・会話・Brain・委任結果などが送信対象になる場合があります。送信ごとにアプリが確認します。

終了後に同じデータで試すときは、同じターミナルで次のコマンドを使います。一時プロファイルは OS による削除の対象です。

```sh
test -d "$demo" && pnpm --filter @turnstone/desktop exec electron --user-data-dir="$demo" .
```

普段使いのプロファイルで起動するコマンドは `pnpm desktop` です。

## 開発を再開する

[最新の引き継ぎ](docs/RELAY_HANDOFF.md) に統合範囲・検証結果・次の作業を記載しています。[システム構成](docs/ARCHITECTURE.md) と [以前の引き継ぎ](docs/MORNING_HANDOFF.md) も参照できます。

```sh
pnpm typecheck
pnpm lint
pnpm test
CI=true pnpm test:chaos
pnpm build
pnpm test:e2e
```

画面のない Linux 環境では最後に `xvfb-run -a pnpm test:e2e` を使います。テストでは一時プロファイルと模擬サービスを使います。
