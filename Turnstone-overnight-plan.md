# Turnstone クローン 本番品質オーバーナイト構築計画

2026年12月13日 ｜ 計画メモ v0.2（実行確定版） ｜ 時刻はすべて日本時間

> **実行方針（確定）**: 朝7時過ぎの Codex usage reset に向けて、専用 Devin Bot を指揮官とし、**GPT-6.3 Astra (Preview)** の並列子セッションを最大限に活用して本番品質の個人用 Turnstone / Grok Bot クローンを構築する。A/B/C 比較実験は行わず、最初から 20+ OSS の実運用履歴（PR・コミット・リバート・回帰テスト）を設計とテストに織り込む。`main` ブランチへの自動マージを含め、リポジトリ内の開発・統合は自律実行を許可する。

## 1. 目指すプロダクト（Turnstone / Grok Bot クローン）

手元で動く個人用の **ローカルファースト AI Bot デスクトップアプリ**。複数の専門 Bot を持ち、個別記憶と共有 Brain（人が直接開いて編集できるプレーンファイル）を備え、親 Bot から子 Bot への非同期委任・クラッシュ再起動からの確実な復旧・定期実行と外部連携（まず GitHub PR 調査）を本番品質で実現する。

### 確定した技術スタック・アーキテクチャ

| レイヤ | 採用技術・方針 | 選定理由 |
|---|---|---|
| **Desktop Shell** | Electron + TypeScript（`contextBridge` 最小権限 IPC） | 本家 Grok Bot・Orca・OpenGrokBot と同じ主流構成。Mac 配布と OS 連携が現実的 |
| **UI (Renderer)** | React + Vite + TypeScript | Playwright によるブラウザ E2E と Electron 統合の両方が高速に回る |
| **Core Runtime** | 独立したローカル Node ハーネスサーバー（HTTP + SSE） | OpenGrokBot 方式。サーバー単体での SIGKILL 再起動テスト・障害注入が圧倒的に安定 |
| **永続状態（ジョブ・会話）** | SQLite（WAL モード）＋ Lease / Heartbeat / 冪等キー | 親子委任の状態遷移・クラッシュ後のリコンサイル・二重配信防止を厳密に保証 |
| **記憶・Brain** | プレーンファイル（Markdown + YAML frontmatter） | Turnstone と同じく人が直接編集可能。3-way マージ＋Tombstone で削除復活を防止（Orca #63880） |
| **モデルプロバイダ層** | 共通ドライバ抽象（OpenAI API キー ＋ ChatGPT Subscription OAuth） | Turnstone 方式。公式 Codex / OpenAI ログイン経路と API キーを統一イベントストリームに正規化 |
| **外部連携（初夜）** | GitHub PR 読み取り＋定期実行（Routine） | 朝のデモ「新着 PR を親→子で調査・要約し、途中再起動しても重複なく 1 件届く」を実動確認 |

> **OAuth と夜間テストの境界**: ChatGPT Subscription OAuth は対話ログインが必要なため、夜間無人の実接続 E2E は OpenAI API キー（またはテスト用モックドライバ）で通し、OAuth 側はログイン導線・OS キーチェーン/safeStorage 保存・リフレッシュミューテックス・失効時 UX・モックテストまで完遂させ、朝に実アカウントで 1 回ログイン確認できる状態にする。

## 2. 本番品質の不変条件（Vibe Coding との決定的な差）

以下をテスト可能な不変条件（Invariants）として設計と CI に組み込む。

1. **記憶の削除保護（Orca #63880 系）**: Bot が記憶を読み込んだ後に人が項目を削除し、古い内容を持つ Bot が別項目を更新しても、削除された項目は復活せず別の更新だけが残る。ファイル書き込みは atomic write（tmp → fsync → rename）＋自己書き込みループ抑止。
2. **クラッシュ復旧と単一配信（Orca #63517 系）**: 子 Bot への委任を永続化した直後に Node ハーネスサーバーを SIGKILL して再起動しても、委任は放置されず自動再開し、ユーザーへ届く最終結果は必ず 1 件だけ。
3. **待機中と失敗の厳密な分離（Orca #59210 系）**: 子 Bot が作業中に親 Bot がターンを終えても、親は `waiting_for_child` として保持され、誤った失敗通知や再委任が起きず、子の完了イベントで親が再開する。
4. **SSE 再接続の無欠損**: すべてのラン・スレッドイベントは append-only ログに連番永続化し、`Last-Event-ID` からの再購読で欠落・重複が起きない。
5. **セキュリティと秘密情報の分離**: Renderer に Node 権限・API キー・OAuth トークンを露出させない。構造化ログは秘密情報を自動マスキング。OAuth リフレッシュはミューテックスで多重発火（refresh token stampede）を防ぐ。

## 3. 20+ OSS フォレンジック調査トラック（Wave 1）

コードを書く前に、**GPT-6.3 Astra (Preview)** の並列子セッションで 20+ OSS の実運用 PR・Issue・コミット・リバート履歴を調査し、`docs/research/` に「出典（PR/コミット URL）→ 発生条件 → ユーザー影響 → 設計上の不変条件 → 再現テスト仕様」をまとめる。

