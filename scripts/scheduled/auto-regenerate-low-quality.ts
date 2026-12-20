/**
 * 低品質記事の自動再生成スクリプト
 * 品質スコア70点未満の記事を自動的に再生成
 */

import { prisma } from '@/lib/prisma';
import { SUMMARY_VERSION } from '@/types/article';
import { env } from '@/lib/config/env';
import { getAppDependencies } from '@/lib/di/bootstrap';
import { validateArticleContent } from '@/lib/summary/summary-orchestrator';
import {
  recordContentSkipReasons,
  recordNoContentSkipReasons,
  recordSummaryFailure,
} from '@/lib/summary/pending-articles';
import { SkipReason } from '@/lib/prisma-exports';
import { createLogger } from '@/lib/logger';
import { cacheInvalidator } from '@/lib/cache/cache-invalidator';
import { calculateArticleQualityScore } from '../../lib/articles/quality-score';
import { reportResults, rateLimitDelay } from './utils/regeneration-helpers';
import { summarizeError } from '@/lib/utils/sanitize-error';

const logger = createLogger('auto-regenerate-low-quality');

interface AutoRegenerateOptions {
  threshold?: number;           // 品質スコア閾値（デフォルト: 70）
  limit?: number;               // バッチサイズ制限（デフォルト: 10）
  priorityEnriched?: boolean;   // エンリッチメント済み優先（デフォルト: true）
  dryRun?: boolean;             // 実行せずに対象確認（デフォルト: false）
  verbose?: boolean;            // 詳細出力（デフォルト: false）
}

interface RegenerationResult {
  articleId: string;
  title: string;
  oldScore: number;
  newScore: number | null;
  success: boolean;
  error?: string;
}

/**
 * レート制限で失敗したかどうか。サービスは最後の試行の例外を
 * 「Failed to generate quality summary after N attempts: Retryable error during
 * summarization: HTTP 429 RESOURCE_EXHAUSTED」の形で包む。429 が続くとトランスポートの
 * サーキットブレーカーが開き、以降は 429 を含まない
 * 「Circuit breaker is open」で即座に失敗するので、これも待機の対象にする。
 * 429 以外のステータス（503 など）でも、状態名が割り当ての枯渇（RESOURCE_EXHAUSTED）なら待つ
 */
function isRateLimitedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /HTTP 429|RESOURCE_EXHAUSTED|Circuit breaker is open/.test(error.message);
}

/**
 * 記事のせいではない失敗か。割り当ての枯渇・遮断（isRateLimitedError）と、AI の呼び出しの設定の不備
 * （キー・権限・モデル。アダプタが「Fatal error during summarization: HTTP 401」の形で包む）。
 * 記事に記録すると、障害が直った後も、本文に問題の無い記事が作り直しの対象から外れたままになる
 */
function isServiceSideFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    isRateLimitedError(error) ||
    /Fatal error during summarization: HTTP (401|403|404)\b/.test(error.message)
  );
}

function hasSummary(article: { summary: string | null }): boolean {
  return Boolean(article.summary);
}

/**
 * 要約のある記事の作り直しの失敗を summaryError に記録する（管理画面の作り直しの API と同じ扱い）。
 * 古い要約は残すので諦めの印（skipReason）は付けず、取得の条件（要約あり かつ summaryError あり）で
 * 次の回から外す。作り直しに成功すると summaryError は消える。
 * 生成の間に本文が書き換わっていたら書かない（recordSummaryFailure と同じ守り）
 */
async function recordRegenerationFailure(
  article: { id: string; contentLength: number | null },
  error: unknown
): Promise<void> {
  await prisma.article.updateMany({
    where: {
      id: article.id,
      contentLength: article.contentLength,
      NOT: [{ summary: null }, { summary: '' }],
    },
    data: {
      summaryError: error instanceof Error ? error.message : String(error),
    },
  });
}

