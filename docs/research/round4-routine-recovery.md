# Round 4：スリープ・長時間停止後の定期実行と GitHub PR 配信

**先に直すのは、監視を止めても古い走査が復活し得ることと、再開で GitHub の待機期限が消えること。** どちらも `next_run_at` が「次の予定」「走査の所有権」「通信の再開期限」を兼ねているために起きる。次に、変動する一覧と途中失敗から未登録 PR を回収できるかを確かめる。

照合基準は [turnstone-clone 1b873d6](https://github.com/Hiroto555/turnstone-clone/commit/1b873d6b317bf34554dd768a747bc774daa3a020)。[朝のデモ](../MORNING_HANDOFF.md#L35-L41) が強制終了するのは **PR 登録後、子の承認待ち**。今回はその手前、走査の予約から親の登録までを中心に調べた。[Track 5](track5-direct-clones-unknowns.md) の保存承認・起床通知の取りこぼし・手動実行の識別とは別に、**監視停止**が遅延応答と競合する場合を扱う。

## 何を「新着」「成功」と数えるか

- [現行契約](../ARCHITECTURE.md#L143) は、初回から **開いていて、その監視で未登録の PR** を対象にする。停止中の時刻枠は一度の走査にまとめる。同じ PR の編集・再オープンは登録が残る限り再配信しない。別の監視では同じ番号でも別件。
- [SQLite](../../packages/shared/src/schema.sql#L135-L152) の一意性は `(routine_id, pr_number)`。親・イベント・予約を[同じ取引で登録](../../packages/core-runtime/src/services.ts#L75-L92)する。**未観測の PR はこの制約では救えない**。停止中に開いて閉じた PR は open 一覧に現れない。「作成された全件」が必要なら、別仕様として closed を含む履歴との照合・初回基準・権限を設計する。現行デモで全件保証とは言わない。
- [走査](../../packages/providers/src/routines.ts#L34-L75)が終端に達すると記録する `lastSuccessAt` は **tick 開始時刻**。一覧の同時点スナップショット、子の成功、親の配信時刻のいずれでもない。受入判定は「一覧・詳細 GET」「登録された親 ID」「その親の確定 assistant メッセージ」を分けて数える。

## 優先順と最小再現

**実測** は Node 22.24.0 のビルド済みパッケージ、一時 SQLite、模擬 HTTP による単発の確認。実 GitHub・実機スリープ・モデル送信は使っていない。時刻は ms、基準を `T = 1,000,000`、間隔を 60,000 とし、[既存の実 DB 用 fixture](../../packages/core-runtime/test/fixtures.ts) と同様に親・子・スレッドを作る。DB の `now()`、`tick(now)`、Reader の `now`、経過時計は個別に制御する。**追加試験** は未実装の合格条件。外部 OSS の試験は差分を読んだもので、当方での実行結果ではない。

### P0-1　停止前の走査に、再開後の登録権を渡さない

**実測**：[停止・再開](../../packages/core-runtime/src/services.ts#L50-L56)は有効状態が変わるたびに DB 時刻を次回予定に書く。[claim と更新条件](../../packages/core-runtime/src/services.ts#L65-L97)は時刻を所有者の代わりに使う。

1. T に旧走査 A を claim し、A が持つ次回予定を T+60,000 にする。未登録の詳細応答を保留した状態を作る。
2. 監視を無効にし、DB 時刻を T+60,000 に合わせて再開。新しい claim の前に A の `enqueue` と `success` を直接呼ぶ。
3. 旧 `enqueue` が **true**、`lastSuccessAt=T` になった。無効中や時刻が異なる場合は既に拒否するが、同値に戻ると区別できない。これは同一 PR の二重 INSERT ではなく、**失効した走査による新規登録**。

**追加試験**：[worker の旧時刻・無効時の拒否](../../packages/core-runtime/test/worker.test.ts#L424-L445) に、上の同値復帰を加える。A の登録・成功・延期は各々別 fixture で変更 0 件、新走査 B だけが同じ PR を 1 件登録。別接続で古い `due` を取得してから停止・再開する順序も試す。停止が先なら新規親 0、登録の COMMIT が先なら親 1 のまま。後者の取消は監視停止とは別の [run 取消](../../packages/core-runtime/src/store.ts#L322-L335) とする。

**対策案**：claim と有効状態変更のたびに永続世代を増やす。claim は読んだ世代と期限、以後の書込みは取得した世代と enabled を照合する。停止時は当該走査だけ中断し、遅い GET が返っても次の詳細・ページに進めない。中断は通信節約、正しさは DB 側で守る。PR 一意キーに世代は入れない。

**画面側の別競合**：[30 秒ごとの一覧取得](../../apps/desktop/src/Routines.tsx#L34-L50) は画面の生存しか見ない。停止前の一覧応答を保留 → 停止成功 → 古い一覧を解放し、表示が「停止中」のままか試す。更新成功で読取世代を進め、遅い応答を捨てる。DB が正しくても画面は逆転し得る。

### P0-2　停止・再起動・時計ずれでレート制限を短縮しない

[HTTP 判定](../../packages/providers/src/http.ts#L6-L22) → [Main の共有 Reader](../../apps/desktop/src/auth.ts#L197-L215) → [IPC](../../apps/desktop/src/broker.ts#L123-L131) → [Core の延期](../../packages/providers/src/routines.ts#L61-L69) を分けて見る。通常は低速な応答の経過分も加算する。一方、[Reader の blockedUntil](../../packages/providers/src/github.ts#L86-L118) はメモリ、DB 側の延期は監視単位の次回予定だけ。

| 実測した入力 | 現行結果 | 追加試験の合格条件 |
|---|---|---|
| T に 429、`Retry-After: 120`。停止し T+1,000 に再開、DB を閉じて同じファイルを開き新 Reader で tick | T+120,000 の予定が T+1,000 になり HTTP 2 回目。Core だけの再起動とは違い Reader も失った場合 | 同一認証の別監視・手動プレビューも期限の 1 ms 前まで追加 HTTP 0。期限で 1 回再判定。別の独立した利用枠は妨げない |
| 403、残量 42、待機ヘッダーなし、本文が `You have exceeded a secondary rate limit` | `auth_required`。通常の権限拒否と区別できない | 二次制限だけは最低 60 秒待つ。繰り返す場合は指数的に延長し上限回数で自動再試行を止める。通常の 403 は再試行しない |
| 403、残量 0、サーバー Date=T、reset=1120 秒、端末だけ +90 秒 | Reader の待機は 30 秒。間隔 60 秒でも本来の 120 秒より早くなり得る | サーバー基準の残り 120 秒を短縮しない。相対指定と reset が併存する場合も遅い方まで待つ |

**対策案**：[GitHub の公式指針](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit) に従い、Main で認証主体・制限範囲ごとの通信可能時刻を通常予定と別に保存する。古い応答で待機を短くせず、停止で走査を失効させても既知の制限は残す。二次制限の識別は GitHub 専用経路で小さく上限を設けて本文を判定し、本文やトークンは保存しない。

有効な応答 Date があれば絶対期限との差を受信時に計算する。プロセス内では経過時計でも待機を検査し、再起動後に時計が信頼できなければ保守的に再待機して理由を表示する。現在の 24 時間の[上限試験](../../packages/providers/test/github.test.ts#L69-L90)は維持し、上限での再評価と通信許可を混同しない。**追加試験**：tick 開始後、壁時計だけ 8 時間進めてから 429 を返し、経過時計が進む／止まる両方で Reader 再生成後も受信からの待機を検査する。

### P1-1　ページの変動を成功時刻で切り捨てない

[GitHub 一覧 API](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests) の `state=open&sort=created&direction=asc&per_page=100` と [Link の next](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api#using-link-headers) を使う。[Reader](../../packages/providers/src/github.ts#L57-L84) はページ番号を増やし、URL は固定ホストで再構成する。GUI の [1,000 件プレビュー](../../apps/desktop/src/auth.ts#L216-L222) と走査側の **1,000 ページ**制限は別。

**実測**：作成順を番号順とした #1〜102 のうち、1 ページ目は #1〜100。次の要求前に #1 が閉じると #101 は 1 ページ目の末尾に移り、2 ページ目は #102 だけ。登録 101 件で `lastSuccessAt` は進んだ。次回 #2〜101、#102 と返すと #101 だけが加わり累計 102 件。逆に #101 がその前に閉じれば open 再走査では拾えない。

**追加試験**：

1. 既登録 100 件の後ろに新着 101 件を置く。全 3 ページを取得し、先頭が全既読でも打ち切らず詳細 101 回、親 101 件。境界の同一秒、次回の旧 PR 編集でも追加 0。
2. ページ間に古い PR を再オープンし同じ番号を両ページに返す。詳細・登録は各 1 回。先頭を閉じる逆方向では上記の抜けを次の安定した全走査で回収する。
3. 空ページに next、または上限ページにも next を返す。不完全として成功時刻を据え置き、無限取得しない。残件と再試行理由を表示する。

**対策案**：全ページ再走査を残し、`lastSuccessAt` や最大 PR 番号を未読の足切りに使わない。変動が疑われる場合は予算内で先頭から再照合する。番号ページのまま任意の同時更新下で一走査の完全性は保証しない。時間カーソルに変えるなら並び順・境界の重なり・同一秒が一ページを超えた場合の進捗を別途検証する。

### P1-2　取得途中で落ちた場合と、一件が毎回失敗する場合を分ける

**実測**：Node 子プロセスで実 Scheduler と Reader を使い、1 ページ目の #1 登録後、2 ページ目の模擬 fetch 内で子自身を SIGKILL。別プロセスで同じ SQLite を開いた。これは Electron IPC を通さない、登録までの検証。

| 時点 | 一覧・詳細の取得 | DB の結果 |
|---|---|---|
| T+1 | なし | 親 1、成功時刻 null。claim 済みのため即再開はしない |
| T+60,000 | ページ 1・2、詳細 #2 のみ | #1 の親 ID は不変、親 2、成功時刻を更新 |
| T+120,000 | ページ 1・2 のみ | 親 2 のまま |

**別の実測**：毎回一覧 #1, #2, #3 を返し、詳細 #2 だけ 404 にする。初回は詳細 #1, #2、次回は #2 のみ。親は 1 件、成功時刻 null のまま。404 を解除した回に #2, #3 が登録された。現行の例外処理は監視単位なので、既登録を飛ばせても **失敗行より後ろが毎回止まる**。

**追加試験・対策案**：

- claim 直後、詳細受信後かつ登録前、登録 COMMIT 後でそれぞれ終了。再開後は既存親を再利用し、未登録だけ作る。長い間隔でも取りこぼしを減らすなら、未完了世代を残して旧所有者の失効後に限り再走査する。単に起動時に全件を期限到来にしない。
- 1 件固有と確認できた詳細失敗は未解決として残し後続へ進む。#3 は初回に登録、復旧時は #2 のみ。失敗中は全走査成功としない。認証失敗・制限・一覧破損・停止は局所失敗扱いせず走査を止める。
- [Main の一覧送信](../../apps/desktop/src/broker.ts#L36-L52) と [Core の受信](../../apps/desktop/src/core.mjs#L13-L32) は別で、送信完了は登録完了ではない。詳細を保留したまま一覧の次ページを 429 にし、Main を残した Core 終了と両方の終了を比較。再開後も期限前 GET 0、未登録のみ回収、最終的に承認済みの各親から回答 1 件。実 Reader だけの試験では代替できない。

### P1-3　長い休止と時計補正を区別する

[起動時と周期走査](../../packages/core-runtime/src/worker.ts#L108-L175) は `Date.now()`、[有効化](../../packages/core-runtime/src/database.ts#L194-L209) は SQLite の壁時計を使う。[Electron の復帰通知](../../apps/desktop/src/main.ts#L77-L84) は [Core の生存確認](../../apps/desktop/src/supervisor.ts#L36-L52) と購読復帰に使われ、Routine の安定待ちではない。

**実測**：正常走査から壁時計を 24 時間進めて tick すると一覧 1 回、次回はその時点から 60 秒後。直後に 24 時間戻すと GET 0、次回予定は約 24 時間先に残った。前進だけなら停止分をまとめる仕様どおりだが、時刻訂正なら監視が長く止まる。

**追加試験・対策案**：タイマーを発火させず一晩進め、短い復帰 → 再スリープ → 安定復帰の順で通知する。復帰通知と期限切れ tick の順を入れ替えても、安定するまで claim せず、安定後は 1 走査、次回は間隔後。手動停止中は 0。壁時計の逆行も含め、保存した観測時刻と経過時計の差で異常を検出し、通常予定だけを再計算する。過去の成功記録を未読境界にせず、制限期限と走査世代は巻き戻さない。再起動をまたいで時刻だけから睡眠と補正を完全に識別できるとは仮定しない。

## どの OSS の何を採用するか

以下は公開差分とそこで追加・削除された試験。別製品の仕様やテスト結果をそのまま Turnstone の保証にしない。

| 対応 | 修正・リバートと回帰試験 | この調査への適用 |
|---|---|---|
| P0-1・P1-3 | [Nod #1749](https://github.com/n8n-io/nod/commit/d651cfb0bdc8f219a3acb5f7be9a312d95290226) は復帰後 90 秒の安定待ち。30 秒経過時は実行 0、元の予定を保持した別 job を 60 秒後に実行。再予約時も job ID・revision・予定・有効状態を照合。 | 予定と開始可能時刻を分離する。90 秒という値自体は移植しない。 |
| P0-1 | [Orca #54910](https://github.com/stablyai/orca/commit/43857aa6be8e52c7cc464d2b4f147c7ad9da4a0d) は再起動後のメール再配信に、起動待ち・新着との競合・停止済み 100 件の試験を追加。[#55636 の理由](https://github.com/stablyai/orca/pull/55636) は所有者変更や再送で停止済みエージェントを起こし、逆に旧メールの制限が新着へ残ること。[リバート差分](https://github.com/stablyai/orca/commit/3f509abff10589cb554c9f27603c7e0d8feb1611) は試験も削除。後の別変更 [#62573](https://github.com/stablyai/orca/commit/24a8bfa3e456d08c86107c472c405ed7cc989153) はアイドル退避と利用者停止を分けて検査。 | 復旧許可を監視 ID だけで共有しない。古い仕事を拒否する試験と、新しい仕事を妨げない試験を対にする。 |
| P0-1 | [Nuphos #2506](https://github.com/nuphos/nuphos/commit/0fcd8fc5644f6b0037b4692d3365098dd739ad6b) はモバイルで切替成功時に revision を上げ、古い一覧応答を破棄。差分に自動試験はない。[Orca #53266](https://github.com/stablyai/orca/commit/e5b903f2083688820f042ff044c4f4c760020e98) は一時停止中の定刻を再生せず、次の未来の予定に進める試験を追加。 | 前者は画面の競合。後者のカレンダー仕様と異なり、当方は再開時に現在の open を即時照合し、停止中の時刻枠は再生しない。 |
| P0-2 | Octokit の [#438](https://github.com/octokit/plugin-throttling.js/commit/6c361d45f07b8adf5fda11340ffaf3aee8a1ecfb) は二次制限の文言変更、[#594](https://github.com/octokit/plugin-throttling.js/commit/5335870a005c9dafc3280f221e89bac9d8fab361) はヘッダー欠落時 60 秒、[#740](https://github.com/octokit/plugin-throttling.js/commit/128ecb6b7c252789906300b29b0f98dd874b27cd) は 403・429 の双方を試験。[go-github #2635](https://github.com/google/go-github/commit/da244a46bd86e17b8f103b6ded6833359821d8e9) はクライアント内で二次制限中の次の通信を阻止する試験を追加。 | エラー名だけでなく実際の HTTP 回数を検査。プロセス再生成をまたぐ保存は当方の追加要件。 |
| P0-2・P1-2 | [Nod #1931](https://github.com/n8n-io/nod/pull/1931) は接続サービスの拒否を識別し、副作用開始前の読取に限り一度再試行。書込みは 1 回、待機中の Stop では再試行しない試験を追加。 | 読取の再試行を親全体の再送に広げない。GitHub の待機期限より早く試す根拠にはしない。 |
| P1-1 | [Orca #8658](https://github.com/stablyai/orca/commit/7d8c4fdca116fffb9ad7d27074b75a66bf236a1d) は GitHub 検索の順序を更新日時降順に固定し、境界を含めて再取得。リポジトリを含む ID の重複、補充、進捗なし、取消を試験。 | 検索カーソルと REST の番号ページは異なる。同時刻だけで一ページ埋まると進捗なしで止まるため、完全回収の証明にはならない。 |
| P1-2 | Nuphos [#6082](https://github.com/nuphos/nuphos/commit/6a02e50987b04c7dd445ce3918fb19b2bb4c3476) は再起動時、出力前なら再投入、ファイル書込後なら再投入しない試験を追加。[#6216](https://github.com/nuphos/nuphos/commit/4a0bb04cc29fc0e5cc1f632985fff06e33d9c8dc) は後者を「未実行」と通知して手動重複を誘う問題を直し通知文も検査。 | 未取得・登録済み・配信済み・中断を区別。「未実行」一括表示や一括再送を避ける。 |
| P1-3 | [Orca #46933](https://github.com/stablyai/orca/commit/fc05029f3fbb13690924364ead0814ea4d16e04a) は一瞬の復帰で保留した予定が翌日も猶予内扱いになる問題を修正。控除は安定待ち＋1 tick まで。短い復帰 2 回と、復帰通知より先に tick が届く順序を試験。 | 復帰時の保留は無期限の実行許可ではない。安定時点で enabled・世代・期限を再評価する。 |

## 既存試験をどこまで信用できるか

| 既にある防御 | 追加する境界 |
|---|---|
| [Scheduler 単体](../../packages/providers/test/routines.test.ts#L19-L101) は再走査、遅い 429、2 ページ目の延期を検査。ただし Map の Store に `has` がなく詳細 GET を通らない。 | 実 SQLite＋Reader で P0-2、P1-1、P1-2。さらに [Desktop の詳細制限試験](../../apps/desktop/test/core.test.ts#L248-L255) を両プロセス再生成まで延ばす。 |
| [Worker](../../packages/core-runtime/test/worker.test.ts#L491-L501) は保留中の tick に起床要求が来たときの再走査を検査。[Electron](../../tests/e2e/routines.spec.ts#L81-L115) は成功後の停止・再開と委任中の強制終了を検査。 | 成功前の停止と同値再開は P0-1。時計を独立に動かす試験は P1-3。 |
| [実装版 chaos](../../tests/chaos/live-routine.test.ts#L113-L161) は親の拒否で予約維持、子の不完全応答で解放を検査。[親自身](../../packages/core-runtime/src/store.ts#L63-L68)・[子経由](../../packages/core-runtime/src/store.ts#L313-L318) とも `invalid_response` の扱いに注意。 | 走査成功後に子の一時障害が[再試行上限](../../packages/core-runtime/src/worker.ts#L229-L242)に達する例を追加。予約あり・回答 0 を「配信済み」にせず、明示取消・拒否を勝手に再送しない。 |

朝の次のデモでは、**模擬 PR を 2 ページに分け、1 件目の登録直後に落とし、再開後も 1 件目の親 ID が変わらず 2 件目だけが増えること**を見せる。その後、子と親を個別承認し、各親の確定回答が 1 件ずつであることを確認する。画面の「最終成功」だけでは判定しない。
