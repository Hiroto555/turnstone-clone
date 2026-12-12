# Turnstone 朝の引き継ぎ｜2026-12-13

**03:44 JST に固定した Linux 検証対象**：[f6d02f18090d1eb09e21db623e8921bd8b8be4d2](https://github.com/Hiroto555/turnstone-clone/commit/f6d02f18090d1eb09e21db623e8921bd8b8be4d2)（#36 統合直後の main）。[計画 §6](../Turnstone-overnight-plan.md) に沿った途中記録で、朝の最終版や配布判定ではない。

**Linux で型検査・lint・全試験・ビルド・初回起動を確認。** 子の承認待ちで Core を強制終了しても、次の自動巡回後に残った親の回答は 1 件。GitHub とモデルは模擬応答。管理 macOS は別の SHA の記録で、Mac 実機・実認証・配布は未検証。

## 1. Mac で起動し、外部に送らずデモする

Git・nvm が使えるターミナルで、既存の作業を変更せずに検証版を開く。初回は依存パッケージと Electron の取得に通信が必要。API キー・GitHub トークン・Codex はデモには不要。

```sh
git clone https://github.com/Hiroto555/turnstone-clone.git turnstone-morning
cd turnstone-morning
git switch --detach f6d02f18090d1eb09e21db623e8921bd8b8be4d2
nvm install && nvm use                 # .nvmrc: 22.24.0
corepack enable
pnpm --version                         # 10.34.10
pnpm install --frozen-lockfile
```

**初めて使う Mac** なら `pnpm desktop` でビルドし、Electron と Core を起動する。

**既存のプロファイルがある場合や不明な場合** は、通常起動の代わりに次を使う。既存の定期実行や DB の自動移行を避けるため、空のディレクトリを指定する。再起動時は同じターミナルで最後の行だけ繰り返す。

```sh
demo=$(mktemp -d)
pnpm build
pnpm --filter @turnstone/desktop start --user-data-dir="$demo"
```

1. 左下の「接続済み」はローカル Core との接続。BOTS 右の「＋」→ 名前「Writer」→「Mock · ローカルデモ」→「作成する」。
2. 「新規スレッド」→「朝の確認」と入力 →「依頼を確認」→「承認して実行」。同じ文の返信が 1 件、実行ツリーに `completed` が出ればよい。通常の Mock 会話は最後の入力を返すだけで、モデルの推論ではない。
3. 「Brain」→「共有 Brain」と「Writer の記憶」でそれぞれ「項目を追加」し、別の文を「変更を保存」。別の Mock Bot から共有の文だけが見えることを確認する。Mac で完全終了するには ⌘Q を使う。

**模擬 2 子の並列委任**：空のプロファイルに Mock Bot を「操作性担当」「復旧担当」「まとめ役」の順で作る。「まとめ役」で「新規スレッド」→「並列委任デモ」→ 委任先 2 体を確認して「承認して実行」。親は `waiting_for_child` のまま「1 / 2 完了」を経て、レビュー結果が 1 件にまとまる。⌘Q で正常終了し、同じプロファイルで再起動後に親と同じスレッドを選び、回答が 1 件のままか確認する。

**新着 PR → 子の調査 → Core 再起動 → 親の要約 → 次の自動巡回** は、アプリ終了後に次の自動デモで再現する。通常画面で実際のリポジトリを登録しない。

```sh
pnpm test:e2e morning-pr.spec.ts
```

[試験](../tests/e2e/morning-pr.spec.ts) が使い捨てのプロファイルに模擬 PR #42 を投入し、子の送信承認待ちで **Core だけ** を強制終了する。リース満了後に同じ子の試行 2 に進み、子・親を別々に承認すると、親の `Answer 2` だけを表示する。1 分間隔の次の巡回成功後も会話に重複がないことを自動検査する。手動で再送しない。単独実行の合格条件は端末の `1 passed`。

Desktop の調査材料は対象リポジトリの **PR 番号・タイトル・著者**。[一覧・詳細とも Main で本文を空にする](../apps/desktop/src/auth.ts) ため、PR 本文は Core やモデルに送らない。差分レビューや本文要約ではない。[汎用 Scheduler](../packages/providers/src/routines.ts) に本文付きデータを直接渡す試験とは異なる。

## 2. 実行結果と検証範囲

### Linux｜f6d02f1（今回の再検証）

Ubuntu 22.04.5 x86_64、Node 22.24.0、pnpm 10.34.10、Electron 44.12.2、Playwright 1.65.0。上記 SHA の新規 detached worktree で開始し、既存の `node_modules`・ビルド成果物・アプリデータは使っていない。pnpm ストアは再利用した。以下は [CI](../.github/workflows/ci.yml) 相当のローカル実測値で、失敗・スキップは各テスト群とも 0。03:49 JST の終了時点でも main は同じ SHA だった。

| 実行順（リポジトリ直下） | 結果 | 内訳・観測点 |
|---|---|---|
| `pnpm install --frozen-lockfile` | 成功 | ロックファイル変更なし |
| `pnpm typecheck` | 成功 | パッケージの事前ビルド、型検査ともに成功 |
| `pnpm lint` | 成功 | ESLint 警告 0 |
| `pnpm test` | 33 ファイル、332/332 | 単体・結合の合算。shared 9/9、Brain 53/53、Core 78/78、Providers 135/135、Desktop 57/57 |
| `pnpm test:chaos` | 8 ファイル、92/92 | **実装版 58**（runtime 15、fanout 10、Core 並列委任 3、操作台帳 1、Brain 12、routine 12、auth 5）＋**参照版 34**。参照版は製品の検証に数えない |
| `pnpm build` | 成功 | 4 パッケージと Desktop の TypeScript・Vite ビルド。配布物の作成ではない |
| `xvfb-run -a pnpm test:e2e` | 5 ファイル、14/14 | [委任](../tests/e2e/delegation.spec.ts) 4、[朝のデモ](../tests/e2e/morning-pr.spec.ts) 1、[定期実行](../tests/e2e/routines.spec.ts) 3、[接続設定](../tests/e2e/settings.spec.ts) 3、[ワークスペース](../tests/e2e/workspace.spec.ts) 3 |
| `pnpm desktop`（Xvfb） | 起動・終了を確認 | 空の設定ディレクトリで日本語の初期画面、左下「接続済み」、`runtime/runtime.sqlite` 作成、ウィンドウを閉じて終了コード 0 |

Linux の日本語表示には Noto Sans CJK JP を一時指定した。D-Bus 接続エラーと Node の SQLite 実験機能警告が出た。OS の鍵保管庫が使えたという意味ではない。

### Playwright で確認した操作

- **委任**：完了順が逆でも合流は 1 回／兄弟停止で親の回答なし／隔離された子自身の下書きを開く／3 回のクラッシュ後は自動再試行を止め、依頼の見直し・再承認で再送。
- **朝のデモ**：§1 の復旧後、次の自動巡回でも親の回答は 1 件。模擬 GitHub は一覧・詳細・一覧の GET 計 3 回、模擬モデルは子と親の計 2 回。
- **定期実行**：取消・拒否で送信なし／再走査しても親の回答だけ 1 件／委任中の SIGKILL 後に下書きと SSE の続きから復帰。
- **接続設定**：鍵のロック解除後に再取込不要／模擬ログインと再読込後の IPC 公開範囲／GitHub の取得は GET のみで本文を除外し、タイトル内の模擬秘密を非表示。
- **ワークスペース**：復帰と再読込中の更新を重複なく反映／Bot・スレッド間で下書きを分離／共有・個別 Brain の保存と外部編集時の競合表示。

### 修正前の記録（比較用）

[#35 統合直後の 527d700a92ad3955e656dbbe8c2d7631060942f6](https://github.com/Hiroto555/turnstone-clone/commit/527d700a92ad3955e656dbbe8c2d7631060942f6) では、一覧の境界が変動し続ける試験の模擬ストアに `generation` がなく、`claim` も旧仕様の `true` を返した。型検査は TS2741・TS2322、通常試験は期待した `invalid_response` の前に入力検証で失敗し 331/332。ビルド・カオス 92/92・E2E 14/14 が成功しても全検査合格ではない。

### 管理 macOS｜別時点の検証記録（Lead 共有）

[1b873d6b317bf34554dd768a747bc774daa3a020](https://github.com/Hiroto555/turnstone-clone/commit/1b873d6b317bf34554dd768a747bc774daa3a020)、macOS 26.6.2 (25G83)、Apple M4 Pro の仮想 arm64 環境。Node 22.24.0、pnpm 10.34.10 でビルドし、空のプロファイルから日本語で初回起動。模擬 2 子への並列委任後、正常終了して再起動し、親を選ぶと回答 1 件が復元された。今回の Linux 検証版を Mac で再試験した結果ではない。録画は非公開。

### 何が実物で、何を置き換えたか

- **実プロセス・実データ**：[通常の再起動試験](../packages/core-runtime/test/restart.test.ts) と [カオス試験](../tests/chaos/README.md) は Node の SIGKILL、SQLite WAL、ループバック HTTP/SSE、Brain の実ファイルを対象とする。委任の確定前・確定直後・子の取得後・子の完了後・親の最終確定後で停止し、再入力なしで復旧と再起動後の重複を検査した。カオス試験の一部は時計を制御する。
- **実 Electron、外部は模擬**：[Playwright](../tests/e2e/desktop.ts) は sandbox 有効の Electron、Renderer、IPC、Core を使用。[サービスの代替](../tests/e2e/providers.ts) と [偽 Codex](../tests/e2e/codex.mjs) で GitHub・OpenAI の HTTP 応答、鍵保管・クリップボード・確認ダイアログ・ブラウザ認証を模擬した。復帰通知も擬似発火。[429 と再開](../packages/providers/test/routines.test.ts) は模擬 HTTP での試験。
- **未検証**：Mac 実機の起動・スリープ復帰・Keychain、公式 OAuth と実モデルの応答、実 GitHub の PR 取得、外部サービスへの書き込み、電源断、署名・公証・配布更新。単一配信の対象は SQLite と画面の**最終回答**で、外部 API の呼び出し・課金が必ず 1 回という保証ではない。

### 統合した変更と限界（f6d02f1 時点）

| PR | 確認できたこと | 限界 |
|---|---|---|
| [#29](https://github.com/Hiroto555/turnstone-clone/pull/29) | [実 Core の並列委任](../tests/chaos/live-core-fanout.test.ts) は SIGKILL 後も 3 子を一度だけ合流。[MCP 操作台帳](../tests/chaos/live-operations.test.ts) は受理直後の停止で結果不明を `uncertain` に保ち、自動再送せず照会で確定 | [書き込みは既定で無効](../packages/core-runtime/README.md)。モデル送信とは別承認。受信側はローカル模擬 HTTP |
| [#31](https://github.com/Hiroto555/turnstone-clone/pull/31) | [一覧のページ境界](../packages/providers/test/github.test.ts) を再読し、101・102・202 件から途中で 1 件減る場合に残りを回収。最大 3 走査・一覧計 1,000 リクエスト | 同一時点の一覧は保証しない。停止中に開閉した PR は open 一覧では回収できない |
| [#32](https://github.com/Hiroto555/turnstone-clone/pull/32) | [朝の E2E](../tests/e2e/morning-pr.spec.ts) が親の回答と次回自動巡回後の状態を比較 | PR 登録後、子の承認待ちでの停止。走査途中の障害や実サービスは対象外 |
| [#33](https://github.com/Hiroto555/turnstone-clone/pull/33) | [巡回復旧の調査](research/round4-routine-recovery.md) が遅延応答、待機期限、部分失敗、時計補正の再現条件を整理 | 1b873d6 基準の調査文書。対策案や追加試験は合格実績ではない |
| [#35](https://github.com/Hiroto555/turnstone-clone/pull/35) | SQLite に走査世代を保存。[停止・再開の競合試験](../tests/chaos/live-routine.test.ts) で次回予定が同時刻でも旧世代の詳細・成功・制限応答による登録や時刻更新を拒否 | 発行済み GET を取り消す仕組みではなく、制限期限の永続化とも別 |
| [#36](https://github.com/Hiroto555/turnstone-clone/pull/36) | [ページ境界試験の模擬ストア](../packages/providers/test/github.test.ts#L48-L65) を世代付きの巡回に合わせ、変動が続く場合の GET 9 回・成功記録 0 回・`invalid_response` を確認 | テスト用データのみの修正。本番の巡回処理や合格条件は変更なし |

**未統合の課題**（#33 の再現記録。今回の実測値ではない）

1. **429 の待機短縮**：監視停止・再開後に Reader も作り直すと、120 秒の待機が 1 秒に縮み得る。通常予定と制限期限を分け、再起動後も期限前の GET が 0 件か確認する。
2. **詳細 404 で後続停止**：2 件目が毎回 404 だと 3 件目へ進めない。個別の失敗を記録し、他の未登録 PR を回収できるようにする。
3. **時計の巻き戻し**：壁時計を 24 時間進めて走査後に戻すと、次回予定が約 24 時間先に残る。制限期限を縮めず通常予定だけを再計算できるか確認する。

## 3. OSS の事例から実装・回帰試験に反映したこと

20 以上の OSS を扱う調査から、この SHA で実装側の試験まで確認できたものを抜粋した。調査中の提案や参照実装だけの合格は含めない。背景：[CLI・SSE](research/track1-agent-harness.md)／[永続実行](research/track2-durable-execution.md)／[Brain](research/track3-brain-files.md)／[認可](research/track4-electron-auth-mcp.md)／[常駐 Bot](research/track5-direct-clones-unknowns.md)／[複数委任と操作台帳](research/round3-multibot-mcp-packaging.md)。

| 上流の事例 | Turnstone で守る条件 | 合格した回帰試験 |
|---|---|---|
| [Orca #63880](https://github.com/stablyai/orca/pull/63880) 古い全文が削除を取り消す | 3-way マージと削除記録で、通知を逃した削除 A は復活させず更新 B を残す | [Brain](../tests/chaos/brain.contract.ts) の再起動・古い提案の再送 |
| [Orca #63517](https://github.com/stablyai/orca/pull/63517) 配達済みでも再起動後に子が動かない | 保存済みの委任とリースから再開。回答行と対応イベントは各 1 件 | [実 Core](../tests/chaos/live-runtime.test.ts) の 5 停止点、上記の Electron デモ |
| [Orca #59210](https://github.com/stablyai/orca/pull/59210) 子の決着と親のターン終了が競合 | 待機と失敗を分離し、子の結果を一度だけ消費 | [親のターン終了](../tests/chaos/runtime.contract.ts) を子の作業中・確定後・消費後に挿入 |
| [Codync #949](https://github.com/leepokai/Codync/pull/949) 引き受け中の停止が抜ける | 取得直後に取り消した実行の遅い完了・再試行を拒否 | [取得後の取消](../tests/chaos/runtime.contract.ts) |
| [Goose #12632](https://github.com/aaif-goose/goose/pull/12632) 子の実行順、[Orca #56273](https://github.com/stablyai/orca/pull/56273) 返信管理の差し戻し | 子集合をまとめて確定し、旧 DB の未処理分も一度だけ合流 | [複数委任](../tests/chaos/live-fanout.test.ts) の移行・登録・合流中に SIGKILL。子は 0 または 3 件 |
| [Goose #7834](https://github.com/aaif-goose/goose/pull/7834)／[LangGraph #9483](https://github.com/langchain-ai/langgraph/pull/9483) SSE 再接続 | 依頼を再投入せず、最後に適用した ID から購読 | [SSE](../tests/chaos/sse.contract.ts) の途中フレーム・502・EOF・再生中の追記、[画面再読込](../tests/e2e/workspace.spec.ts) |
| [Nod #1994](https://github.com/n8n-io/nod/pull/1994) 予定の承認が将来の操作許可になる | 予定保存と実行許可を分離。子・再試行・親ごとに承認 | [実行権限](../packages/core-runtime/test/worker.test.ts) と [親の拒否](../tests/chaos/live-routine.test.ts) |
| [Nuphos #2506](https://github.com/nuphos/nuphos/commit/0fcd8fc5644f6b0037b4692d3365098dd739ad6b) 切替前の応答を破棄／[Orca #55636](https://github.com/stablyai/orca/pull/55636) 停止済みの処理が再開する問題 | 旧世代の応答を捨て、新しい走査は止めない | [停止・再開の競合](../tests/chaos/live-routine.test.ts) で、同じ次回予定でも新しい走査だけが PR を登録 |
| [Rakazo #8604](https://github.com/elie222/rakazo/pull/8604) 古い質問の再混入／[Nuphos #5419](https://github.com/nuphos/nuphos/pull/5419) 再開時の全履歴取得 | PR の依頼を過去の会話から分離。通常会話の再開は直近の確定分に限り、保存履歴は切り捨てない | [定期実行・履歴](../tests/chaos/live-routine.test.ts) と [入力の分離](../tests/e2e/routines.spec.ts) |
| [Open WebUI #30426](https://github.com/open-webui/open-webui/pull/30426) 更新競合／[LobeHub #14928](https://github.com/lobehub/lobehub/pull/14928) 更新再送の撤廃 | 汎用 OAuth 更新器は 20 並列で更新 1 回。応答喪失・保存失敗後は同じ世代を再送しない | [OAuthOwner](../tests/chaos/live-auth.test.ts) と [障害注入](../tests/chaos/auth.contract.ts)。公式 Codex の実更新ではない |
| [Cherry Studio #18650](https://github.com/CherryHQ/cherry-studio/pull/18650) 直列化した設定から秘密が漏れる／[Electron #40330](https://github.com/electron/electron/pull/40330) IPC の公開制限 | 構造化ログ・履歴・再配信から模擬秘密を除外し、Renderer に操作別 API だけを公開 | [出力先ごとの検査](../tests/chaos/live-auth.test.ts) と [IPC 公開面](../tests/e2e/settings.spec.ts) |
| [Nod #804](https://github.com/n8n-io/nod/pull/804) 送信結果不明時の二重実行 | 操作台帳は送信権確保後の不明状態を未送信に戻さない | [操作台帳単体](../packages/providers/test/operation-ledger.test.ts) の 4 停止点・復旧 2 回と [実 Core](../tests/chaos/live-operations.test.ts) で再送なし |

## 4. 朝に本人が行う公式ログイン確認と次の優先課題

**未実施。許可された本人だけが、デモとは別の空のプロファイルで行う。** ログイン状態の確認で止め、チャット送信・定期実行・API キー登録は不要。

1. [公式 Codex CLI](https://developers.openai.com/codex/cli/) を用意し、アプリを起動するターミナルで `command -v codex` と `codex --version` を確認。Mac のキーチェーンを解除し、§1 の別プロファイル手順で起動する。
2. 「接続設定」→ **ChatGPT Subscription** の「未接続」→「ChatGPT でログイン」。システムブラウザの認可開始先が `https://auth.openai.com/oauth/authorize` であることを確認し、本人が認証する。URL のクエリ・コード・トークン・個人情報は記録しない。
3. 「ブラウザでの認証を待っています…」から**同じカード**が「接続済み」に変わることを確認。⌘Q で終了し同じプロファイルで再起動して再確認する。「接続を解除」後に「未接続」に戻るまでを別々に記録する。
4. 「利用不可」なら CLI の PATH・バージョンとキーチェーンを確認して「再確認」。「認証期限切れ」なら「再ログイン」。待機のままなら「キャンセル」し、5 分の上限や中断後の状態を記録する。別の認証方式に切り替えて成功扱いにしない。

[Desktop](../apps/desktop/src/auth.ts) はプロファイル専用の `CODEX_HOME` で [公式 app-server](../packages/providers/src/codex-rpc.ts) に ChatGPT ログインと keyring 保存を委ねる。[完了通知とアカウント種別](../packages/providers/src/codex.ts) を照合するため、普段の CLI のログイン状態や OpenAI API カードの「キー保存済み」は合格の証拠にならない。

**次の優先順**

1. §2 の未統合課題は 429 の期限保持から着手し、再起動前後の HTTP 回数で検証する。
2. Mac 実機で §1 と上の認証・再起動・解除を確認し、OS・CPU・CLI 版と各結果だけを記録する。
3. スリープ復帰と子の承認待ちを組み合わせ、再接続後の下書き・重複・再承認を実機で確認する。
4. 別途許可を得た場合のみ、読み取り専用 GitHub と実モデルの疎通を分けて確認する。料金・送信対象を確認するまで実行しない。

**朝の最終更新**：`git fetch origin main` → `git worktree add --detach ../turnstone-final origin/main` → 新しい作業ツリーで `git rev-parse HEAD` と `git status --short` を確認。§1 の Node・pnpm を使い §2 を上から再実行する。終了時に `git ls-remote origin refs/heads/main` と照合し、時刻・冒頭と起動例の SHA・各件数（参照版は分離）・実機結果・未検証事項を一緒に更新する。先端が動いたら結果を流用せず旧 SHA の記録として残す。失敗時はコマンド・試験名・再現条件を残し、試験を削除・緩和しない。
