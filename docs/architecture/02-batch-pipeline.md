# バッチ・データパイプライン

記事が収集されてから要約・タグ付け・品質スコア・embedding・トレンドレポートになるまでの流れと、GitHub Actions の定期実行（14 本）を示す。図は主経路（02-A）と派生バッチ・オンデマンド処理（02-B）に分けている。凡例は [索引](./README.md#凡例全図共通) を参照。

## 02-A 記事収集の主経路

記事が入ってきてから要約・品質スコア・embedding が付くまで。

**要約は収集スクリプトの中で必ず走る。** `collect-feeds.ts` はソース種別で分岐せず、新規記事があれば常に `generateSummaries({ articleIds })` を呼ぶ（`collect-feeds.ts:800-818`）。scraping / qiita のワークフローは**その後さらに** `manage-summaries.ts generate` を実行し、取りこぼした記事の要約を埋める。

```mermaid
flowchart TD
    Sources["情報ソース<br/>RSS / スクレイピング / API / ニュースレター"]
    CollectFeeds["collect-feeds.ts<br/>fetchers → 保存 → enrichers<br/>→ generateSummaries（ID 指定）"]
    ManageSummaries["manage-summaries.ts generate<br/>scraping / qiita のみ追加実行"]
    ManageQuality["manage-quality-scores.ts calculate"]
    EmbeddingWorker["run-embedding-worker.ts<br/>30 分毎"]
    AssignStories["assign-stories.ts<br/>ワーカーの後"]

    ArticleDB[("Article")]
    EmbeddingJobQ[("EmbeddingJob<br/>PENDING キュー")]
    ArticleEmbeddingDB[("ArticleEmbedding")]
    RedisCache[("Redis キャッシュ")]

    Slack(("Slack Webhook"))

    Sources --> CollectFeeds
    CollectFeeds --> ArticleDB
    CollectFeeds --> EmbeddingJobQ
    CollectFeeds -->|"onBulkImport で無効化"| RedisCache
    CollectFeeds -->|"scraping / qiita のみ"| ManageSummaries
    ManageSummaries --> ArticleDB
    ManageSummaries --> EmbeddingJobQ
    ManageSummaries --> ManageQuality
    ManageQuality --> ArticleDB
    EmbeddingJobQ --> EmbeddingWorker
    EmbeddingWorker --> ArticleEmbeddingDB
    ArticleEmbeddingDB --> AssignStories
    AssignStories -->|"storyId / storySize"| ArticleDB

    CollectFeeds -.->|失敗通知| Slack
    ManageSummaries -.->|失敗通知| Slack
    ManageQuality -.->|失敗通知| Slack
    EmbeddingWorker -.->|失敗通知| Slack
```

`manage-quality-scores.ts` は `scheduler-daily-quality` からも単独で起動する（上図の経路以外にもう 1 つ入口がある）。

## 02-B 派生バッチとオンデマンド処理

主経路とは独立に走るバッチ群と、API から起動される処理（六角形）。

```mermaid
flowchart LR
    ArticleDB[("Article")]

    GenerateTags["generate-tags.ts<br/>1 日 2 回"]
    QualityCheck["quality-check.ts<br/>1 日 1 回"]
    AutoRegen["auto-regenerate-low-quality.ts"]
    FixTranslations["fix-missing-translations.ts<br/>4 時間毎"]
    RetryContent["retry-content-fetch.ts<br/>1 日 1 回"]
    TrendReport["generate-trend-report.ts<br/>1 日 1 回"]
    DiffSummary["generate-diff-summaries.ts<br/>週次"]
    Changelog["collect-changelog.ts<br/>1 日 1 回"]
    CleanTags["clean-tags.ts<br/>週次"]
    OffTopic["classify-off-topic.ts<br/>毎時"]
    RefreshPersonalization["refresh-personalization.ts<br/>週次"]

    TagDB[("Tag / _ArticleToTag")]
    TrendReportDB[("TrendReport")]
    DiffSummaryDB[("DiffSummary")]
    ChangelogDB[("ChangelogProject<br/>Version / Entry")]
    InterestScoreDB[("InterestCategory の重心<br/>ArticleInterestScore")]

    Digest{{"ダイジェスト<br/>app/api/digest"}}
    Rag{{"RAG 検索<br/>app/api/rag"}}
    SocialPost{{"SocialPost 生成<br/>app/api/admin/social-posts"}}
    Regenerate{{"要約の再生成<br/>app/api/admin/articles"}}

    GenerateTags --> TagDB
    CleanTags --> TagDB
    ArticleDB --> QualityCheck
    AutoRegen --> ArticleDB
    FixTranslations --> ArticleDB
    RetryContent -->|"本文・要約"| ArticleDB
    TrendReport --> TrendReportDB
    DiffSummary --> DiffSummaryDB
    Changelog --> ChangelogDB
    OffTopic -->|"isOffTopic"| ArticleDB
    TagDB --> RefreshPersonalization
    RefreshPersonalization --> InterestScoreDB
    InterestScoreDB --> Digest
    Regenerate --> ArticleDB

    ArticleDB --> Digest
    ArticleDB --> Rag
    ArticleDB --> SocialPost
```

ここでは省略しているが、**14 本のワークフローはすべて失敗時に Slack へ通知する**（`if: failure()` ステップ。02-A に矢印で示したのと同じ仕組み）。各スクリプトの差分判定条件・出力マーカーは下の表を参照。

---

## 読み方

| 図中ノード | 実際のスクリプトパス | 実行契機 | 差分判定・出力マーカー |
|-----------|---------------------|---------|----------------------|
| `CollectFeeds` | `scripts/scheduled/collect-feeds.ts` | GHA cron（rss-hourly / scraping / qiita、各ワークフローに渡すソース名リストが異なる） | fetchers → DB 保存（`collect-feeds.ts:446`）→ 保存後の enrichers（`:473-`）。ニュースレターは号から取り出した記事を出し手のソースへ付け替える（`lib/fetchers/source-transfer.ts`）。新規か更新があれば `cacheInvalidator.onBulkImport()` で一覧のキャッシュを消し（`:788-797`）、**ソース種別によらず**、新規記事があれば `generateSummaries({ articleIds })`（`scripts/scheduled/generate-summaries.ts`）で要約を即時生成して、もう一度キャッシュを消す（`:800-818`） |
| `ManageSummaries` | `scripts/scheduled/manage-summaries.ts generate` | scraping/qiita ワークフローのみ、`collect-feeds.ts` の**後に追加で**呼ばれ、収集時に要約が付かなかった記事を埋める | `summaryComputedAt >= 実行開始時刻` の記事を「今回処理した記事」として抽出し、Slack 通知の対象マーカーに使う（`manage-summaries.ts:161-165`） |
| `ManageQuality` | `scripts/scheduled/manage-quality-scores.ts calculate` | ①`scheduler-daily-quality`（単独、日次）②scraping/qiita ワークフロー内（`ManageSummaries` 直後） | `ProcessingLog` の前回実行時刻（`getLastProcessedTime`）をチェックポイントにし、`qualityScoreComputedAt IS NULL` または `qualityScore = 0` または `contentUpdatedAt > 前回実行時刻` の記事のみを処理対象にする（`manage-quality-scores.ts:112-125`） |
| `GenerateTags` | `scripts/scheduled/generate-tags.ts` | `scheduler-tags`（1 日 2 回） | 2 種類を取得して処理する: ①`tags: { none: {} }`（タグ未付与）最大 25 件（`generate-tags.ts:91-101`）②`article` タグのみが付いた記事 最大 25 件（`:103-127`）。1 回の実行で最大 50 件 |
| `QualityCheck`、`AutoRegen` | `scripts/scheduled/quality-check.ts --days 7`、`scripts/scheduled/auto-regenerate-low-quality.ts --threshold 70 --limit 10` | `scheduler-quality-auto`（1 日 1 回、別のステップ） | `QualityCheck` は過去 7 日分の要約を要約生成と同じ判定（`lib/ai/service/quality-checker.ts`）で採点し、分布と 70 点未満の記事をログに出すだけで、DB には書かない。`AutoRegen` は「`qualityScore < 70` かつ版が古い」記事を抽出して作り直す。2 つの間にデータの受け渡しは無い（#833） |
| `FixTranslations` | `scripts/scheduled/fix-missing-translations.ts` | `scheduler-translation-fix`（4 時間毎） | `translatedTitle IS NULL` かつ `titleTranslationSkippedAt IS NULL` の英語の記事を訳す。モデルが要約あり・なしの両方で原文のまま返したか安全性のフィルタで止めた記事（製品名と版だけのタイトルなど）は `titleTranslationSkippedAt` に印を付けて以後の対象から外す（`lib/ai/translator/backfill-title-translation.ts`）。Gemini の呼び出しが 1 件も届かなかった回は終了コード 1（`lib/ai/gemini-call-tally.ts`。タグ生成・changelog も同じ） |
| `RetryContent` | `scripts/scheduled/retry-content-fetch.ts`（`scripts/scheduled/utils/content-fetch-retry.ts`） | `scheduler-content-retry`（1 日 1 回） | 毎時の収集はフィードに載っている間しか本文を取り直さないので、フィードから外れた本文の無い記事（要約なし、`skipReason` が `CONTENT_FETCH_FAILED` か NULL）を取り直す。回数（`contentFetchRetries`）ごとに間隔を空け（取り込みから 1 日、前回から 3・7・14 日）、4 回で諦める。期限の来た 2 回目以降を先に取り直す。別のサイトの記事を 4 件まで同時に取りに行き、同じサイト（ドメインの末尾 2 つ。はてなブログは独自ドメインも 1 つにまとめる）の記事は同時に取らずに間を空ける。1 回の実行で同じホストに取りに行くのは 10 件までで、ホスト側の理由（401・403・429・5xx・ボット対策の確認ページ・時間切れ・通信の失敗）で続けて 3 回断られたら、その実行ではそのホストを見送る（見送った記事は回数を使わない）。取れた記事は要約まわりを戻して `generateSummaries({ articleIds })` で要約を作る（前回までに取れたのに要約の無い記事も一緒に作る）。1 回 300 件・40 分まで。要約は前回からの持ち越しを先に、同時に作る数ずつ作り、ワークフローの上限に収まらなくなる時刻を過ぎたら新しく始めない。1 件も作れないまま失敗が続いたら止める（残りは次の実行が拾う） |
| `EmbeddingWorker` | `scripts/scheduled/run-embedding-worker.ts`（`lib/workers/embedding-worker.ts` → `lib/workers/job-processor.ts` 経由で `lib/rag/article-embedding-pipeline.ts` を実行） | `scheduler-embedding-worker`（30 分毎） | `EmbeddingJob` の PENDING を処理し、`INSERT INTO "ArticleEmbedding"`（title/summary のみ）を実行。要約の埋め込みを書いた記事は、興味の分野の点数（`ArticleInterestScore`）も書き直し（`lib/personalization/interest-scores.ts`。書けなければジョブを失敗にして再試行する）、1 件以上書いたら一覧とダイジェストのキャッシュを捨てる。`ArticleChunk` へは書き込まない（注記参照） |
| `TrendReport` | `scripts/scheduled/generate-trend-report.ts` | `scheduler-trend-report`（1 日 1 回） | `TrendReportGenerator` サービスが `TrendReport` を生成 |
| `DiffSummary` | `scripts/scheduled/generate-diff-summaries.ts --week <ISO週> --force` | `scheduler-diff-summary`（週次、月曜 JST 06:00） | 対象週の記事から差分要約を `DiffSummary` に upsert。LLM が書くのは説明と重要度だけで、分類・件数・関連記事の ID はコードが付ける。説明が検証（禁止語・長さ）を通らないトピックはそれだけを落とし、半分を超えたら応答を作り直す。実行後 Redis の `@techtrend/cache:diff-summary*` キーを削除 |
| `Changelog` | `scripts/scheduled/collect-changelog.ts` | `scheduler-changelog`（1 日 1 回） | 取り直した全文を保存済みの内容と比べ、新しい版と内容の変わった版だけを `ChangelogVersion`・`ChangelogEntry` に書く（`scripts/scheduled/utils/changelog-store.ts`）。変更履歴から消えた版は残す |
| `CleanTags` | `scripts/scheduled/clean-tags.ts` | `scheduler-cleanup`（週次、土曜 JST 02:00） | ①**名前が空文字（`name: ''`）の Tag** を `_ArticleToTag` ごと削除（`clean-tags.ts:60-84`。「記事 0 件のタグ」ではない）②スクリプト内に定義された固定の `tagMappings`（`:88-103`）に従ってタグを統合し、統合元の `TagCategoryMapping` を統合先へ移送する（`mergeTagInto`、`:16-54`） |
| `AssignStories` | `scripts/scheduled/assign-stories.ts`（`lib/articles/story-clustering.ts`） | `scheduler-embedding-worker`（ワーカーの後。ワーカーが失敗しても走る） | 埋め込みの近い記事を同じ出来事としてまとめ、`Article.storyId`・`storySize` を書く。記事詳細の「同じ出来事の記事」（`/api/stories/[id]`）が読む |
| `OffTopic` | `scripts/scheduled/classify-off-topic.ts`（`lib/articles/off-topic-classifier.ts`） | `scheduler-off-topic`（毎時 40 分） | タイトルと一覧要約を Gemini に渡して判定し、`Article.isOffTopic`・`offTopicCheckedAt` を書く。ホームは既定で `isOffTopic` の記事を出さない |
| `RefreshPersonalization` | `scripts/scheduled/refresh-personalization.ts`（`lib/personalization/tag-category-mapping.ts`・`centroid-service.ts`） | `scheduler-personalization`（週次、月曜 JST 04:45） | ①`TagCategoryMapping` を `lib/personalization/constants.ts` のパターンに合わせる（合うのに無い組を足し、合わなくなった組を消す）②分野の重心を「分野の記事の平均 − 全記事の平均」で計算し、保存と、全記事の `ArticleInterestScore` の書き直しを同じトランザクションで行う（計算は時間がかかるので、トランザクションの前に済ませる）③`/api/articles` の一覧のキャッシュ（L1・L3）とダイジェストのキャッシュを捨てる。ホームの「興味の分野で絞り込む」とダイジェストの「あなたへのおすすめ」がこの点数を読む |

---

## 定期実行ワークフロー一覧

2026-12-13 時点、`.github/workflows/scheduler-*.yml` 全 15 本。

| workflow | cron (UTC) | JST | 実行スクリプト（YAML の実行順） | 主な書き込み先 |
|----------|-----------|-----|--------------------------------|----------------|
| `scheduler-rss-hourly` | `0 * * * *` | 毎時00分 | `collect-feeds.ts`（RSS 系ソース 69 件指定。他と同じく内部で `generateSummaries` を実行） | `Article`（新規保存 + 要約）, `EmbeddingJob`（enqueue） |
| `scheduler-scraping` | `30 15 * * *`, `30 3 * * *` | 00:30, 12:30 | `collect-feeds.ts`（スクレイピング・API 系 6 件とニュースレター 7 件）→ `manage-summaries.ts generate` → `manage-quality-scores.ts calculate`。収集が失敗しても要約と品質の計算を流してから、収集の終了コードで失敗にする | `Article`（保存・要約・品質スコア）, `EmbeddingJob` |
| `scheduler-qiita` | `5 20 * * *`, `5 8 * * *` | 05:05, 17:05 | `collect-feeds.ts`（Qiita Popular）→ 同上 2 本（同順） | `Article`, `EmbeddingJob` |
| `scheduler-tags` | `30 23 * * *`, `30 11 * * *` | 08:30, 20:30 | `generate-tags.ts` | `Tag`, `_ArticleToTag` |
| `scheduler-daily-quality` | `0 2 * * *` | 11:00 | `manage-quality-scores.ts calculate` | `Article`（qualityScore と qualityScoreComputedAt） |
| `scheduler-quality-auto` | `30 6 * * *` | 15:30 | `quality-check.ts --days 7` → `auto-regenerate-low-quality.ts --threshold 70 --limit 10` → `manage-summaries.ts missing --days 3 --batch 10` | `Article`（再生成後の要約/スコア・欠けていた要約） |
| `scheduler-translation-fix` | `30 */4 * * *` | 4時間毎（01:30, 05:30, 09:30, 13:30, 17:30, 21:30） | `fix-missing-translations.ts` | `Article`（translatedTitle・titleTranslationSkippedAt） |
| `scheduler-content-retry` | `20 18 * * *` | 03:20 | `retry-content-fetch.ts` | `Article`（content・要約・contentFetchRetries・contentFetchRetriedAt） |
| `scheduler-embedding-worker` | `*/30 * * * *` | 30分毎（UTC と同一パターン） | `recover-stuck-embeddings.ts --age=30 --limit=100` → `run-embedding-worker.ts` → `assign-stories.ts` | `EmbeddingJob`（止まったジョブを PENDING に戻す）, `ArticleEmbedding`, `Article`（storyId・storySize） |
| `scheduler-off-topic` | `40 * * * *` | 毎時40分 | `classify-off-topic.ts` | `Article`（isOffTopic・offTopicCheckedAt） |
| `scheduler-trend-report` | `30 5 * * *` | 14:30 | `generate-trend-report.ts --type daily`（入力省略時） | `TrendReport` |
| `scheduler-changelog` | `15 3 * * *` | 12:15 | `collect-changelog.ts` | `ChangelogProject`, `ChangelogVersion`, `ChangelogEntry` |
| `scheduler-diff-summary` | `0 21 * * 0`（日曜） | 月曜06:00 | `generate-diff-summaries.ts --week <ISO週> --force` | `DiffSummary`（+ Redis `diff-summary*` キー削除） |
| `scheduler-cleanup` | `0 17 * * 5`（金曜） | 土曜02:00 | `clean-tags.ts` | `Tag`, `_ArticleToTag`（空文字名タグの削除・タグ統合）, `TagCategoryMapping`（統合先へ移送） |
| `scheduler-personalization` | `45 19 * * 0`（日曜） | 月曜04:45 | `refresh-personalization.ts` | `TagCategoryMapping`（パターンに合わせる）, `InterestCategory`（重心）, `ArticleInterestScore`（全件の書き直し） |

全 15 本とも `workflow_dispatch`（`confirm: YES` 入力必須）で手動起動も可能。全ワークフローに `if: failure()` の Slack 通知ステップがある。

---

## 注記

- **`ArticleChunk` はスキーマ上存在するが、現行パイプラインの書き込み対象外。** `prisma/schema.prisma` にモデル定義はあるが、`lib/rag/article-embedding-pipeline.ts` が生成するのは title/summary の `ArticleEmbedding` のみで、リポジトリ全体を検索しても `ArticleChunk` への `create`/`upsert`/`INSERT` は存在しない（確認: `grep -rn "articleChunk\.\(create\|upsert\)\|INSERT INTO \"ArticleChunk\"" lib app scripts` → 0 件）。
- **定期実行の定義は GitHub Actions だけ。** PM2 の定義（`ecosystem.config.js`・`scripts/scheduled/scheduler.ts`）は issue #710 で削除した。PM2 は開発 DB だけを見ていたので、PM2 にしか無かった処理は本番では動いていなかった。そのうち止まった embedding ジョブの復旧と要約の欠けた記事の補完は、`scheduler-embedding-worker`・`scheduler-quality-auto` に足して本番でも動かすようにした。閲覧履歴の掃除（`ArticleView` は既読フラグを兼ねるので、行を消すと既読も消える）と Google Developers Blog・AWS の本文の後追い補完は、定期実行しない
- `vercel.json` に Vercel Cron の定義はない（中身は `$schema` と `skipMiddlewareRequestBody` だけ）。Cron から起動する API（`/api/workers/embedding` など）は、リポジトリ内（コード・workflow・`package.json`）に呼び出し元が無かったので削除した。定期実行はすべて GitHub Actions から `scripts/` を直接動かす。
- 数値・cron 値は 2026-10-25 時点のコードから取得。再取得コマンド:
  ```bash
  for f in .github/workflows/scheduler-*.yml; do echo "=== $f ==="; grep -n "cron:" "$f"; done
  ```

---

2026-08-15 時点のコードをもとに作成し、2026-10-25 時点のコードに合わせて更新。更新ルールは [索引](./README.md) を参照。
