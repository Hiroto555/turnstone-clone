# Round 3｜並列委譲・外部書き込み・配布時の復旧境界

[計画](../../Turnstone-overnight-plan.md)・[アーキテクチャ](../ARCHITECTURE.md)・[Round 2 の C2 / B4](round2-acp-vault-desktop-hardening.md) を [main 0f25004](https://github.com/Hiroto555/turnstone-clone/commit/0f250042cb4067725ff5d5b89db2dc97c265ae2e) の実装と照合した。**親の再予約は SQLite 内で一度、外部送信は不明なら止める。更新はこの二つの復旧規則を壊さないときだけ許す。**

各表は左から原因、影響、対策、検証、変更先の順。出典の差分・テストと Turnstone への提案を区別した。再現欄は今後の受入試験で、実機・本番での実施報告ではない。SQL は Core の移行・取引に組み込む案。既存の GitHub GET 限定、Routine の単一子、Codex のツール拒否は個別の導入条件を満たすまで維持する。

略記：[S](../../packages/shared/src) = shared、[C](../../packages/core-runtime/src) = core-runtime、[P](../../packages/providers/src) = providers、[D](../../apps/desktop/src) = desktop。各 src 配下を示す。新設箇所には「新」を付けた。

## 1. C2｜親が待つのは通知の数ではなく、確定した子集合

[現行の reconcile](../../packages/core-runtime/src/store.ts) は終端の子を最大 128 辺読み、**各辺で**親を queued / failed にする。単に [one_active_child](../../packages/shared/src/schema.sql) を外すと、最初の一件で親が待機を抜け、残る子は claim の親待機条件を満たせない。同一走査で二件読めば二度目の遷移が取引全体を戻し得る。Orca の三件は表示・引き渡しの事例で、SQLite の並列 join 自体の修正ではない。

| 出典（PR/コミット URL） | 発生条件 | ユーザー影響 | 設計上の不変条件 | 再現テスト仕様 | Turnstone実装設計（対象ファイル・スキーマ差分） |
|---|---|---|---|---|---|
| C2.1 [Goose #12632](https://github.com/aaif-goose/goose/pull/12632) 状態機械版の子 session と scheduling marker の保存テスト | delegate がすぐ戻り、同一ラウンドの別の呼び出しより先に子が終了し得る。Goose はツール群の後に JoinSet で実行する。 | 早い一件だけで回答、または復帰時に同じ子を再作成。 | 子の列挙完了を永続化するまで実行も合流も不可。実行枠を待機親に費やさない。 | 3 子の 2 件目挿入時、seal 前、COMMIT 直後に別々に SIGKILL。別接続から見える子は 0 か 3。並列度 1 でも完走し、再試行で子 ID は不変。 | C/store.ts の delegate を単要素ラッパーにし、C/worker.ts の Step を有界配列に拡張。下記 v2 の fanouts と世代付き delegations を一括作成。 |
| C2.2 [Orca #55767](https://github.com/stablyai/orca/pull/55767) → [#56273 差し戻し](https://github.com/stablyai/orca/pull/56273) | 投稿順を別保存しページ外の返信まで取得。中継サイズ超過と再読込負荷で撤回。差し戻し後も保存済み handoff を再オープンして一度だけ完了するテストを残した。 | 履歴を開けない。旧形式の進行中データを捨てる移行なら未配信。 | 表示順は実行の所有権ではない。古い未消費の委任は移行後も一度だけ処理。 | v1 に解決済み履歴＋未解決かつ成功済みの子を入れる。移行途中で kill、再起動と再走査を各 2 回。旧イベント ID・本文不変、旧子の再実行 0、親の再予約 1。 | C/database.ts で下記バックフィル。C/catalog.ts と D/thread.ts は childRunId を安定参照にし、ページ外の子結果を全メッセージに複製しない。events の DDL は維持。 |
| C2.3 [Orca #57433](https://github.com/stablyai/orca/pull/57433) bot-group-journal.test.ts | 開始した turn に別の accepted steer が合流。テストは steer を先に並べても live / saved とも本文を opener だけに帰属させる。 | 二箇所に同じ返信、次のプロンプトにも二重引用。 | 親・世代・step・子 ID で帰属を確定。通知は起床のヒントだけ。旧世代の結果を新世代へ移さない。 | g と g+1 で同じ stepKey を使い、g の完了を遅延再送。g+1 は逆順・重複・別接続同時完了。要約入力は g+1 の各結果一回、assistant と対応イベント各一件。 | C/worker.ts の children 全履歴取得を対象世代の ordinal 順へ変更。S/domain.ts・S/api.ts の strict DTO に任意の generation / ordinal を追加。既存 messages と one_message_event は維持。 |
| C2.4 [Orca #26762](https://github.com/stablyai/orca/pull/26762) 遅い起動失敗と再 dispatch、[Goose #12632](https://github.com/aaif-goose/goose/pull/12632) 取消記録 | 子の確定報告後に起動 ACK が失敗。Orca は確定結果を優先し teardown しない。兄弟の一斉停止は Turnstone 独自方針。 | 成功の取り消し、失敗後も兄弟が送信、再起動後に中止済み作業を再開。 | 終端は不変。最初の確定失敗で未終端の兄弟を閉じ、全員終端を確認して親を一度だけ失敗にする。 | A 成功後に古いエラー、B 最終失敗、C 実行中、D queued。C の遅い成功と親取消を競合。A 成功維持、C/D の未終端分は取消、未解決辺・lease・最終回答 0。親終端イベントは一件。 | C/store.ts の recover / cancel / reconcile を同じ集合処理に接続。C/worker.ts は COMMIT 後に対象だけ abort。新しい run 状態は不要。 |

### C2.1–2｜v1 → v2 の切替

Core のみがプロファイルを所有し、更新前バックアップを取った状態で実行。C/database.ts は空 DB と旧 v1 の追加 DDL（crash_recoveries 未導入）を現行の v1 手順で先に完了させる。S/schema.sql は v1 として固定し、新 S/migrations/002-fanouts.sql 以降を **新規 DB にも順に**適用する。S/package.json の exports に移行ファイルを含める。既存の v1 DDL を v2 に再実行して旧索引を復活させない。

各旧辺は一人分の sealed 集合。未解決を最後に並べ、時刻が同じなら rowid で決める。旧イベント自体には手を加えず、不足フィールドは childRunId で補う。旧版の複数解決済みステップの要約が必要な親は、明示的に legacy 集合全体を従来順で読む。新規世代とは混ぜない。

```sql
-- v1→v2。foreign_keys=ON は BEGIN 前。下の検査を通してから版を進める。
BEGIN IMMEDIATE;
CREATE TABLE fanouts (
  parent_run_id TEXT NOT NULL REFERENCES runs(id),
  generation INTEGER NOT NULL CHECK(generation > 0),
  batch_key TEXT NOT NULL,
  expected_count INTEGER NOT NULL CHECK(expected_count BETWEEN 1 AND 8),
  fanout_sealed INTEGER NOT NULL DEFAULT 0 CHECK(fanout_sealed IN (0,1)),
  joined_at INTEGER,
  PRIMARY KEY(parent_run_id, generation),
  UNIQUE(parent_run_id, batch_key),
  CHECK(joined_at IS NULL OR fanout_sealed=1)
) STRICT;
CREATE UNIQUE INDEX one_open_set ON fanouts(parent_run_id) WHERE joined_at IS NULL;
ALTER TABLE delegations RENAME TO old_edges;
CREATE TABLE delegations (
  parent_run_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  step_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 7),
  child_run_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  PRIMARY KEY(parent_run_id, generation, step_key),
  UNIQUE(parent_run_id, generation, ordinal),
  FOREIGN KEY(parent_run_id, generation) REFERENCES fanouts(parent_run_id, generation),
  FOREIGN KEY(child_run_id, parent_run_id) REFERENCES runs(id, parent_run_id)
) STRICT;
INSERT INTO fanouts
SELECT parent_run_id, row_number() OVER (
  PARTITION BY parent_run_id ORDER BY resolved_at IS NULL, created_at, rowid
), 'legacy:' || child_run_id, 1, 1, resolved_at FROM old_edges;
INSERT INTO delegations
SELECT e.parent_run_id, f.generation, e.step_key, 0, e.child_run_id, e.created_at, e.resolved_at
FROM old_edges e JOIN fanouts f ON f.parent_run_id=e.parent_run_id
 AND f.batch_key='legacy:' || e.child_run_id;
-- Core が旧辺と新辺の共通5列を双方向 EXCEPT で比較してから続行。
DROP TABLE old_edges; -- 旧 one_active_child もここで消える
CREATE INDEX unresolved_set ON delegations(parent_run_id, generation)
  WHERE resolved_at IS NULL;
CREATE TRIGGER sealed_no_insert BEFORE INSERT ON delegations
WHEN EXISTS (SELECT 1 FROM fanouts WHERE parent_run_id=NEW.parent_run_id
  AND generation=NEW.generation AND fanout_sealed=1)
BEGIN SELECT RAISE(ABORT,'sealed'); END;
-- Core が PRAGMA foreign_key_check と集合整合性を検査。
PRAGMA user_version=2;
COMMIT;
```

- **移行ガード**：取引開始後に版を再読し想定外なら中止。上の検査点で SQL を分割し、差分・FK 違反・待機親と開集合の不一致・孤児・解決済みなのに子が非終端なら ROLLBACK して診断。新しい版を旧バイナリで開かない。移行後は辺の追加を未封印時だけ、更新を resolved_at の NULL → 時刻だけに限定し、削除・再開封・所属変更を拒否する。
- **登録**：親の有効 lease を BEGIN IMMEDIATE 内で再検証。確定した計画ステップから Core が `batch_key`（新規は `plan:` 接頭辞）を固定。同じキーなら全 stepKey・順序・Bot・正規化済み保存入力を照合、一致は既存集合、不一致は conflict。新規だけ親ごとの max(generation)+1（初回 1）を割り当てる。attempt は再取得ごと、lease_processes.generation はプロセスごとに変わるため流用不可。
- **封印**：1〜8 件（提案上限）、step 重複なし、祖先 Bot・深さ・総入力予算を全件検証。集合 → 子 runs と列名付き辺 INSERT・イベント → 件数と連続 ordinal 照合 → seal → 親 waiting_for_child・lease 解放を同一 COMMIT。失敗は全件戻す。未封印集合が再起動で見えたら破損として隔離し、時間切れで封印しない。claim と hasOrphans でも開集合・封印・親待機・未解決所属を照合する。

**互換性の境界**：C/catalog.ts の delegations SELECT と C/store.ts の INSERT / resolve に generation・ordinal を明記する。S/domain.ts では旧イベントだけ両欄なしを許し、新しい辺は両方必須にする。S/api.ts と D/thread.ts は旧 SSE の再生と新しい snapshot の混在を試す。履歴表示は childRunId で統合し、旧イベントを UPDATE して埋め直さない。

### C2.3–4｜最後の一件を消費する取引

子の終端 COMMIT を通知の正本にする。起動・通常完了・定期走査のいずれも、未解決かつ終端の辺から **異なる親と世代** を上限付きで選ぶ。上限は候補集合の数だけにかけ、各集合の全件判定にはかけない。

1. BEGIN IMMEDIATE 内で開集合・親待機・封印・所属を再読。古い通知や既に閉じた集合は無操作。通常の一時エラーで queued に戻った子は未終端。終端だけを `WHERE parent_run_id=:p AND generation=:g AND step_key=:s AND child_run_id=:c AND resolved_at IS NULL` で解決し、変更一件のときだけ delegation.resolved を追加する。
2. failed（隔離を含む）または単独 cancelled があれば原因を確定。未終端の兄弟と配下を再帰的に cancelled、lease 削除、辺解決、配下集合閉鎖まで同じ取引。親自身の明示取消は親も cancelled とし再予約しない。競合は先に確定した終端を維持する。終端失敗が既にある集合では新しい子 claim も拒否。送信済みの操作は B4 に従い、取消で消去しない。
3. 下の条件付き UPDATE が一行を返した処理だけが、同じ取引で親の status と attempt を条件に transition する。全成功なら queued、失敗なら child_failed、単独中止なら child_cancelled を伴う failed。親更新失敗なら集合閉鎖も戻す。未完なら辺の解決だけ COMMIT。子結果の欠落は成功扱いせず診断する。

```sql
UPDATE fanouts AS f SET joined_at=:now
WHERE parent_run_id=:p AND generation=:g AND fanout_sealed=1 AND joined_at IS NULL
  AND EXISTS (SELECT 1 FROM runs WHERE id=:p AND status='waiting_for_child')
  AND expected_count=(SELECT count(*) FROM delegations
                      WHERE parent_run_id=:p AND generation=:g)
  AND NOT EXISTS (
    SELECT 1 FROM delegations d LEFT JOIN runs c
      ON c.id=d.child_run_id AND c.parent_run_id=d.parent_run_id
    WHERE d.parent_run_id=:p AND d.generation=:g AND
      (d.resolved_at IS NULL OR c.id IS NULL OR
       c.status NOT IN ('succeeded','failed','cancelled')))
RETURNING generation;
```

4. COMMIT 後に worker を起こす。再取得時は計画上の batch_key から対象集合を引き、全成功の結果だけを信頼しないデータとして合計サイズ制限付きで渡す。再試行で計画や子を再生成しない。親が再び委譲するなら別の確定ステップを使う。要約失敗の再試行予算は待機を挟んだ attempt 数と分ける。
5. [障害注入](../../tests/chaos/README.md) に最後の子の終端直後・集合 UPDATE 後 COMMIT 前・親再予約 COMMIT 直後を追加。IPC バリアで停止し二回復旧。待機→queued の遷移数、未解決数、最終行と SSE 再生後の表示数を別々に検査する。子が一件の既存試験も残す。

## 2. B4｜外部操作を run の retry から切り離す

[ApprovalGate](../../packages/core-runtime/src/approval.ts) と [Main broker](../../apps/desktop/src/broker.ts) は基準版ですでに provider の approvalId・attempt・hash・期限を照合する。Round 2 の B3 の古い前提をそのまま使わない。これは**モデル送信の許可**であり、ツールの許可でも、再起動後に外部が受理した証明でもない。[Ledger.once](../../packages/core-runtime/src/database.ts) はローカル操作と応答を一取引で確定する仕組み。外部 I/O をこの中で await しない。

| 出典（PR/コミット URL） | 発生条件 | ユーザー影響 | 設計上の不変条件 | 再現テスト仕様 | Turnstone実装設計（対象ファイル・スキーマ差分） |
|---|---|---|---|---|---|
| B4.1 [Nod #1152](https://github.com/n8n-io/nod/pull/1152) 同一引数で二度目の操作を再承認するテスト | 後の明示依頼を最初の依頼と同じものと判定。逆に毎回の tool call ID を使うと再生成が新規操作になる。 | 「もう一度」が実行されない、または再起動で二重送信。 | 意図の同一性と引数の一致は別。再実行は新しい人の依頼・新承認だけ。 | 同一依頼を別 attempt・別 RPC ID・兄弟から並行要求。同一操作行は一件。宛先だけ変更なら conflict。完了後に新規依頼なら別 ID、再承認までは送信 0。 | 新 C/operations.ts で下記 UNIQUE(intent_id,slot_key) と hash を別々に検証。モデルに ID や再実行判定を委ねない。 |
| B4.2 [Nod durable claim](https://github.com/n8n-io/nod/commit/0e46930fd07a6e32b74d2535960b26c823f5abba) → [#804](https://github.com/n8n-io/nod/pull/804) vault.test.ts | claim・入力・完了保存のいずれでも中断可能。テストは中断後の再要求でも websiteSubmissions が増えず、診断に秘密がないことを確認。 | 「失敗」と表示して再送すると、実際は既に届いた操作を重複させる。 | 外へ出す前に送信権を一回だけ永続消費。結果不明は未送信に戻さない。 | 下表の各境界で Core を SIGKILL。外部側は別プロセスで受理数を永続化し、二回の復旧と二重 IPC 後も合計 1 以下。 | 新 S/migrations/003-external-operations.sql、C/store.ts・C/worker.ts の retry / recover の前に台帳照合。D/broker.ts は確保済み許可を一度だけ使用。 |
| B4.3 [Nod #643](https://github.com/n8n-io/nod/pull/643) lost receipt / discarded status check | 受理後に応答喪失、照会中にダイアログを閉じる。Nod は submissionId と payloadHash で再照会し送信を抑止。 | 破棄した画面の遅い応答が別件を成功表示、または不明な操作を再送。 | 受理と業務完了を区別。照会は読み取りのみ、別操作に転用不可。 | 受理後にソケット切断。照会を遅延し別操作を表示。元 ID の行だけ更新。未対応・部分成功・一時的な未検出は再送 0。 | 新 S/operations.ts に公開用状態 DTO、D/Settings.tsx に「結果不明・照会」表示。C/server.ts・S/api.ts・S/ipc.ts に ID 指定の照会を追加。DB は下記 receipt_ref のみで生レスポンスは保存しない。 |
| B4.4 [Nuphos #2335](https://github.com/nuphos/nuphos/pull/2335) Stop → [#2353](https://github.com/nuphos/nuphos/pull/2353) 無出力 timeout | ACP の中継済み権限要求が利用者の返事を待ち続ける。明示停止を直しても timeout が別経路だった。両方で cancelled を返す回帰テスト。 | 閉じた画面で停止待ち。遅れた許可が別の子に届く危険。 | すべての終了理由が同じ一回限りの解放経路を通る。ACP の応答形式を MCP に流用しない。 | 2 子・2 サーバーで同じ RPC 番号。A の Stop、期限切れ、窓破棄、再接続を各々許可と競合。A の待機 0、古い許可無効、B はそのまま一度だけ応答。 | C/approval.ts と D/core.mjs・D/broker.ts に操作別の揮発性 permit を追加。D/main.ts の native dialog を直列化し待機列にも期限を適用。永続表に承認能力を置かない。 |
| B4.5 [Goose #10364](https://github.com/aaif-goose/goose/pull/10364) Linux の生成スレッド終了テスト、[#10013 Windows Job Object 配線の revert](https://github.com/aaif-goose/goose/pull/10013) | 短命の生成スレッドに長命 stdio 子の寿命が連動。Windows の撤回理由は差分だけでは断定しない。 | 別の作業の終了で接続が落ちる、または停止後も孫が生き続ける。 | サーバーの所有単位と一件の呼び出しを分離。直子の exit だけで隔離成功とはしない。 | 偽 stdio が stdin を閉じ stderr を連続出力、応答途中に exit、孫だけ残る三条件。待機は各一終端、他サーバー正常、回収不能なら再起動を保留。 | 新 D/mcp-host.ts が OS 所有単位を監督。新 P/mcp-stdio.ts はフレーム処理のみ。接続世代はメモリ、送信後の切断は台帳に記録。 |
| B4.6 [Nuphos #3751](https://github.com/nuphos/nuphos/pull/3751) HTTP 応答テスト、[MCP TypeScript SDK #332](https://github.com/modelcontextprotocol/typescript-sdk/pull/332) Last-Event-ID テスト | 長い POST がプロキシ無応答期限を超える。前者は JSON 前の空白、後者は切断したストリームの再開を扱う。 | サーバーが作業を続けているのにクライアントが再 POST。 | 接続回復と書き込みの再実行は別。空白・keepalive・202 はツール成功の証明ではない。 | 偽 HTTP が空白→JSON、SSE 一部→切断、受付直後に crash、再開時に同じイベントを二度返す。POST 1、許可された再開 GET のみ、終端最大 1。 | 新 P/mcp-http.ts に読み取り再開と送信を別関数で実装。D/mcp-host.ts は切断元の待機だけ解放。イベントカーソルはプロファイルの SSE と共有しない。 |

### B4.1–3｜操作台帳と二つの短い取引

最初は対話で明示した定型操作だけ。Core が受理時に保存した元依頼の ID（例：root の user message ID）と、承認前に固定した計画上の一枠を論理キーにする。slot_key は同じ効果なら委譲先を変えても同じ値。複数の意図した効果は事前に別枠とする。モデル再生成・再起動で枠を作り足さない。生成した operation_id は衝突時に既存行を引き直す。run_id は最初の実行主体に固定し、別の子は状態を参照できても送信権を奪えない。保留中の引継ぎは自動化しない。

```sql
-- v2→v3。プロファイル別 DB。時刻は Unix ms。
BEGIN IMMEDIATE;
CREATE TABLE external_operations (
  operation_id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL REFERENCES messages(id),
  slot_key TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  server_ref TEXT NOT NULL, account_ref TEXT NOT NULL, tool TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN
    ('pending','claimed','uncertain','accepted','rejected','cancelled')),
  claim_id TEXT UNIQUE, claim_attempt INTEGER, claimed_at INTEGER,
  receipt_ref TEXT, updated_at INTEGER NOT NULL,
  UNIQUE(intent_id,slot_key),
  CHECK((state IN ('pending','cancelled') AND claim_id IS NULL
         AND claim_attempt IS NULL AND claimed_at IS NULL)
     OR (state IN ('claimed','uncertain','accepted','rejected')
         AND claim_id IS NOT NULL AND claim_attempt IS NOT NULL
         AND claim_attempt>0 AND claimed_at IS NOT NULL))
) STRICT;
CREATE INDEX operations_recovery ON external_operations(state,run_id);
PRAGMA user_version=3;
COMMIT;
```

1. **準備・承認**：依頼と run の root・thread・所有者を DB で照合。許可済みツールごとに strict schema で型と上限を確認し、版、server 設定の digest、宛先、account と権限世代、tool 名、正規化した非秘密引数を決定的に直列化し SHA-256。秘密や低エントロピーの認証値は hash 対象にもせず不透明な参照のみ。pending 行を保存し、取引外で Main に範囲を表示。再起動後は保存済みの非秘密入力から同じ hash を再構成でき、かつ新たに承認された場合だけ先へ進める。拒否・取消は pending → cancelled。
2. **取引 A**：Main の一回許可と frozen 入力が一致したら Core が BEGIN IMMEDIATE 内で親子の生存、所有者と現在の lease、hash を再確認。次の UPDATE を COMMIT できた一者だけが非公開 IPC で dispatch する。0 行・COMMIT 不明なら送らない。claim_attempt は履歴であり、後で増える runs.attempt への FK にしない。

```sql
UPDATE external_operations AS o
SET state='claimed', claim_id=:claim, claim_attempt=:attempt,
    claimed_at=:now, updated_at=:now
WHERE operation_id=:op AND run_id=:run AND request_hash=:hash AND state='pending'
  AND EXISTS (SELECT 1 FROM runs r JOIN leases l
              ON l.run_id=r.id AND l.attempt=r.attempt
              WHERE r.id=o.run_id AND r.status='running' AND l.owner=:owner
                AND l.attempt=:attempt AND l.expires_at>:now)
RETURNING operation_id, claim_id;
```

3. **送信**：Main は同一 Core 接続・claim・permit と引数を再検証し、最終 await 後に失効を検査して同期的に許可を消費、登録済み宛先に一度だけ渡す。対応先に限り operation_id を先方の冪等キーにも使う。SDK・HTTP・プロキシの書込自動 retry を無効化できない経路は非対応。SQLite と先方を同時確定できない以上、最後の検査後の取消は送信を取り消せない。
4. **取引 B**：Core が operation_id、claim_id、hash、state=claimed と有効な試行を条件に、先方の確定受理なら accepted、効果なしが確定した拒否なら rejected、その他は uncertain に更新。公開可能な受領参照のみを残す。run の進捗も同一取引。期限切れの応答で run を成功に戻さない。照会からの確定は別の CAS（uncertain → accepted / rejected）で、元の run は再開しない。保留・照会結果は台帳を再読し、既存 events の CHECK を無断で広げない。
5. **復旧・取消**：起動時・lease 失効回収・shutdown・兄弟取消で送信権の所有者が失われた claimed だけを uncertain にする。有効な別 worker は触らない。未決着の操作がある run は自動 retry より先に停止（running → failed、errorCode=delivery_uncertain、取消なら cancelled を維持）。既に queued なら claim 直後・実行前にもガード。親の再要約や Routine 再登録で新しい ID を払い出さない。現行の invalid_response 時の routine_items 解放を外部書込に拡張しない。accepted は保存結果を参照し送信しない。照会不能なら「届いた可能性あり」を残し、明示確認なく再実行させない。

**取消との競合**：送信前に claim を奪い合うのは Core の取引 A、送信後に再送を防ぐのは同じ操作行である。取消が先なら A は 0 行。A が先なら、まだ送っていないように見えても uncertain とする。Main が生き残った場合も旧 fork の切断で未消費 permit と待機を失効させる。未解決の効果を新しい依頼で再発行しないよう、同一宛先・アカウント・操作・引数の不明行を確認し、照会か人による解決を先に求める。

**障害注入の判定表**（新 tests/chaos/live-operations.test.ts）。偽サービスは重複を自身で除かず、受けた POST 数と効果数を別々に記録する。Core だけを止めて Main が生き残るケースも含める。

| 停止バリア | 復旧時の台帳 | 先方受理数 | 復旧後の自動再送 |
|---|---|---:|---:|
| A の COMMIT 前 | pending、許可は破棄 | 0 | 0 |
| A の COMMIT 後、IPC 前 | uncertain（送信前でも推測しない） | 0 | 0 |
| 先方が永続受理後、応答前 / B の COMMIT 前 | uncertain → 照会でのみ確定 | 1 | 0 |
| B の COMMIT 後、親への通知前 | accepted、保存内容から復元 | 1 | 0 |

### B4.4–6｜MCP サーバーは接続ごとに故障を閉じ込める

- **権限**：provider 許可とは別に `(Core接続,run,attempt,operationId,approvalId,server設定版,接続世代,account,tool,hash,期限)` を束縛。表示内容は Main が登録簿と検証済み入力から生成。サーバー由来の説明を承認文や権限に変換しない。要求は接続・方向・型付き RPC ID で分ける。モデル、子、Routine、以前の「許可」から権限を継承しない。初版では逆方向の sampling・elicitation・roots は広告せず、未対応要求はプロトコル上のエラーで閉じる。
- **終了**：接続ごとの pending map と AbortController を所有し、Stop / timeout / close / EOF / EPIPE / 認証失効 / 窓破棄が同じ settleOnce を呼ぶ。タイマー・listener・許可を解放し、対応プロトコルでのみ取消通知。遅い応答を新接続に転送しない。復帰は上限付き backoff と再初期化・ツール定義照合まで。書き込みは復帰処理から呼ばない。
- **stdio**：任意コマンド実行 API は設けない。審査済みバイナリの絶対パス・固定引数・専用作業領域・最小環境で起動し、Main の IPC、Vault、DB、HOME、トークンを継承させない。OS のファイル・ネットワーク制限とプロセス群回収が確認できない環境では無効。別プロセス化だけを sandbox と呼ばない。stdout は UTF-8 行単位、長さ・同時数・待機量を制限、stdin の drain と別に stderr を捨てながら排水。秘密標識がログ・会話・SSE に出ないことを検査する。
- **HTTP**：固定 HTTPS origin と path、証明書検証、redirect 拒否。資格情報は Main から当該宛先だけに適用。接続・無進捗・総時間・受信バイト上限を分ける。再開対応が確定した同じセッションだけ Last-Event-ID を使用し、セッション喪失や結果不明なら B4.3 に戻す。ロードしたツール定義が変わったら旧許可を失効。信頼できない結果は長さ制限・公開 DTO 検証を経てデータとしてのみ扱う。

## 3. Desktop｜開発機ではなく配布された子プロセスを検証する

[実際の fork](../../apps/desktop/src/supervisor.ts) は execPath 未指定で ELECTRON_RUN_AS_NODE=1。したがって [開発用 Node 22.24.0](../../.nvmrc) と同じ実行系とは限らない。[desktop](../../apps/desktop/package.json) は Electron 44.12.2、現状の build は tsc + Vite。以下は **Builder で OS・CPU ごとに専用 Node 22 を同梱**する案。Forge は代替手段の注意点で、両方を同時導入しない。

| 出典（PR/コミット URL） | 発生条件 | ユーザー影響 | 設計上の不変条件 | 再現テスト仕様 | Turnstone実装設計（対象ファイル・スキーマ差分） |
|---|---|---|---|---|---|
| D1 [Electron #47706](https://github.com/electron/electron/pull/47706) GN の node_use_sqlite とソース追加 | Node 側の SQLite オプションが Electron のビルドに反映されず組込が欠落した版があった。現行採用版での再発を示すものではない。 | 画面は開くが Core が起動を繰り返す。 | Node の版だけではなく、実際の子で node:sqlite・必要 SQL・IPC を検査。 | PATH に Node のない端末で署名済み成果物を起動。別途 SQLite 非対応のテスト用子では ready 0、旧 DB への書込 0、恒久エラーで停止。 | D/supervisor.ts に専用 execPath、D/core.mjs に起動前検査。C/database.ts は組込のまま。DB 差分なし。 |
| D2 [Orca #13853](https://github.com/stablyai/orca/pull/13853) SQLite worker の asarUnpack 回帰、[Forge #3822](https://github.com/electron/forge/pull/3822) pnpm 設定テスト | Orca は配布時だけ worker entry を見失い履歴が消えた。Forge の当該変更は hoist 設定を確認するがワークスペース外の動的 import までは保証しない。 | 配布版だけ起動不能、または初めて provider を使った時に失敗。 | Node が読む依存一式を実ファイルで同梱。開発 checkout や pnpm ストアへのリンクに依存しない。 | 空白・日本語を含む読取専用インストール先へ移す。リポジトリなしで新規 DB、旧版移行、Brain、Main の provider 読込を実行。schema.sql を抜いた fixture は配布検査で失敗。 | 新 apps/desktop/electron-builder.yml の extraResources、D/core.mjs・D/auth.ts の解決先を下記に統一。S/package.json の SQL exports も配布対象。 |
| D3 [Builder #10265](https://github.com/electron-userland/electron-builder/pull/10265) 異種 OS の rebuild、[Forge #3793](https://github.com/electron/forge/pull/3793) 隠しディレクトリの .node 展開 | ホスト用バイナリが残る、または展開 glob から漏れる。 | 特定 CPU のみロード失敗。 | 組込 SQLite と native addon を区別し、addon は読み込むプロセスの ABI ごとに作る。 | arm64 / x64 それぞれでヘッダーと実ロードを検査。逆 CPU、隠しディレクトリ配下のテスト addon で検査漏れを防ぐ。 | 初版は別 SQLite addon 不要。将来必要なら新 apps/desktop/scripts/stage-runtime.mjs で Node 用と Electron 用を分離。DB フォーマットの互換性は別試験。 |
| D4 [Nod #2177](https://github.com/n8n-io/nod/pull/2177) 署名時の依存固定、[#537](https://github.com/n8n-io/nod/pull/537) イメージ内のアプリ検証、[Forge #4234](https://github.com/electron/forge/pull/4234) MakerPKG の条件分岐テスト | 短い絵文字ファイルで署名走査が失敗。別件では app の ticket を後付けすると作成済みイメージに入らない。MakerPKG の当該版は identity と osxNotarize の両方を要求。 | リリース失敗、オフラインの初回起動で拒否。 | 配布する内側のコードから署名し、最終媒体から再検証。署名成功と公証完了を区別。 | 絵文字を含む短い資産を追加し、DMG を mount して内側の app と Node を検証。署名後に変更した fixture・設定片方欠落は公開不可。 | 新 .github/workflows/release.yml に下記 macOS ゲート。builder 設定と lockfile を固定。DB 差分なし。 |
| D5 [osx-sign #443](https://github.com/electron/osx-sign/pull/443) profile 有無の fixture、[Orca #29608](https://github.com/stablyai/orca/pull/29608) ロック解除後の再読込テスト | Developer ID でも制限付き Keychain group を使う場合、profile と識別 entitlement が対応しない。また鍵ロックは削除ではない。 | 更新で再認証を要求、古い暗号文を失う。 | OS 保管庫の主体を Main に固定。解読不能と未登録を分離。 | 旧署名版でダミー値を保存→更新→ロック中に読込→解除。暗号文は不変、解除後に再読込。異なる識別子・不適合 profile はリリース検査で拒否。 | D/auth.ts の Vault と D/main.ts の userData を維持。新 apps/desktop/build/entitlements.mac.plist は用途別最小権限。Core に鍵共有を足さない。DB 差分なし。 |
| D6 [Builder #9590](https://github.com/electron-userland/electron-builder/pull/9590) AppRun と desktop snapshot | desktop 起動引数だけでは CLI 起動と挙動が異なる。変更後の AppRun も環境判定により --no-sandbox を付加し得る。 | 起動できても Chromium の隔離が失われる。 | sandbox を落として起動しない。BrowserWindow 設定だけで判定しない。 | 一般ユーザーで user namespace 利用可 / 制限あり、CLI / desktop 双方を検証。実 argv と preload の process.sandboxed を照合。分離不可なら起動拒否。 | 新ビルド検査で AppRun と .desktop の暗黙引数を検査。D/main.ts は不許可フラグなら窓と Core の作成前に終了。D/auth.ts の basic_text 拒否も維持。DB 差分なし。 |
| D7 [Builder #9990](https://github.com/electron-userland/electron-builder/pull/9990) SHA-512 の符号化と Linux 検証テスト | digest の hex / base64 判定とパッケージ署名は別。deb / rpm の検証設定はインストーラー依存で AppImage の署名保証ではない。 | 改変版を受け入れる、正常な更新も失敗する。 | 取得と適用を分け、信頼済み公開鍵で署名した更新情報と実体を照合。 | manifest と実体の同時置換、旧版、別 arch、期限切れ、部分 download の全てで install 0。 | 新 D/updater.ts が検証済みファイルだけを stage。適用記録はプロファイル内の別ファイル。DB 差分なし。 |
| D8 [Orca #51439](https://github.com/stablyai/orca/pull/51439) 起動中も計上、[#53956](https://github.com/stablyai/orca/pull/53956) → [#54369 修正を部分撤回](https://github.com/stablyai/orca/pull/54369) | 起動途中の作業が再起動影響から漏れた。全 OS 一律 8 秒に短縮後、watchdog テストは macOS / Linux 20 秒・Windows 8 秒に戻った。 | 保存より先に終了、更新時に窓が再表示。 | 起動中・終了中も所有中。期限は強制インストールの許可ではない。 | 起動 ACK 前、承認中、子 2/3 件完了、close 遅延、activate 同着で更新要求。未排出時は install 0、成功時は一度だけ。 | D/main.ts・D/supervisor.ts・D/core.mjs、C/server.ts・C/worker.ts に更新専用 drain を追加。通常の stop と別経路。C2 / B4 の状態を利用。 |
| D9 [Orca #52754](https://github.com/stablyai/orca/pull/52754) vacuum 撤去、writer・固定 reader との競合テスト | 保守書き込みが保存と競合。古い読者がいると checkpoint が進み切らない。更新時バックアップへの適用は類推。 | DB 本体だけの退避では直近の確定行が失われ、委譲や送信が再発し得る。 | WAL は DB の一部。完全なバックアップと排他がない限り置換・移行しない。 | 別接続で読み取りを固定し、その後に子結果と claim を COMMIT。更新・再起動後に両行、最大 event ID、FK、外部受理数を比較。 | C/database.ts に SQLite backup と検証を追加。現行 PASSIVE 計測を維持し更新経路で vacuum しない。新スキーマは C2 / B4 のみ。 |

### D1–3｜リリース用ディレクトリと起動契約

- **構成**：Main・preload・renderer とその production 依存は app.asar。別途 `process.resourcesPath/runtime/` に `bin/node`、`apps/desktop/dist/core.mjs`、`packages/{core-runtime,brain,providers,shared}/dist`、各 package.json、shared の **src/schema.sql** と migrations、推移依存を含む自己完結した node_modules を配置。macOS の実行ファイルは署名対象の Contents/Helpers 等に配置し、OS 別 manifest でパスを固定する。外部を指す symlink は検査で拒否。開発用依存の丸ごとコピーはしない。
- **二つの入口**：[core.mjs](../../apps/desktop/src/core.mjs) の ../../../packages が成り立つ相対配置にする。[auth.ts](../../apps/desktop/src/auth.ts) の動的 import は Main からも必要なため、D/supervisor.ts の packages 定数を配布時は上記 runtime/packages に向ける。外部 Node は app.asar の仮想 FS に依存させない。Forge を選ぶ場合は packagerConfig.extraResource で同等の stage を渡す。
- **子の起動**：署名・ハッシュ・arch を確認した固定パスで `fork(entry, [], {execPath: nodePath, execArgv: [], stdio: ['ignore','ignore','ignore','ipc'], env: allowedEnv})`。配布時は ELECTRON_RUN_AS_NODE や NODE_OPTIONS、開発 PATH に依存せず、既存の秘密なし環境と非公開 start / ready を維持。Electron 側で [RunAsNode fuse](https://www.electronjs.org/docs/latest/tutorial/fuses) を無効にした成果物でも試験する。既存方式のまま fuse を先に切らない。
- **実行検査**：移行前に子自身の process.versions.node、arch、SQLite 版を許可リストと照合。動的 import で DatabaseSync と backup を確認し、一時ファイルで WAL、FULL、STRICT、json_valid、unixepoch('subsec')、RETURNING と再オープンを試す。静的 import 失敗も識別できるよう新 D/runtime-bootstrap.mjs から検査後に core.mjs を読み込む。この場合の entry は同じ dist 内の bootstrap。失敗は非再試行の診断コードだけを Main に渡す。
- **native が必要になった場合のみ**：Node 側は同梱 Node、Electron 側は対応する Electron headers で別に再構築し、OS・arch・ABI・依存ロック別にキャッシュ。Node-API でも OS と arch は検証。実行ファイル・共有ライブラリ・.node を実ファイルとして配置し署名前に検査。組込 node:sqlite に electron-rebuild や asarUnpack をかけても D1 は直らない。

### D4–6｜OS 別の公開条件

**macOS**：arm64 / x64 を分け、Node と Helper → app の順に Developer ID Application で署名。Hardened Runtime と timestamp を有効化し、JIT 等は実際に必要な実行主体だけに許可。署名後にバイナリを差し替えない。app を ZIP 等で公証に提出し Accepted を待つ → app に staple・validate → DMG 作成・署名・公証・staple。最終媒体を mount し内側の app にも `codesign --verify --deep --strict`、`xcrun stapler validate`、`spctl --assess --type execute` を実施。PKG 採用時は Developer ID Installer と PKG 自体の公証も確認する。PR の無秘密 CI と署名付きリリース検査を分ける。

bundle ID、Team、productName、userData の基準パスを更新前後で固定し、署名済みの entitlement を実体から比較する。safeStorage の通常利用に共有 Keychain group を一律追加しない。必要になったときだけ profile が許可した group・application identifier・team identifier の一致を検証する。復号失敗でファイルを上書きせず、取得不能と ENOENT を分ける。Main 以外で Vault を開かない。

**Linux**：生成済み AppRun が隔離を自動解除する構成は不採用。安全なランチャーを固定できなければ AppImage を公開せず、対象 OS がサポートするパッケージ方式を選ぶ。FUSE 非対応と Chromium の隔離不可は別診断。root 実行・ホスト全体の制限緩和を対処にしない。現行 [CI](../../.github/workflows/ci.yml) の xvfb 上の開発版 E2E に加え、配布版の sandbox と libsecret / KWallet 不在時の保存拒否を試験する。

### D7–9｜更新の順序と復旧点

1. **stage**：ダウンロードは実行中でもよい。自動終了時の無条件 install を無効化し、アプリ同梱の信頼鍵で署名済み manifest（製品・channel・版・OS・arch・期限・サイズ・digest・対応 DB 版）を検証。部分ファイルを分離し、適用直前にも実体を再検証。macOS は署名主体も確認。新 D/updater.ts は `userData/update-state.json` に元版・対象版・段階・バックアップ ID を一時ファイル→fsync→rename で残す。資格情報は含めない。
2. **quiesce**：Main の単一起動ロックを保ったまま activate / retryCore / 自動再起動・新規承認・書込 IPC を止める。Core も新規 POST、Routine 走査、lease 取得を停止。起動中の fork、保留中の許可、実行中の子・孫、外部 claim、ファイル保存、予約済みタイマーを含め再点検する。初版は未完の作業があれば適用を延期し、ゲートを戻して通常実行を続ける。待機親だけを見て idle としない。
3. **drain**：明示的な中断再開に対応する段階では、進行中の読み取りは停止し再実行可能な run だけを lease 照合下で queued に戻す。sealed 集合と完了済みの辺は保持。外部送信中は結果を確定するか B4 の uncertain を保存してから停止。Main の broker は結果保存まで生かす。MCP / Codex のプロセス群回収、Brain の保存、HTTP / SSE と保守タイマーの停止を待つ。現行 Supervisor.stop の 5 秒後 SIGKILL や Worker.close の一律 shutdown retry を更新許可に使わない。
4. **backup → close**：Core の最後の書き込み後、接続を閉じる前に [Node SQLite backup](https://nodejs.org/docs/latest-v22.x/api/sqlite.html) を別ファイルに取り、integrity_check=ok、foreign_key_check 空、user_version と最大 event ID・操作件数の一致を確認する。PASSIVE は計測であり完了保証ではない。読者残留・容量不足・検証失敗なら適用中止。[WAL](https://sqlite.org/wal.html) / SHM を手で消さず、稼働中の DB 単体をコピーしない。移行対象外の Brain・Vault は更新で置換しない。
5. **install**：Core が DB close 後に同じ更新 ID で drained を返し、Main が正常終了と child の close を確認した場合だけ一度適用。現行 disconnect 時の強制終了と区別し、before-quit の preventDefault → app.exit が updater の終了経路を奪わないよう専用状態を設ける。期限超過・不明終了時は適用しない。既に閉じた Core を戻す場合は旧所有者の消滅を確認してから旧版を再起動する。
6. **verify**：新バイナリが排他取得 → 能力検査 → 版照合・取引移行 → DB と台帳の整合確認 → C2 / B4 復旧 → ready の順で進む。検証完了まで scheduler・外部 dispatch は閉じておく。途中で落ちたら段階ファイルだけを信じず実際の版と DB を再読。移行前なら互換な旧版へ戻せる。移行後は旧版が読めない DB を開かず修正版を優先。新しい操作や人の編集が発生した後のバックアップ自動復元は禁止。送達証拠を巻き戻すと二重送信になる。

**出荷判定**：新 tests/e2e/packaged-update.test.ts で旧インストール → 同じ userData の新インストールを往復検証する。各段階の直前・直後にプロセスを止め、writer は同時に最大一つ、DB と SSE の確定 ID は欠落なし、成功親の最終回答は一つ、外部の自動再送はゼロを同時に満たすこと。未対応 OS や未検証の署名経路では自動適用を有効にしない。
