# Turnstone 朝の引き継ぎ｜2026-12-13

> 後続作業は [統合ブランチの引き継ぎ](RELAY_HANDOFF.md) を参照してください。この文書は朝の検証記録です。

**起動・比較の基準**：[07f12aaa0946a5a3808f00bb55bc27c4672b678b](https://github.com/Hiroto555/turnstone-clone/commit/07f12aaa0946a5a3808f00bb55bc27c4672b678b)（[#46](https://github.com/Hiroto555/turnstone-clone/pull/46)・[#47](https://github.com/Hiroto555/turnstone-clone/pull/47) 統合後の main）。[GitHub Actions](https://github.com/Hiroto555/turnstone-clone/actions/runs/49016528639) の verify と electron は成功。[計画 §6](../Turnstone-overnight-plan.md) に沿った記録で、配布判定ではない。

**main と合成版は別の検証。** 基準版は #47 まで。旧 Core の再取得防止、手動照会の重複解消、詳細 404 後の巡回再開、同一プロセス内の 429 待機対策を含むローカル合成版は **529/529**。GitHub・モデル・Codex CLI は模擬。Mac 実機・実認証・配布は未検証。

## 1. Mac で起動し、外部に送らずデモする

Git・nvm が使えるターミナルで、既存の作業を変更せずに検証版を開く。初回は依存パッケージと Electron の取得に通信が必要。API キー・GitHub トークン・Codex はデモには不要。

```sh
git clone https://github.com/Hiroto555/turnstone-clone.git turnstone-morning
cd turnstone-morning
git switch --detach 07f12aaa0946a5a3808f00bb55bc27c4672b678b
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

### main｜07f12aa の CI と統合済みの修正

| ジョブ | この SHA のログで確認した結果 |
|---|---|
| [verify](https://github.com/Hiroto555/turnstone-clone/actions/runs/49016528639/job/150767865489) | 型検査・lint・通常 387/387（36 ファイル）・カオス 97/97（10 ファイル、実装 63＋参照 34）・ビルド成功 |
| [electron](https://github.com/Hiroto555/turnstone-clone/actions/runs/49016528639/job/150767865229) | ビルド成功、Xvfb 上の実 Electron E2E 15/15 |

- **[#46](https://github.com/Hiroto555/turnstone-clone/pull/46) Codex の専用領域**：[起動前に所有者を記録](../packages/providers/src/codex-profile.ts) し、POSIX では旧プロセス群の終了を確認できるまで同じ領域を使わせない。[異常終了試験](../tests/chaos/live-codex.test.ts) に加え、PR の Linux 模擬 CLI 検証で旧処理による上書きは修正前 15/15 回から修正後 0/15 回になった。群を離れた子孫や Windows の動作、実 Codex は未確認。
- **[#47](https://github.com/Hiroto555/turnstone-clone/pull/47) 操作台帳**：WAL 設定後の専用接続だけ、SQLite の書き込み待ちを 1 文あたり最大 2 秒に延長。[別プロセスが 350 ms 占有する試験](../packages/providers/test/operation-ledger.test.ts) で、初期化時・引受時の競合後も同一 ID の引受と模擬送信は各 1 回で `confirmed`。操作を再実行する仕組みではなく、借用接続の待ち時間は変えない。

### 最新のローカル合成版｜#48 → #49 → #50 → #51（更新前）→ #52

**05:14 JST 時点で #48〜#52 は未統合。** 07f12aa に下記の順で重ねた Git ツリーは `47746b7831c16494708fe346eee2a29912bfee35`。これはコミット SHA ではなく、今回の文書更新も含まない。以下は Lead 共有のローカル実測で、main や文書 PR の CI ではない。

| PR・検証したヘッド | 基準版に残る問題と合成版の対策 |
|---|---|
| [#48](https://github.com/Hiroto555/turnstone-clone/pull/48) `5408a8a0b710d696d8093335a17d6517adbeaff5` | Main 異常終了後、孤立した旧 Core が期限切れの子の試行 2 を再取得し得る。Desktop のプロファイルごとに SQLite に所有世代を記録し、引受と同じトランザクションで照合する。通常の二重起動とは異なる |
| [#49](https://github.com/Hiroto555/turnstone-clone/pull/49) `9ad26677fd2afd7b9b6bcae36254ac55f00b9ab7` | 「再確認」の直接照会と定期照会再開時の即時実行が重複する。手動照会を 1 回にまとめ、応答後に 60 秒のタイマーを設定する |
| [#50](https://github.com/Hiroto555/turnstone-clone/pull/50) `4027d848be2433caef393a7458ff5d9e22171c60` | 毎回同じ 2 件の詳細 404 で後続に進めない。1 巡で累計 2 件目に停止する条件は維持し、現世代だけが停止した PR 番号を保存。次巡の新しい一覧でその次から読み、末尾から先頭へ戻る。停止位置がなければ先頭から。404 は未登録のまま、全件成功時だけ位置を消して成功時刻を進める |
| [#51](https://github.com/Hiroto555/turnstone-clone/pull/51) `f23bab78872ed1cff134ac7bfa7f1fb5d7fd89ad` | 更新前の引き継ぎ文書のみ。製品・試験の変更なし |
| [#52](https://github.com/Hiroto555/turnstone-clone/pull/52) `71e875a3de2e879f07aa89bb47d0081ceeeb6518` | 同じ GET 実行プロセス内で、SQLite ファイルまたは Vault ディレクトリと接続の組ごとに経過時計の期限を共有。Reader を作り直しても早く送らず、再確認時に進んだ壁時計へ残り時間を足し直して巡回を過剰に延期しない |

| 最新合成版の検証 | 結果 |
|---|---|
| 型検査・lint・ビルド | すべて成功 |
| 通常 | 414/414 |
| 障害試験（`CI=true`） | 97/97（実装 63＋参照 34） |
| 実 Electron（Xvfb） | 18/18 |
| 計 | **529/529、失敗・スキップとも 0**。参照試験を含む実行数 |

**404 からの再開と 429 待機を組み合わせた追加検証**（模擬 HTTP、上表には加算しない）：

1. PR 詳細の 404 が 2 件発生して停止。次巡で一覧または詳細が 429 を返し、120 秒の待機を指定した。
2. 壁時計を 8 時間進めて元に戻し、Reader を再作成。429 の箇所（一覧・詳細）× DB の開き直し（あり・なし）の 4 条件を比較した。
3. **全 4 条件で期限直前まで追加通信 0 件**。満了後に全 6 件が各 1 回ずつ登録されたことを確認し、成功時刻は全件回収後にだけ更新された。

**[同一プロセスに限る](https://github.com/Hiroto555/turnstone-clone/blob/71e875a3de2e879f07aa89bb47d0081ceeeb6518/packages/core-runtime/README.md)**。DB の開き直しは GET 実行プロセスの再起動ではない。再起動後は保存した壁時計の期限しかなく、時計の前進で早期送信、逆行や休止中に経過時計が止まる環境では過待機が残り得る。別プロセス向けのローカル開発はこの合成ツリーにも合格件数にも含めていない。

### 前回のローカル合成版｜#48・#49・#50 のみ（Lead 共有）

07f12aa に #48 → #49 → #50 と #50 → #48 → #49 の両順で合成し、競合なく同一ツリー `9e34391acd64d990cf344bd472dc7fd50d025811` になった。以下の所要時間と SQLite の追加検証はこの旧ツリーの記録。

| 前回合成版の検証 | 結果 | 実測時間 |
|---|---:|---:|
| 型検査 | 成功 | 10.04 秒 |
| lint | 成功 | 3.96 秒 |
| 通常 | 406/406 | 30.89 秒 |
| カオス（`CI=true`） | 97/97（参照 34 を含む） | 30.08 秒 |
| ビルド | 成功 | 6.03 秒 |
| 実 Electron（Xvfb） | 18/18 | 299.73 秒 |

**SQLite の追加検証**：07f12aa、#48 単独、#50 単独で作った各 DB に合成版を 2 プロセス同時起動。所有世代は 1 つ、旧世代の巡回取得・書き込みは各 0 件。詳細 404 が 2 件続いた停止位置を再起動後も保持し、後続から再開して 5 件を重複なく登録。成功時に停止位置を消去し、全 DB で整合性正常・外部キー違反なし。

初回の追加検証だけはビルド途中の生成物を読み込み、モジュール読込エラーになった。ビルド完了後に同じ検証が全件通り、統合不具合は再現しなかった。実サービス・実認証情報は使っていない。

### 管理 Mac｜時計の補助確認（製品の 429 試験ではない）

Lead 共有の時計測定では、同じ OS 起動中の Node 22.24.0 の親子と Electron 44.12.2 の Main・Core を使い、Main・Core の再起動を挟んで **4 秒の試験用期限**を比較した。起動セッションは全記録で一致。再起動後の約 1.17 秒時点では未満了、約 4.10 秒時点では満了で、OS 時計との判定比較は 7/7 一致した。

これは時計を比較できたという観測に限る。製品の 120 秒待機が別プロセスへ引き継がれた証拠でも、実スリープ・OS 再起動をまたぐ保証でもない。

### 管理 Mac arm64｜実 Electron ＋ 模擬 CLI（Lead 共有、PR 別）

| 検証版 | 異常終了後の観測 |
|---|---|
| #46 | 旧子プロセスの生存中は追加起動 0 件。終了後に新しい試験値を維持したが、「再確認」1 回で状態照会は 2 回発生 |
| #49 | 旧子の生存中は追加起動 0 件。終了後の「再確認」で 1 回、60.058 秒後の自動照会で 1 回。模擬アカウントの変化を反映 |

専用領域の保護と状態照会の回数は別の検証。実際のログインや Keychain の確認ではない。

### 旧版の Linux 実測｜[7935a09bd7f9ce88259af61b79ff6f1274c9adf4](https://github.com/Hiroto555/turnstone-clone/commit/7935a09bd7f9ce88259af61b79ff6f1274c9adf4)（#44 統合後）

<details>
<summary>04:07〜04:12 JST の全試験・初回起動と追加検証（上の 2 版には流用しない）</summary>

Ubuntu 22.04.5 x86_64、Node 22.24.0、pnpm 10.34.10、Electron 44.12.2、Playwright 1.65.0。7935a09 の新規 detached worktree で開始し、既存の `node_modules`・ビルド成果物・アプリデータは使っていない。pnpm ストアは再利用した。04:12 JST の終了時にもリモートの main は同じ SHA だった。

以下は [CI](../.github/workflows/ci.yml) 相当のローカル実測値で、失敗・スキップは各テスト群とも 0。統合前のローカル候補と Git ツリー（`0655e6cb4b938b3e97407ba19eee0e685ba530ff`）は同じだが、結果は統合後の main で取り直した。

| 実行順（リポジトリ直下） | 結果 | 内訳・観測点 |
|---|---|---|
| `pnpm install --frozen-lockfile` | 成功 | ロックファイル変更なし |
| `pnpm typecheck` | 成功 | パッケージの事前ビルド、型検査ともに成功 |
| `pnpm lint` | 成功 | ESLint 警告 0 |
| `pnpm test` | 36 ファイル、381/381 | 単体・結合の合算。shared 9、Brain 59、Core 91、Providers 159、Desktop 63 |
| `pnpm test:chaos` | 9 ファイル、93/93 | **実装版 59**（runtime 15、SSE 1、fanout 10、Core 並列委任 3、操作台帳 1、Brain 12、routine 12、auth 5）＋**参照版 34**。参照版は製品の検証に数えない |
| `pnpm build` | 成功 | 4 パッケージと Desktop の TypeScript・Vite ビルド。配布物の作成ではない |
| `xvfb-run -a pnpm test:e2e` | 6 ファイル、15/15 | [委任](../tests/e2e/delegation.spec.ts) 4、[朝のデモ](../tests/e2e/morning-pr.spec.ts) 1、[復帰と承認](../tests/e2e/resume-approval.spec.ts) 1、[定期実行](../tests/e2e/routines.spec.ts) 3、[接続設定](../tests/e2e/settings.spec.ts) 3、[ワークスペース](../tests/e2e/workspace.spec.ts) 3 |
| `pnpm desktop`（Xvfb） | 起動・終了を確認 | 空の設定ディレクトリで日本語の初期画面、左下「接続済み」、`runtime/runtime.sqlite` 作成、ウィンドウを閉じて終了コード 0 |

Linux の日本語表示には Noto Sans CJK JP を一時指定した。D-Bus 接続エラーと Node の SQLite 実験機能警告が出た。OS の鍵保管庫が使えたという意味ではない。

#### Playwright で確認した操作

- **委任**：完了順が逆でも合流は 1 回／兄弟停止で親の回答なし／隔離された子自身の下書きを開く／3 回のクラッシュ後は自動再試行を止め、依頼の見直し・再承認で再送。
- **朝のデモ**：§1 の復旧後、次の自動巡回でも親の回答は 1 件。模擬 GitHub は一覧・詳細・一覧の GET 計 3 回、模擬モデルは子と親の計 2 回。
- **復帰と承認**：子の承認待ちで連続する復帰通知を受けても、下書きは送信されず、子と親に各 1 回の承認が必要。
- **定期実行**：取消・拒否で送信なし／自動指示を「あなた」と区別し再走査後も親の回答だけ 1 件／委任中の SIGKILL 後に下書きと SSE の続きから復帰。
- **接続設定**：鍵のロック解除後に再取込不要／模擬ログインと再読込後の IPC 公開範囲／GitHub の取得は GET のみで本文を除外し、タイトル内の模擬秘密を非表示。
- **ワークスペース**：復帰と再読込中の更新を重複なく反映／Bot・スレッド間で下書きを分離／共有・個別 Brain の保存と外部編集時の競合表示。

#### Linux｜同じ 7935a09 での追加検証（Lead 共有、上表の件数外）

- **実 Electron**：通常の二重起動を 16 回試し、追加の Core は起動しなかった。12 回の巡回で合成 PR 8 件に対し、回答は各 1 件だった。
- **模擬 Codex での #46 修正前の再現**：[Nuphos #469](https://github.com/nuphos/nuphos/pull/469) のホスト停止後に子プロセスが残った事例を基に、異常終了直後の再起動を検証した。呼び出し元が異常終了しても旧処理が 400 ms 続くと、即時再起動後に書いた新しい試験値を旧処理が **15/15 回**上書きした。通常終了または切断時に旧処理を中止する対照条件では **0/10 回**だった。この旧版には #46 の修正は含まれない。

</details>

### 以前の記録との違い

[#41](https://github.com/Hiroto555/turnstone-clone/pull/41) は [f6d02f1](https://github.com/Hiroto555/turnstone-clone/commit/f6d02f18090d1eb09e21db623e8921bd8b8be4d2) の検証記録を追加した文書のみの変更。旧版の「未統合」3 件はいずれも今回の main に対策が入った。対応範囲は下表の #40・#42・#43 のとおり。#35 直後に型検査と通常試験 1 件が失敗した旧形式の模擬ストアも、#36 で修正済み。

### 管理 macOS｜別時点の検証記録（Lead 共有）

[1b873d6b317bf34554dd768a747bc774daa3a020](https://github.com/Hiroto555/turnstone-clone/commit/1b873d6b317bf34554dd768a747bc774daa3a020)、macOS 26.6.2 (25G83)、Apple M4 Pro の仮想 arm64 環境。Node 22.24.0、pnpm 10.34.10 でビルドし、空のプロファイルから日本語で初回起動。模擬 2 子への並列委任後、正常終了して再起動し、親を選ぶと回答 1 件が復元された。今回の Linux 検証版を Mac で再試験した結果ではない。録画は非公開。

### 何が実物で、何を置き換えたか

- **実プロセス・実データ**：[通常の再起動試験](../packages/core-runtime/test/restart.test.ts) と [カオス試験](../tests/chaos/README.md) は Node の SIGKILL、SQLite WAL、ループバック HTTP/SSE、Brain の実ファイルを対象とする。委任の確定前・確定直後・子の取得後・子の完了後・親の最終確定後で停止し、再入力なしで復旧と再起動後の重複を検査した。カオス試験の一部は時計を制御する。
- **実 Electron、外部は模擬**：[Playwright](../tests/e2e/desktop.ts) は sandbox 有効の Electron、Renderer、IPC、Core を使用。[サービスの代替](../tests/e2e/providers.ts) と [偽 Codex](../tests/e2e/codex.mjs) で GitHub・OpenAI の HTTP 応答、鍵保管・クリップボード・確認ダイアログ・ブラウザ認証を模擬した。復帰通知も擬似発火。[429 と再開](../packages/providers/test/routine-retry-after.test.ts) は模擬 HTTP での試験。
- **未検証**：Mac 実機の起動・スリープ復帰・Keychain、公式 OAuth と実モデルの応答、実 GitHub の PR 取得、外部サービスへの書き込み、電源断、署名・公証・配布更新。単一配信の対象は SQLite と画面の**最終回答**で、外部 API の呼び出し・課金が必ず 1 回という保証ではない。

### 基準版に入っている巡回対策（#40・#42・#43）

| 旧版の問題 | 今回確認した動作 | 残る制限 |
|---|---|---|
| [#40](https://github.com/Hiroto555/turnstone-clone/pull/40) 監視の停止・再開と Reader 再生成で 429 の待機が短縮 | [通常予定と別に最長の期限を保存](../packages/providers/test/routine-retry-after.test.ts)。120 秒待ちで 1 秒後・期限 1 ms 前の追加 GET は 0。[Desktop](../apps/desktop/test/core.test.ts) でも Core 再起動後に別の監視・手動プレビューと期限を共有 | 同一プロファイル・同じ認証に限る。上限 24 時間。Reader 再生成後は壁時計に依存し、時計の前進で早まり、逆行で待ち過ぎる場合がある |
| [#42](https://github.com/Hiroto555/turnstone-clone/pull/42) 詳細 404 で後続 PR が毎回止まる | [2 件目の詳細が 404 でも 1・3 件目を登録](../packages/providers/test/routine-detail.test.ts)。走査は未完了で成功時刻を進めず、再巡回で未登録の 2 件目だけを再取得 | 同じ走査で 2 回目の詳細 404 は権限喪失の可能性から停止。一覧の失敗・認証エラー・429・不正応答・取消も継続しない |
| [#43](https://github.com/Hiroto555/turnstone-clone/pull/43) 時計を 24 時間戻すと通常予定が翌日に残る | [保存した基準時刻が未来の場合だけ](../packages/core-runtime/test/routine-clock.test.ts)、旧世代を無効化し、検出時から通常の間隔を取り直す。1 分間隔なら 1 分後。期限超過は復帰時に 1 回、停止中は 0 回 | 延期済み・基準不明の旧予定・接続の待機期限は補正しない。実機スリープではなく制御時計と実 SQLite による検証 |

[保存先と移行の境界](../packages/core-runtime/README.md)：Desktop は Main が Vault ディレクトリに期限を保存し、Core に直接 Reader を渡す構成では SQLite を使う。旧 DB の予定は監視単位の下限として残すが、別の監視や手動取得との共有は復元できない。受信・保存前に失った制限応答も復元できない。

### そのほかの統合結果と限界

| PR | 確認できたこと | 限界 |
|---|---|---|
| [#34](https://github.com/Hiroto555/turnstone-clone/pull/34) | [チャットと配信履歴](../tests/e2e/routines.spec.ts) で手動と定期巡回を区別し、自動指示は折りたたむ。[再生・再起動後も実行元を保持](../packages/core-runtime/test/store.test.ts) し、通常会話の履歴には手動のやり取りだけを使う | 旧記録に PR 予約・手動開始の証拠がなければ「送信元不明」。本人の発言と推定しない |
| [#37](https://github.com/Hiroto555/turnstone-clone/pull/37) | [実 HTTP・SQLite の SSE 試験](../tests/chaos/live-sse-resume.test.ts) で150 件の差分を含む履歴の再生中に新着を確定。最終回答の UTF-8 文字の途中で切断し、適用済みの `Last-Event-ID` から再開。保存・配信とも回答 1 件 | 同じサーバーへの再接続試験。製品変更や実回線障害の試験ではない |
| [#38](https://github.com/Hiroto555/turnstone-clone/pull/38) | [子の承認待ちに復帰通知を 10 回](../tests/e2e/resume-approval.spec.ts)。同じ Core に 1 回だけ再接続し、親の下書き・子の承認待ちを維持。承認前のモデル送信 0 件 | 実 Electron への合成通知。OS の休止・復帰ではない |
| [#39](https://github.com/Hiroto555/turnstone-clone/pull/39) | [Brain の保存中に SIGKILL](../packages/brain/test/crash.test.ts)。未公開と確認できる一時ファイルが残る場合、手動削除 A を戻さず、別項目 B の更新を一度だけ反映 | 同じ項目の編集は競合。公開後の第三の版や一時ファイルの差し替えで判定不能なら自動で上書きしない |
| [#44](https://github.com/Hiroto555/turnstone-clone/pull/44) | [監視試験](../packages/brain/test/watch.test.ts) の初期読み取り完了後に編集し、最初の 1 秒で再読込・通知各 1 回、監視不能とリスナー例外の順序を確認 | [旧 CI のエラー回数不一致](https://github.com/Hiroto555/turnstone-clone/actions/runs/49012347977/job/150754399097) に対する試験だけの修正。定期タイマーを制御し、実ファイルは使用。任意の外部編集との競合解消ではない |
| [#29](https://github.com/Hiroto555/turnstone-clone/pull/29) | [実 Core の並列委任](../tests/chaos/live-core-fanout.test.ts) は SIGKILL 後も 3 子を一度だけ合流。[MCP 操作台帳](../tests/chaos/live-operations.test.ts) は受理直後の停止で結果不明を `uncertain` に保ち、自動再送せず照会で確定 | [書き込みは既定で無効](../packages/core-runtime/README.md)。モデル送信とは別承認。受信側はローカル模擬 HTTP |
| [#31](https://github.com/Hiroto555/turnstone-clone/pull/31) | [一覧のページ境界](../packages/providers/test/github.test.ts) を再読し、101・102・202 件から途中で 1 件減る場合に残りを回収。最大 3 走査・一覧計 1,000 リクエスト | 同一時点の一覧は保証しない。停止中に開閉した PR は open 一覧では回収できない |
| [#32](https://github.com/Hiroto555/turnstone-clone/pull/32) | [朝の E2E](../tests/e2e/morning-pr.spec.ts) が親の回答と次回自動巡回後の状態を比較 | PR 登録後、子の承認待ちでの停止。走査途中の障害や実サービスは対象外 |
| [#33](https://github.com/Hiroto555/turnstone-clone/pull/33) | [巡回復旧の調査](research/round4-routine-recovery.md) が遅延応答、待機期限、部分失敗、時計補正の再現条件を整理 | 1b873d6 基準の調査文書。対策案や追加試験は合格実績ではない |
| [#35](https://github.com/Hiroto555/turnstone-clone/pull/35) | SQLite に走査世代を保存。[停止・再開の競合試験](../tests/chaos/live-routine.test.ts) で次回予定が同時刻でも旧世代からの登録や成功時刻・通常予定の更新を拒否 | 発行済み GET は取り消さない。遅れて受け取った制限期限は #40 で別途保存 |
| [#36](https://github.com/Hiroto555/turnstone-clone/pull/36) | [ページ境界試験の模擬ストア](../packages/providers/test/github.test.ts#L48-L65) を世代付きの巡回に合わせ、変動が続く場合の GET 9 回・成功記録 0 回・`invalid_response` を確認 | テスト用データのみの修正。本番の巡回処理や合格条件は変更なし |

## 3. OSS の事例から実装・回帰試験に反映したこと

**#50 の設計根拠（合成版）**：[Orca の順番の再修正](https://github.com/stablyai/orca/commit/86cd1d4ce6bdfca818b6ee6e9c9b6c01917d5a35) では毎ページ先頭から始めると後続ホストに順番が回らず、最後に処理したホストを記録した。[Nuphos の GitHub エラー分類](https://github.com/nuphos/nuphos/commit/af37f38fbbec8785a5acbbcb4b73daa84cb8fe1f) では 404 は対象の不在だけでなく権限不足でも起こる。そこで [#50 の回帰試験](https://github.com/Hiroto555/turnstone-clone/blob/4027d848be2433caef393a7458ff5d9e22171c60/packages/providers/test/routine-detail.test.ts) では、全件 404 なら 1 巡の詳細 GET は 2 件まで、99・100 番が 404 でも次巡で 101 番を登録できることを確認する。

20 以上の OSS を扱う調査から、基準版 07f12aa で実装側の試験まで確認できたものを抜粋した。調査中の提案や参照実装だけの合格は含めない。上流の試験をこちらで実行したという意味ではない。背景：[CLI・SSE](research/track1-agent-harness.md)／[永続実行](research/track2-durable-execution.md)／[Brain](research/track3-brain-files.md)／[認可](research/track4-electron-auth-mcp.md)／[常駐 Bot](research/track5-direct-clones-unknowns.md)／[複数委任と操作台帳](research/round3-multibot-mcp-packaging.md)／[巡回復旧](research/round4-routine-recovery.md)。

| 上流の事例 | Turnstone で守る条件 | 合格した回帰試験 |
|---|---|---|
| [Orca #63880](https://github.com/stablyai/orca/pull/63880) 古い全文が削除を取り消す | 3-way マージと削除記録で、通知を逃した削除 A は復活させず更新 B を残す | [Brain](../tests/chaos/brain.contract.ts) の再起動・再送、[保存前後と復旧中の強制終了](../packages/brain/test/crash.test.ts) |
| [Logseq #6019](https://github.com/logseq/logseq/pull/6019) ファイル置換途中の削除通知 | 通知だけで削除と決めず、正本を読み直す | [置換と監視不能時の再走査](../packages/brain/test/watch.test.ts) |
| [Orca #64508](https://github.com/stablyai/orca/pull/64508) 手動と定期が同時刻に衝突 | 実行元を時刻やモデルの役割から推測しない | [実行元の復元](../packages/core-runtime/test/store.test.ts) と [画面表示](../tests/e2e/routines.spec.ts)。同時起動自体の試験ではない |
| [Octokit #740](https://github.com/octokit/plugin-throttling.js/commit/128ecb6b7c252789906300b29b0f98dd874b27cd)／[go-github #2635](https://github.com/google/go-github/commit/da244a46bd86e17b8f103b6ded6833359821d8e9) 制限中の再通信 | エラー種別だけでなく期限前の GET 数で判定。再起動をまたぐ保存は当方の追加要件 | [一覧・詳細の 429](../packages/providers/test/routine-retry-after.test.ts) と [別監視・手動取得](../apps/desktop/test/core.test.ts) |
| [Nod #1931](https://github.com/n8n-io/nod/pull/1931) 読み取りと書き込みの再試行を区別 | 読み取りの欠落で登録済みの親まで再送しない。詳細 404 の継続上限は当方の判断 | [未登録だけを再取得し、2 回目の 404 で停止](../packages/providers/test/routine-detail.test.ts) |
| systemd の [時計補正の差し戻し](https://github.com/systemd/systemd/pull/25083) と [再修正](https://github.com/systemd/systemd/commit/34c60f113e78db7554c5521e856265feb53f1096) | 未来の基準だけを補正し、休止中に過ぎた期限を捨てない | [時計の逆行・長時間停止・2 接続の競合](../packages/core-runtime/test/routine-clock.test.ts) |
| [Orca #63517](https://github.com/stablyai/orca/pull/63517) 配達済みでも再起動後に子が動かない | 保存済みの委任とリースから再開。回答行と対応イベントは各 1 件 | [実 Core](../tests/chaos/live-runtime.test.ts) の 5 停止点、上記の Electron デモ |
| [Orca #59210](https://github.com/stablyai/orca/pull/59210) 子の決着と親のターン終了が競合 | 待機と失敗を分離し、子の結果を一度だけ消費 | [親のターン終了](../tests/chaos/runtime.contract.ts) を子の作業中・確定後・消費後に挿入 |
| [Codync #949](https://github.com/leepokai/Codync/pull/949) 引き受け中の停止が抜ける | 取得直後に取り消した実行の遅い完了・再試行を拒否 | [取得後の取消](../tests/chaos/runtime.contract.ts) |
| [Goose #12632](https://github.com/aaif-goose/goose/pull/12632) 子の実行順、[Orca #56273](https://github.com/stablyai/orca/pull/56273) 返信管理の差し戻し | 子集合をまとめて確定し、旧 DB の未処理分も一度だけ合流 | [複数委任](../tests/chaos/live-fanout.test.ts) の移行・登録・合流中に SIGKILL。子は 0 または 3 件 |
| [Goose #7834](https://github.com/aaif-goose/goose/pull/7834)／[LangGraph #9483](https://github.com/langchain-ai/langgraph/pull/9483) SSE 再接続 | 依頼を再投入せず、最後に適用した ID から購読 | [SSE](../tests/chaos/sse.contract.ts) の途中フレーム・502・EOF・再生中の追記、[UTF-8 途中での切断](../tests/chaos/live-sse-resume.test.ts)、[復帰通知の連続発火](../tests/e2e/resume-approval.spec.ts)、[画面再読込](../tests/e2e/workspace.spec.ts) |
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

1. 各修正の統合後、新しい main と最新合成ツリーの差分を確認する。#51 の文書更新分と製品変更を分け、全試験に加えて SQLite 同時起動、手動再確認、404 → 429 の 4 条件を再検証する。
2. GET 実行プロセスを替える検証は別枠で行う。模擬 HTTP で期限前の手動・定期 GET がともに 0 件で、時計復元後は期限を過ぎると巡回も再開することを確認する。
3. Mac 実機で §1 と上の認証・再起動・解除を確認し、OS・CPU・CLI 版と各結果だけを記録する。
4. スリープ復帰と子の承認待ちを組み合わせ、再接続後の下書き・重複・再承認を実機で確認する。
5. 別途許可を得た場合のみ、読み取り専用 GitHub と実モデルの疎通を分けて確認する。料金・送信対象を確認するまで実行しない。

**朝の最終更新**：`git fetch origin main` → `git worktree add --detach ../turnstone-final-$(date +%s) origin/main` → 新しい作業ツリーで `git rev-parse HEAD` と `git status --short` を確認。§1 の Node・pnpm で `pnpm install --frozen-lockfile` 後、[CI](../.github/workflows/ci.yml) の順に型検査・lint・通常・カオス（`CI=true`）・ビルド・Xvfb での E2E を再実行する。ビルド完了後に空の設定ディレクトリで `pnpm desktop` の初回起動と正常終了も確認する。終了時に `git ls-remote origin refs/heads/main` と照合し、時刻・冒頭と起動例の SHA・各件数（参照版は分離）・実機結果・未検証事項を一緒に更新する。先端が動いたら結果を流用せず旧 SHA の記録として残す。失敗時はコマンド・試験名・再現条件を残し、試験を削除・緩和しない。