async function autoRegenerateLowQuality(options: AutoRegenerateOptions = {}) {
  const {
    threshold = 70,
    limit = 10,
    priorityEnriched = true,
    dryRun = false,
    verbose = false,
  } = options;

  console.log('=== 低品質記事の自動再生成 ===');
  console.log(`開始時刻: ${new Date().toLocaleString('ja-JP')}`);
  console.log(`品質スコア閾値: ${threshold}点`);
  console.log(`バッチサイズ: ${limit}件`);
  console.log(`エンリッチメント済み優先: ${priorityEnriched}`);
  console.log(`ドライラン: ${dryRun}`);
  console.log('');

  // DI の要約サービスはキーが無くても組み立てられ、記事ごとに失敗するだけになる。
  // 設定不備を記事単位の失敗に紛れさせないよう、先に止める
  if (!env.GEMINI_API_KEY) {
    const error = 'GEMINI_API_KEY is not set';
    console.error(error);
    return {
      success: false,
      totalProcessed: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      error,
    };
  }

  try {
    // 低品質記事を取得
    const articles = await getLowQualityArticles(threshold, limit, priorityEnriched);
    
    if (articles.length === 0) {
      console.log('再生成対象の低品質記事はありません。');
      return {
        success: true,
        totalProcessed: 0,
        succeeded: 0,
        failed: 0,
        results: [],
      };
    }

    console.log(`対象記事: ${articles.length}件`);
    
    if (dryRun) {
      console.log('\n=== ドライラン: 対象記事一覧 ===');
      articles.forEach((article, index) => {
        console.log(`${index + 1}. ${article.title}`);
        console.log(`   スコア: ${article.qualityScore || 0}点`);
        console.log(`   エンリッチメント: ${article.content && article.content.length >= 2000 ? 'あり' : 'なし'}`);
      });
      return {
        success: true,
        totalProcessed: 0,
        succeeded: 0,
        failed: 0,
        results: [],
      };
    }

    // 再生成実行
    const results: RegenerationResult[] = [];
    let succeeded = 0;
    let failed = 0;
    // 本文の判定で生成しなかった記事。最後に skipReason を付け、次の回の取得から外す
    const noContentArticles: typeof articles = [];
    const thinContentArticles: typeof articles = [];

    for (let i = 0; i < articles.length; i++) {
      const article = articles[i];
      
      if (verbose) {
        console.log(`\n[${i + 1}/${articles.length}] ${article.title}`);
        console.log(`  現在のスコア: ${article.qualityScore || 0}点`);
        console.log(`  コンテンツ長: ${article.content?.length || 0}文字`);
      } else {
        process.stdout.write(`処理中: ${i + 1}/${articles.length}\r`);
      }

      // 本文が無い・短すぎる記事は生成しない（定期実行の要約生成と同じ基準）。
      // 以前は本文が無いと URL を本文として渡していた。
      // 取得時に contentLength で除外しているので、ここに来るのは空白だけの本文など
      const validation = validateArticleContent(article);
      if (!validation.valid) {
        if (validation.reasonCode === 'NO_CONTENT') {
          noContentArticles.push(article);
        } else {
          thinContentArticles.push(article);
        }
        failed++;
        results.push({
          articleId: article.id,
          title: article.title,
          oldScore: article.qualityScore || 0,
          newScore: null,
          success: false,
          error: `要約生成をスキップ: ${validation.reason}`,
        });

        if (verbose) {
          console.log(`  ⏭️ スキップ: ${validation.reason}`);
        }
        continue;
      }

      try {
        // 要約再生成（失敗時は例外になり、下の catch で失敗として数える）
        const { service } = getAppDependencies();
        const result = await service.generateSummary({
          title: article.title,
          content: validation.content,
          qualityThreshold: 40,
        });

        // 新しい記事スコアを計算（sourceを含む完全なarticleオブジェクトを渡す）。
        // 保存するのは定期採点（manage-quality-scores.ts）と同じ記事スコアで、
        // result.qualityScore（要約の品質スコア）ではない。この経路は記事スコア
        // < threshold で対象を選ぶため。qualityScoreComputedAt も付けるので、
        // 定期採点と違う式で保存すると後から補正されない
        const updatedArticle = {
          ...article,
          summary: result.summary,
          detailedSummary: result.detailedSummary || '',
        };
        const newScoreValue = calculateArticleQualityScore(updatedArticle);

        // 定期実行（summary-orchestrator）の再生成と同じ状態フィールドを更新する
        const now = new Date();
        await prisma.article.update({
          where: { id: article.id },
          data: {
            summary: result.summary,
            detailedSummary: result.detailedSummary,
            translatedTitle: result.translatedTitle,
            summaryVersion: result.summaryVersion,
            articleType: 'unified',
            summaryComputedAt: now,
            summaryError: null,
            skipReason: null,
            qualityScore: newScoreValue,
            qualityScoreComputedAt: now,
          },
        });
        // 埋め込みのジョブは、要約を保存した後に積む（ワーカーは保存済みの要約を埋め込む）
        await service.scheduleEmbedding(article.id);

        try {
          await cacheInvalidator.onArticleUpdated(article.id, {
            summary: result.summary,
            detailedSummary: result.detailedSummary,
          });
        } catch (cacheError) {
          console.error(
            `  ⚠️ キャッシュ無効化に失敗（続行）: ${summarizeError(cacheError)}`
          );
        }

        results.push({
          articleId: article.id,
          title: article.title,
          oldScore: article.qualityScore || 0,
          newScore: newScoreValue,
          success: true,
        });

        succeeded++;

        if (verbose) {
          console.log(`  ✅ 成功: 新スコア ${newScoreValue}点 (${newScoreValue - (article.qualityScore || 0) > 0 ? '+' : ''}${newScoreValue - (article.qualityScore || 0)}点)`);
        }

        // Rate limit対策
        await rateLimitDelay(5000);
        
      } catch (error) {
        failed++;
        results.push({
          articleId: article.id,
          title: article.title,
          oldScore: article.qualityScore || 0,
          newScore: null,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });

        if (verbose) {
          console.error(`  ❌ エラー: ${summarizeError(error)}`);
        }

        // 失敗を記録し、作れない記事が次の回も同じ枠を占めないようにする（取得の条件で除く）。
        // 要約の無い記事は定期実行の要約と同じ数え方（2 回目で諦める）、要約のある記事は summaryError だけ。
        // 記事のせいではない失敗は記録しない
        if (!isServiceSideFailure(error)) {
          try {
            if (hasSummary(article)) {
              await recordRegenerationFailure(article, error);
            } else {
              await recordSummaryFailure(prisma, article, error);
            }
          } catch (recordError) {
            logger.warn(
              { articleId: article.id, err: recordError },
              'Failed to record summary failure; continuing'
            );
          }
        }

        // Rate limitエラーの場合は長めに待機
        if (isRateLimitedError(error)) {
          console.log('\nRate limit検出。60秒待機...');
          await rateLimitDelay(60000);
        }
      }
    }

    if (!verbose) {
      console.log(); // 改行
    }

    // 要約の無い記事に、定期実行の要約と同じ skipReason を付ける（要約のある記事は書き換えない）。
    // 2 つは独立しているので、片方が失敗してももう片方は書く
    const skipReasonWrites = await Promise.allSettled([
      recordNoContentSkipReasons(prisma, noContentArticles),
      recordContentSkipReasons(prisma, thinContentArticles, SkipReason.THIN_CONTENT),
    ]);
    for (const write of skipReasonWrites) {
      if (write.status === 'rejected') {
        logger.warn({ err: write.reason }, 'Failed to record skip reasons; continuing');
      }
    }

    if (succeeded > 0) {
      // onArticleUpdated は記事ごとのキャッシュを消すが一覧のキャッシュは消さないので、要約を書いた
      // 記事が一覧にすぐ出るよう最後にまとめて消す（collect-feeds の要約生成の後と同じ）。
      // 失敗を投げるが、要約は保存済みなので警告に留める（キャッシュは TTL で切れる）
      try {
        await cacheInvalidator.onBulkImport();
      } catch (cacheError) {
        console.error(`⚠️ 一覧のキャッシュの無効化に失敗（続行）: ${summarizeError(cacheError)}`);
      }
    }

    // 結果サマリー
    reportResults('再生成結果', { total: articles.length, success: succeeded, failed }, console.log);

    if (results.length > 0) {
      const successfulResults = results.filter(r => r.success && r.newScore !== null);
      if (successfulResults.length > 0) {
        const avgOldScore = successfulResults.reduce((sum, r) => sum + r.oldScore, 0) / successfulResults.length;
        const avgNewScore = successfulResults.reduce((sum, r) => sum + (r.newScore || 0), 0) / successfulResults.length;
        console.log(`平均スコア改善: ${avgOldScore.toFixed(1)}点 → ${avgNewScore.toFixed(1)}点 (+${(avgNewScore - avgOldScore).toFixed(1)}点)`);
      }
    }

    console.log(`\n完了時刻: ${new Date().toLocaleString('ja-JP')}`);

    // 1 件も再生成できずに失敗だけがあった回は失敗として返す
    // （レート制限やサーキットブレーカーで全件が落ちたことを終了コードで知らせるため）
    return {
      success: !(succeeded === 0 && failed > 0),
      totalProcessed: articles.length,
      succeeded,
      failed,
      results,
    };

  } catch (error) {
    console.error('エラーが発生しました:', summarizeError(error, { stack: true }));
    return {
      success: false,
      totalProcessed: 0,
      succeeded: 0,
      failed: 0,
      results: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function getLowQualityArticles(
  threshold: number,
  limit: number,
  priorityEnriched: boolean
) {
  let articles = await prisma.article.findMany({
    where: {
      // 本文が短すぎる記事は要約を生成しないので、取得時に除外する。
      // 除外しないと記事スコアの低い順で毎回同じ記事が枠を占め、何も再生成されない
      // （開発 DB では下位 20 件がすべて 100 字未満だった）。
      // contentLength は CHAR_LENGTH(content) を保つ DB トリガーの列
      contentLength: { gte: Math.max(env.MIN_CONTENT_LENGTH, 1) },
      // 要約の処理が諦めた記事（skipReason あり）は作り直さない。要約が無いので記事スコアが最も低く、
      // 除かないと毎回の枠を占める。本文が Gemini に拒否される記事（PROHIBITED_CONTENT）は
      // 何度やっても失敗するので、枠がすべて失敗で埋まり、1 件も再生成できない回が続いた
      skipReason: null,
      AND: [
        // 作り直しに失敗した、要約のある記事は外す（recordRegenerationFailure が summaryError を書く）。
        // 要約の無い記事は summaryError があっても残す（2 回目の失敗で skipReason が付き、上の条件で外れる）
        {
          OR: [{ summary: null }, { summary: '' }, { summaryError: null }],
        },
        // 品質スコアが閾値未満（デフォルト0も含む）
        {
          qualityScore: {
            lt: threshold,
          },
        },
        // summaryVersionが最新でない
        {
          summaryVersion: {
            lt: SUMMARY_VERSION.CURRENT,
          },
        },
      ],
    },
    include: {
      tags: true,
      source: true,  // calculateQualityScoreで必要
    },
    orderBy: {
      qualityScore: 'asc',
    },
    take: limit * 2, // エンリッチメント優先のために多めに取得
  });

  // エンリッチメント済みを優先する場合はソート
  if (priorityEnriched) {
    articles.sort((a, b) => {
      const aEnriched = a.content && a.content.length >= 2000;
      const bEnriched = b.content && b.content.length >= 2000;
      
      if (aEnriched && !bEnriched) return -1;
      if (!aEnriched && bEnriched) return 1;
      
      // 両方同じエンリッチメント状態なら品質スコア順
      return (a.qualityScore || 0) - (b.qualityScore || 0);
    });
  }

  // limit件に制限（エンリッチメント優先を無効にしたときも limit を超えないように）
  articles = articles.slice(0, limit);

  return articles;
}

// CLIとして実行された場合
if (require.main === module) {
  const args = process.argv.slice(2);
  const options: AutoRegenerateOptions = {};

  // コマンドライン引数の解析
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--threshold':
        options.threshold = parseInt(args[++i], 10);
        break;
      case '--limit':
        options.limit = parseInt(args[++i], 10);
        break;
      case '--no-priority':
        options.priorityEnriched = false;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--verbose':
        options.verbose = true;
        break;
      case '--help':
        console.log(`
使用方法:
  npx tsx scripts/scheduled/auto-regenerate-low-quality.ts [オプション]

オプション:
  --threshold <number>   品質スコア閾値（デフォルト: 70）
  --limit <number>       バッチサイズ（デフォルト: 10）
  --no-priority          エンリッチメント済み優先を無効化
  --dry-run              実行せずに対象確認
  --verbose              詳細出力
  --help                 このヘルプを表示

例:
  # デフォルト設定で実行
  npx tsx scripts/scheduled/auto-regenerate-low-quality.ts
  
  # スコア60点未満、20件まで
  npx tsx scripts/scheduled/auto-regenerate-low-quality.ts --threshold 60 --limit 20
  
  # ドライラン
  npx tsx scripts/scheduled/auto-regenerate-low-quality.ts --dry-run --verbose
        `);
        process.exit(0);
    }
  }

  autoRegenerateLowQuality(options)
    .then(async (result) => {
      await prisma.$disconnect();
      process.exit(result.success ? 0 : 1);
    })
    .catch(async (error) => {
      console.error(summarizeError(error, { stack: true }));
      await prisma.$disconnect();
      process.exit(1);
    });
}

export { autoRegenerateLowQuality };
export type { AutoRegenerateOptions, RegenerationResult };