| トラック | 対象 OSS 例（計 20+ リポジトリ） | 抽出する知見 |
|---|---|---|
| **Track 1: Agent Harness & CLI 駆動** | `stablyai/orca`, `aivsomkar/OpenGrokBot`, `exYze/lantern`, `openai/codex`, `anomalyco/opencode`, `cline/cline`, `continuedev/continue`, `block/goose` | プロセス監督、stdout/SSE 正規化、CLI ハング・ゾンビ回収、プロバイダ切替時の文脈維持 |
| **Track 2: 永続実行・親子委任・復旧** | `temporalio/temporal`, `inngest/inngest`, `triggerdotdev/trigger.dev`, `hatchet-dev/hatchet`, `langchain-ai/langgraph`, `mastra-ai/mastra`, `taskforcesh/bullmq` | SQLite WAL + Lease/Heartbeat、SIGKILL 後の起動時リコンサイル、冪等キー、待機と失敗の状態遷移 |
| **Track 3: Brain プレーンファイル競合制御** | `stablyai/orca` (#63880 等), `letta-ai/letta`, `mem0ai/mem0`, `getzep/graphiti`, `logseq/logseq`, `silverbulletmd/silverbullet` | 3-way マージ＆Tombstone、atomic write、chokidar 自己ループ抑止、共有 Brain と個別記憶のスコープ分離 |
| **Track 4: Electron 本番基盤・認可・MCP** | `microsoft/vscode`, `electron/electron`, `CherryHQ/cherry-studio`, `lobehub/lobe-chat`, `open-webui/open-webui`, `modelcontextprotocol/servers` | `contextBridge` 最小権限 IPC、safeStorage/キーチェーン、OAuth リフレッシュ排他制御、秘密情報マスキング |

## 4. オーケストレーション体制（Devin Bot ＋ Astra 6.3 並列）

- **指揮官（親）**: 専用の **Devin Bot**。優先順位、作業分割、子セッション起動、PR レビュー・`main` へのマージ、再試験、06:40 の凍結判断を担う。
- **実行部隊（子）**: 子セッションはすべて **GPT-6.3 Astra (Preview)** で起動し、`notify_on_response: true` と `structured_output_schema` を使って完了時に親 Bot を自動起床・定型回収する。
- **コード受け渡し**: すべて GitHub (`Hiroto555/turnstone-clone`) のブランチ／PR 経由で完結させる（ローカル Mac 依存なし）。
- **並列方針**: 調査・QA・コードレビュー・セキュリティレビューは広く並列化（5〜8 並列可）。コード書き込み担当はファイル境界が重複しない 3〜4 領域に絞ってマージ競合を最小化する。

## 5. 朝 7 時までの進行（〜07:00 JST）

7 時に無理やり妥協して「完成」を装うのではなく、**7 時過ぎの Codex usage reset までに最大限に密度の高い本番設計・実装・カオス検証を積み上げ、07:00 時点で `main` が確実にビルド・テスト・起動できるクリーンなチェックポイントを残す**。

| フェーズ | 目安時間 | 並列タスク（Astra 6.3） | 完了ゲート |
|---|---|---|---|
| **Wave 1: 調査＋骨格** | 01:30〜02:20 | OSS 調査×4 トラック ＋ アーキテクチャ設計＆モノレポ初期スキャフォールド×1 | `docs/research/*.md`、`docs/ARCHITECTURE.md`、DB スキーマ・状態遷移型・API 契約・CI が `main` にマージ済み |
| **Wave 2: 非競合並列実装** | 02:20〜04:10 | ① Core Runtime（SQLite WAL・委任状態機械・Lease/復旧・SSE） ② Brain エンジン（プレーンファイル・3-way マージ・Tombstone・Watcher） ③ Providers & Routines（OpenAI API・ChatGPT OAuth/Codex・GitHub PR・定期実行） ④ Desktop App（Electron Shell + React/Vite UI） ＋ ⑤ 独立 QA（OSS 事例ベースのカオス・回帰テスト先行作成） | 各モジュールの単体・結合テスト通過、親→子委任の通し動作が動く |
| **Wave 3: 統合・壊し込み・改善ループ** | 04:10〜06:40 | 統合・修正×1〜2 ＋ カオス QA（SIGKILL 再起動・同時削除・SSE 切断・429）×1〜2 ＋ Playwright E2E×1 ＋ セキュリティ＆コードレビュー×2 | 「完成」で止めず、壊れる条件を探して再現テスト→修正→回帰確認を反復 |
| **Wave 4: 凍結＆朝の引き継ぎ** | 06:40〜07:00 | 最終検証＆ドキュメント整備×1 | 新機能凍結。`main` の全テスト緑、`docs/MORNING_HANDOFF.md` に起動手順・デモ手順・テスト結果・OAuth 確認手順・残課題を記載 |

## 6. 夜間無人の運用ルール

- **テストの削除・条件緩和は厳禁**: 失敗したら再現テストを残したまま実装を直し、独立した子セッションで再検証する。
- **20 分停滞ルール**: 子セッションが 20 分以上進展しない場合はログと差分を確認し、タスク分割・別案・交代を行う。
- **マージ基準**: CI（型チェック・lint・単体/結合テスト）が通った PR のみ `main` にマージ。競合や破損を `main` に残さない。
- **保留する操作**: 本番公開・デプロイ、追加課金、外部サービスへの破壊的書き込み（GitHub への無断コメント/PR 作成など。GitHub 連携は読み取り専用にする）。
- **朝の引き継ぎ（`docs/MORNING_HANDOFF.md`）**:
  1. 動作確認済みコミット SHA と Mac での最短起動・デモ手順
  2. 全テスト（単体・結合・カオス/SIGKILL 再起動・Playwright E2E）の実行結果と未検証項目
  3. 20+ OSS 調査から実際に設計・テストへ反映した具体的な知見一覧
  4. ChatGPT Subscription OAuth の実アカウントログイン確認手順と次の優先課題
