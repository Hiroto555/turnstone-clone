# Turnstone 開発の引き継ぎ

2026年12月13日 · 次に開くブランチは `codex/turnstone-relay-20261213` です。通常プロファイルでは保存済みの処理が再開するため、[空の環境で試す手順](../README.md) から始めてください。

## 再開する人へ

新しい環境では、[専用ブランチ](https://github.com/Hiroto555/turnstone-clone/tree/codex/turnstone-relay-20261213) を新しいディレクトリに取得してください。既存の作業ツリーにある未コミットの変更はそのまま残せます。

```sh
git clone --branch codex/turnstone-relay-20261213 --single-branch https://github.com/Hiroto555/turnstone-clone.git turnstone-relay
cd turnstone-relay
git fetch origin main:refs/remotes/origin/main
git log --oneline --left-right origin/main...HEAD
```

同じ Mac では、作業中のブランチと変更を先に確認します。引き継ぐ範囲は Git に入ったコードと文書です。未公開の作業ディレクトリ、会話、API キー、端末の Brain・データベースは含みません。

```sh
git status -sb
git rev-parse HEAD
git log --oneline --first-parent -20
git diff --stat 07f12aa..HEAD
```

公開時点ではテスト環境を調整した `454bafb` の次に、この案内を含む文書のコミットが1件あります。文書の3ファイルは `README.md`、`docs/MORNING_HANDOFF.md`、`docs/RELAY_HANDOFF.md` です。後から実装が増えていないか、次のコマンドで照合できます。

```sh
git diff --name-status 454bafb..HEAD
git rev-parse HEAD
git ls-remote origin refs/heads/codex/turnstone-relay-20261213
```

## 統合した範囲

GitHub の main は `07f12aaa0946a5a3808f00bb55bc27c4672b678b`。12月13日16時29分（日本時間）に6件の PR が開いており、各先端が取り込み済みの履歴と一致することを確認しました。下表の6本を順に取り込んだ地点は `e85404d` です。各 PR の元のコミットも履歴に含まれます。このブランチで再度同じ修正を適用する必要はありません。

| PR | 取り込んだ先端 | 内容 |
| --- | --- | --- |
| [#48](https://github.com/Hiroto555/turnstone-clone/pull/48) | `5408a8a` | 親プロセスが終了した後の旧 Core による子の再取得を防止 |
| [#49](https://github.com/Hiroto555/turnstone-clone/pull/49) | `9ad2667` | Codex 接続状態の二重照会を解消 |
| [#50](https://github.com/Hiroto555/turnstone-clone/pull/50) | `4027d84` | 連続した詳細 404 の後も次の PR を巡回 |
| [#51](https://github.com/Hiroto555/turnstone-clone/pull/51) | `2008f1e` | [朝の引き継ぎと調査記録](MORNING_HANDOFF.md) |
| [#52](https://github.com/Hiroto555/turnstone-clone/pull/52) | `71e875a` | 同一プロセス内の GitHub 429 待機期限 |
| [#53](https://github.com/Hiroto555/turnstone-clone/pull/53) | `4cca3ef` | PR プレビューの権限エラー・待機表示 |

## 追加実装と検証の入口

* **チャット**　初回にローカルの3体を準備できます。デモ作成の各操作は同じキーで再試行できます。中断後は Core の Bot 一覧を読み直し、承認画面と実行時の委任先を同じ順序に揃えます。準備中に開いた共有 Brain の編集もそのまま続けられます。スレッドを切り替えた場合や一時的な Core 切断では、編集中の文章と選んだ相手をメモリ上に保持します。アプリの終了・再読み込みで下書きは消えます。[初回操作](../tests/e2e/demo-team.spec.ts) ・ [委任先選択](../tests/e2e/recipient-draft.spec.ts) ・ [再接続](../tests/e2e/continuity.spec.ts)
* **手動委任**　`startRun` の任意フィールド `childBotIds` に1〜8体を指定できます。画面上は Bot の登録順、API は渡された順を維持します。元の依頼と宛先を同じ SQLite トランザクションに記録し、再起動後も既存の委任・集約処理を使います。親自身・重複・未登録の宛先を拒否します。各 Bot に同じ依頼が渡り、複製した依頼で MCP の書き込みを繰り返しません。[Core の試験](../packages/core-runtime/test/manual-delegation.test.ts) ・ [Electron の試験](../tests/e2e/manual-delegation.spec.ts)
* **外部への送信**　外部モデルは従来の送信ごとの承認を維持します。手動委任の集約時は元の依頼と各担当名・回答を最後の依頼にまとめ、JSON で境界を区別します。必要な入力が 256 KiB を超えて一部が切り捨てられる場合は、親の送信前に `oversized_summary` で止まります。応答途中の不正な終端も成功扱いにしません。
* **Brain**　外部で同時編集された文章を残し、競合した提案は別項目に複製・移動できます。削除済み ID を再利用しません。未公開の保存が失敗したときは、一時ファイルを消す前にジャーナルの意図を撤回します。すでに保存結果を確定できない古い記録の自動修復は行いません。[競合時の画面操作](../tests/e2e/brain-conflict.spec.ts) ・ [保存中断の試験](../packages/brain/test/atomic.test.ts)
* **定期実行**　一覧の古い応答による上書きを防ぎました。模擬 GitHub の 429 に対し、同一 OS 起動中はプロセスをまたいで経過時間を照合します。時計が動いてもプレビューの待機表示を更新します。OS の再起動後や起動識別子を取れない環境では保存した実時刻の期限が基準になります。スリープ中に経過時計が止まる OS では待機が長引くことがあります。[別プロセスの試験](../apps/desktop/test/cooldown.test.ts) ・ [表示の試験](../tests/e2e/routine-race.spec.ts)
* **復旧と承認**　階層化した委任で失効した親の承認を再利用できないようにしました。Mac でも旧 Core の停止、親終了、別 Core での復旧、承認・拒否を確認可能にしました。[旧 Core の復帰試験](../tests/e2e/orphan-core.spec.ts)

## 画面の確認ポイント

1. [初回のデモ](../README.md) を実行します。操作性担当と復旧担当の片方が先に終わった時点で、右側の進捗が「1 / 2 完了」になり、会話には返答待ちの担当が表示されます。両方が終わると回答は1件です。
2. 「委任先を選択」で名前やモデルを検索し、1体選んで下書きを入力します。別のスレッドを開き、元に戻って宛先と本文が残ることを確認します。承認画面を閉じても送信されません。
3. ウィンドウを幅 680px まで縮めて、右上の「進捗」と「会話に戻る」を切り替えます。左上のメニューから Brain、定期実行、接続設定へ移動できます。接続設定では AI モデルと GitHub の登録状態を分けて表示します。

## 統合版の検証記録

アプリの実装は `ae5d43450df4d97c3ed6e2f528c3683bae7e56d0`、その後の Mac 用テスト環境の調整まで含めた先端は `454bafbf94bb24e23f4b9a98dd88c283b0aba9e9` です。macOS 26.6.2（arm64）、Node.js 22.24.0、pnpm 10.34.10、Electron 44.12.2 で [README の手順](../README.md) を使用しました。以下は実装の先端に対する一巡分の測定です。試験環境の調整でアプリのソースやアサーションの期待値は変更していません。

| 項目 | 結果 |
| --- | --- |
| 型チェック・Lint・ビルド | 成功 |
| 通常の試験 | 42ファイル、460件成功 |
| 障害注入・復旧試験 | 10ファイル、97件成功 |
| 実 Electron での操作試験 | 35件成功（約5.9分） |
| **合計** | **592件成功** |

デモのスレッド作成が中断された後に別の Bot を追加する例と、準備中に共有 Brain を編集する例を、それぞれ修正前と修正後で試しました。[2件の再現テスト](../tests/e2e/demo-team.spec.ts) は両方とも修正前に失敗し、修正後に成功しました。

初回は再接続バナーとナビゲーションの両方に一致する検査があったため、接続状態とバナーを別々に確認するようにしました。修正後に全35件が通っています。

Mac の画面を共用した試験では、模擬 GitHub キー登録中に別ページが表示された例と、検査済みの Bot 名に1文字増えていた例がありました。入力元は特定できていません。[試験の起動処理](../tests/e2e/observe.mjs) に限り、Mac で実ウィンドウを非表示にし、通常のキーやクリックを受け取らないことを確認しています。操作の検査には Playwright と実際の Electron レンダラーを使っています。対象ケースの追加試験は分離前が5回中4回、分離後が10回中10回の成功です。

分離後の通し試験では、起動直後のウィンドウ非表示の判定が1件だけ早すぎました。画面の初期化後、入力操作に入る前に非表示とフォーカス不可の両方を検査するよう修正しました。該当する設定の保存・再読み込みを再試験して5回中5回成功しました。以上の追加試験は上表に加算していません。

Mac 上で実際の Electron、SQLite、Core の再起動を使っています。アプリからの GitHub 読み取り、外部モデルや Codex CLI との通信、復帰通知は模擬です。GitHub の公開リポジトリの参照照合は別途実施しました。OS の実スリープと実アカウントでのログイン・送信は未実施です。公開後の [GitHub Actions の結果](https://github.com/Hiroto555/turnstone-clone/actions?query=branch%3Acodex%2Fturnstone-relay-20261213) はこの件数に含みません。

## 次に確認すること

1. 最新の main と各 PR の先端を比較します。別の履歴で統合された場合は差分を確認し、検証をやり直します。既存の PR を一括で閉じたり、main を差し替えたりする必要はありません。
2. 実機のスリープと復帰を、子の承認待ちに重ねます。下書き、承認画面、回答、二重送信の有無を確認します。合成の復帰イベントと OS の実際のスリープを区別してください。
3. 実アカウントの利用を許可された環境では、[以前の認証確認手順](MORNING_HANDOFF.md) に従い ChatGPT ログイン・再起動・解除を確認します。実際の GitHub 読み取りとモデルへの送信は、対象・料金・送信内容を確認して個別に実施してください。認証コードやキーを記録しないでください。
