# Turnstone 朝の引き継ぎ｜2026-12-13 初版

**03:20 JST 時点の検証対象**：[`main` の d093207cff41c991f861cc1ad06cd1f15366327b](https://github.com/Hiroto555/turnstone-clone/commit/d093207cff41c991f861cc1ad06cd1f15366327b)。[計画 §6](../Turnstone-overnight-plan.md) に沿った途中記録で、朝の最終版や配布判定ではない。

Linux で初回起動を確認した。親子委任中に Core を強制終了しても、再起動後に会話に残った親の回答は **1 件だけ**。GitHub とモデルは模擬応答。Mac 実機と公式アカウントは未検証。

## 1. Mac で起動し、外部に送らずデモする

Git・nvm が使えるターミナルで、既存の作業を変更せずに検証版を開く。初回は依存パッケージと Electron の取得に通信が必要。API キー・GitHub トークン・Codex はデモには不要。

```sh
git clone https://github.com/Hiroto555/turnstone-clone.git turnstone-morning
cd turnstone-morning
git switch --detach d093207cff41c991f861cc1ad06cd1f15366327b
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
2. 「新規スレッド」→「朝の確認」と入力 →「依頼を確認」→「承認して実行」。同じ文の返信が 1 件、実行ツリーに `completed` が出ればよい。Mock は最後の入力を返すだけで、モデルの推論ではない。
3. 「Brain」→「共有 Brain」と「Writer の記憶」でそれぞれ「項目を追加」し、別の文を「変更を保存」。別の Mock Bot から共有の文だけが見えることを確認する。Mac で完全終了するには ⌘Q を使う。

**新着 PR → 子の調査 → 再起動 → 親の要約**は、アプリを終了後に次の自動デモで再現する。通常画面で実際のリポジトリを登録しない。

```sh
pnpm test:e2e routines.spec.ts -g 'SIGKILL during delegation'
```

[試験](../tests/e2e/routines.spec.ts) が使い捨てのプロファイルに模擬 PR #42 を投入し、子の送信承認待ちで **Core だけ**を強制終了する。「再接続中」→「接続済み」、親は `waiting_for_child`、実時間 30 秒のリース満了後に同じ子の試行 2、子・親を別々に承認し、親の `Answer 2` だけを表示する。手動で再送しない。端末の `1 passed` が合格条件（Linux では `xvfb-run -a` を前置して単独再実行も合格）。

## 2. 実行結果と検証範囲

Ubuntu 22.04.5 x86_64、Node 22.24.0、pnpm 10.34.10、Electron 44.12.2、Playwright 1.65.0。上記 SHA の新規 detached worktree で開始し、既存の `node_modules`・ビルド成果物・アプリデータは使っていない。pnpm ストアは再利用した。以下は [CI](../.github/workflows/ci.yml) 相当のローカル実測値で、失敗・スキップは各テスト群とも 0。

| 実行順（リポジトリ直下） | 結果 | 内訳・観測点 |
|---|---|---|
| `pnpm install --frozen-lockfile` | 成功 | ロックファイル変更なし |
| `pnpm typecheck` / `pnpm lint` | ともに成功 | パッケージの事前ビルド、型検査、ESLint 警告 0 |
| `pnpm test` | 32 ファイル、306/306 | 単体・結合の合算。shared 9、Brain 53、Core 66、Providers 123、Desktop 55 |
| `pnpm test:chaos` | 6 ファイル、85/85 | **実装版 51**（runtime 15、fanout 10、brain 12、routine 9、auth 5）＋**参照版 34**。参照版は製品の検証に数えない |
| `pnpm build` | 成功 | 4 パッケージと Desktop の TypeScript・Vite ビルド。配布物の作成ではない |
| `xvfb-run -a pnpm test:e2e` | 3 ファイル、9/9 | [定期実行](../tests/e2e/routines.spec.ts) 3、[接続設定](../tests/e2e/settings.spec.ts) 3、[ワークスペース](../tests/e2e/workspace.spec.ts) 3 |
| `pnpm desktop`（Xvfb） | 起動・終了を確認 | 空の設定ディレクトリで初期画面、左下「接続済み」、`runtime/runtime.sqlite` 作成、ウィンドウを閉じて終了コード 0。上記の別プロファイル起動も確認 |

初回の仮想画面では日本語が四角になり、Noto Sans CJK JP を一時的に指定して日本語表示を確認した。D-Bus 接続エラーと Node の SQLite 実験機能警告が出た。OS の鍵保管庫が使えたという意味ではない。

### Playwright で確認した操作（各行 3 件とも合格）

- **定期実行**：取消・拒否で送信なし／再走査しても親の回答だけ 1 件／委任中の SIGKILL 後に下書きと SSE の続きから復帰。
- **接続設定**：鍵のロック解除後に再取込不要／模擬ログインと再読込後の IPC 公開範囲／GitHub の取得は GET のみで本文を除外し、タイトル内の模擬秘密を非表示。
- **ワークスペース**：復帰と再読込中の更新を重複なく反映／Bot・スレッド間で下書きを分離／共有・個別 Brain の保存と外部編集時の競合表示。

### 何が実物で、何を置き換えたか

- **実プロセス・実データ**：[通常の再起動試験](../packages/core-runtime/test/restart.test.ts) と [カオス試験](../tests/chaos/README.md) は Node の SIGKILL、SQLite WAL、ループバック HTTP/SSE、Brain の実ファイルを対象とする。委任の確定前・確定直後・子の取得後・子の完了後・親の最終確定後で停止し、再入力なしで復旧と再起動後の重複を検査した。カオス試験の一部は時計を制御する。
- **実 Electron、外部は模擬**：[Playwright](../tests/e2e/desktop.ts) は sandbox 有効の Electron、Renderer、IPC、Core を使用。[サービスの代替](../tests/e2e/providers.ts) と [偽 Codex](../tests/e2e/codex.mjs) で GitHub・OpenAI の HTTP 応答、鍵保管・クリップボード・確認ダイアログ・ブラウザ認証を模擬した。復帰通知も擬似発火。[429 と再開](../packages/providers/test/routines.test.ts) は模擬 HTTP での試験。
- **未検証**：Mac の起動・スリープ復帰・Keychain、公式 OAuth と実モデルの応答、実 GitHub の PR 取得、電源断、署名・公証・配布更新。単一配信の対象は SQLite と画面の**最終回答**で、外部 API の呼び出し・課金が必ず 1 回という保証ではない。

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
| [Rakazo #8604](https://github.com/elie222/rakazo/pull/8604) 古い質問の再混入／[Nuphos #5419](https://github.com/nuphos/nuphos/pull/5419) 再開時の全履歴取得 | PR の依頼を過去の会話から分離。通常会話の再開は直近の確定分に限り、保存履歴は切り捨てない | [定期実行・履歴](../tests/chaos/live-routine.test.ts) と [入力の分離](../tests/e2e/routines.spec.ts) |
| [Open WebUI #30426](https://github.com/open-webui/open-webui/pull/30426) 更新競合／[LobeHub #14928](https://github.com/lobehub/lobehub/pull/14928) 更新再送の撤廃 | 汎用 OAuth 更新器は 20 並列で更新 1 回。応答喪失・保存失敗後は同じ世代を再送しない | [OAuthOwner](../tests/chaos/live-auth.test.ts) と [障害注入](../tests/chaos/auth.contract.ts)。公式 Codex の実更新ではない |
| [Cherry Studio #18650](https://github.com/CherryHQ/cherry-studio/pull/18650) 直列化した設定から秘密が漏れる／[Electron #40330](https://github.com/electron/electron/pull/40330) IPC の公開制限 | 構造化ログ・履歴・再配信から模擬秘密を除外し、Renderer に操作別 API だけを公開 | [出力先ごとの検査](../tests/chaos/live-auth.test.ts) と [IPC 公開面](../tests/e2e/settings.spec.ts) |
| [Nod #804](https://github.com/n8n-io/nod/pull/804) 送信結果不明時の二重実行 | 操作台帳は送信権確保後の不明状態を未送信に戻さない | [操作台帳単体](../packages/providers/test/operation-ledger.test.ts) でローカル受信側と別プロセスを使用。4 停止点、復旧 2 回で再送なし |

## 4. 朝に本人が行う公式ログイン確認と次の優先課題

**未実施。許可された本人だけが、デモとは別の空のプロファイルで行う。** ログイン状態の確認で止め、チャット送信・定期実行・API キー登録は不要。

1. [公式 Codex CLI](https://developers.openai.com/codex/cli/) を用意し、アプリを起動するターミナルで `command -v codex` と `codex --version` を確認。Mac のキーチェーンを解除し、§1 の別プロファイル手順で起動する。
2. 「接続設定」→ **ChatGPT Subscription** の「未接続」→「ChatGPT でログイン」。システムブラウザの認可開始先が `https://auth.openai.com/oauth/authorize` であることを確認し、本人が認証する。URL のクエリ・コード・トークン・個人情報は記録しない。
3. 「ブラウザでの認証を待っています…」から**同じカード**が「接続済み」に変わることを確認。⌘Q で終了し同じプロファイルで再起動して再確認する。「接続を解除」後に「未接続」に戻るまでを別々に記録する。
4. 「利用不可」なら CLI の PATH・バージョンとキーチェーンを確認して「再確認」。「認証期限切れ」なら「再ログイン」。待機のままなら「キャンセル」し、5 分の上限や中断後の状態を記録する。別の認証方式に切り替えて成功扱いにしない。

[Desktop](../apps/desktop/src/auth.ts) はプロファイル専用の `CODEX_HOME` で [公式 app-server](../packages/providers/src/codex-rpc.ts) に ChatGPT ログインと keyring 保存を委ねる。[完了通知とアカウント種別](../packages/providers/src/codex.ts) を照合するため、普段の CLI のログイン状態や OpenAI API カードの「キー保存済み」は合格の証拠にならない。

**次の優先順**

1. Mac で §1 と上の認証・再起動・解除を確認し、OS・CPU・CLI 版と各結果だけを記録する。
2. スリープ復帰と子の承認待ちを組み合わせ、再接続後の下書き・重複・再承認を実機で確認する。
3. 別途許可を得た場合のみ、読み取り専用 GitHub と実モデルの疎通を分けて確認する。料金・送信対象を確認するまで実行しない。

**朝の最終更新**：`git fetch origin main` → `git worktree add --detach ../turnstone-final origin/main` → 新しい作業ツリーで `git rev-parse HEAD` と `git status --short` を確認。§1 の Node・pnpm を使い §2 を上から再実行する。終了時に `git ls-remote origin refs/heads/main` と照合し、時刻・冒頭と起動例の SHA・各件数（参照版は分離）・実機結果・未検証事項を一緒に更新する。先端が動いたら結果を流用せず旧 SHA の記録として残す。失敗時はコマンド・試験名・再現条件を残し、試験を削除・緩和しない。
