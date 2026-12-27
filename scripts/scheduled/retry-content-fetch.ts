/**
 * 本文の無い記事を、フィードから外れた後に間隔を空けて取り直し、取れた記事の要約を作る（1 日 1 回）。
 * 対象の選び方と 1 件の処理は utils/content-fetch-retry.ts。
 *
 * 使い方:
 *   npx tsx scripts/scheduled/retry-content-fetch.ts [--dry-run] [--limit=n] [--max-minutes=n]
 *
 * --dry-run      取りに行かず、対象の件数だけを出す
 * --limit        1 回に取り直す記事の数（既定 300。残りは次の実行に回る）
 * --max-minutes  取り直しに使う時間の上限（既定 40 分）。過ぎたら残りは次の実行に回し、要約の生成に移る。
 *                1 件の取得は 20 秒で打ち切るので、上限を超えるのはその分まで
 *
 * 結果は最後に `名前=数値` の行で標準出力に出す（保守ジョブ Maintenance - Run Script で流しても読める形）
 */
import { prisma } from '@/lib/prisma';
import { env } from '@/lib/config/env';
import { ContentEnricherFactory } from '@/lib/enrichers';
import { createLogger } from '@/lib/logger';
import { summarizeError } from '@/lib/utils/sanitize-error';
import {
  CONTENT_FETCH_RETRY_ORDER_BY,
  HostThrottle,
  RETRY_MIN_SLEEP_MS,
  contentFetchRetrySelect,
  contentFetchRetryWhere,
  recoveredWithoutSummaryWhere,
  retryContentFetch,
  siteResolver,
  type ContentFetchRetryOutcome,
} from './utils/content-fetch-retry';
import { resolveEnrichSleepMs } from './utils/enrich-sleep';
import { runKeyedPool } from './utils/keyed-pool';

const logger = createLogger('retry-content-fetch');

const DEFAULT_LIMIT = 300;
const DEFAULT_MAX_MINUTES = 40;
/**
 * 対象を何倍まで読むか。同じホストの記事を 1 回の上限で見送ると、その分をほかのホストの記事で埋めるため、
 * limit より多めに読む
 */
const CANDIDATE_POOL_FACTOR = 5;
/**
 * 同時に取り直す記事の数。時間のほとんどは相手の応答と、取り直しの後の待ちなので、別のサイトの記事を並べて進める。
 * 同じサイトの記事は同時に取りに行かず、これまでどおり間を空ける
 */
const FETCH_CONCURRENCY = 4;
/** 前回までに取り直せたのに要約の無い記事を、1 回に作り直す数の上限 */
const MAX_PENDING_SUMMARIES = 100;
/**
 * スクリプトに使える時間（分）。ワークフローの上限（90 分）から、準備（npm ci など）の時間を引いた値。
 * 要約は、同時に作る数（SUMMARY_CONCURRENCY）ずつ generateSummaries に渡し、各回の前に時間を確かめる。
 * generateSummaries は途中で止められないので、この時間から 1 件の上限（SUMMARY_TIMEOUT）を引いた時刻を
 * 過ぎたら、新しく始めない。強制終了されると、集計とキャッシュの無効化が出ないため。
 * 残りの記事は、次の実行が「取れたのに要約の無い記事」として拾う
 */
const RUN_BUDGET_MINUTES = 82;
const CACHE_INVALIDATION_TIMEOUT_MS = 30_000;

const KNOWN_ARGS = ['--dry-run', '--limit=', '--max-minutes='];

function readArg(name: string): string | undefined {
  const arg = process.argv.find((a) => a.startsWith(`--${name}=`));
  return arg?.slice(`--${name}=`.length);
}

function readPositiveInt(name: string, fallback: number): number {
  const value = readArg(name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid --${name}: ${value}`);
  }
  return parsed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 一覧のキャッシュと、articleIds の記事の詳細のキャッシュを捨てる。捨てられなくても書き込みは済んでいるので
 * 失敗にはしない（TTL で切れる）。詳細は、要約を保存すれば要約の処理が捨てるが、本文だけ入って要約が
 * 失敗した記事は、詳細ページに本文の無い古い内容が残る
 */
async function invalidateCaches(articleIds: string[] = []): Promise<void> {
  try {
    // 読み込んだだけで Redis につなぐので、要るときだけ読み込む
    const [{ cacheInvalidator }, { articleDetailCache }] = await Promise.all([
      import('@/lib/cache/cache-invalidator'),
      import('@/lib/cache/article-detail-cache'),
    ]);
    await Promise.race([
      (async () => {
        await cacheInvalidator.onBulkImport();
        await articleDetailCache.invalidateArticleDetails(articleIds);
      })(),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('Cache invalidation timed out')),
          CACHE_INVALIDATION_TIMEOUT_MS
        ).unref()
      ),
    ]);
  } catch (error) {
    logger.warn({ errorSummary: summarizeError(error) }, 'Failed to invalidate list caches');
  }
}

async function main(): Promise<number> {
  const unknown = process.argv
    .slice(2)
    .filter((arg) => !KNOWN_ARGS.some((known) => (known.endsWith('=') ? arg.startsWith(known) : arg === known)));
  if (unknown.length > 0) {
    // summarizeError は例外の文を出さないので、打ち間違いが分かるようにここで出す
    logger.error({ unknownArgs: unknown }, 'Unknown arguments');
    return 1;
  }
  const startedAt = Date.now();
  const dryRun = process.argv.includes('--dry-run');
  const limit = readPositiveInt('limit', DEFAULT_LIMIT);
  const deadline = startedAt + readPositiveInt('max-minutes', DEFAULT_MAX_MINUTES) * 60_000;
  // 1 件の上限（SUMMARY_TIMEOUT）は、要求の前の待ち（最大 SUMMARY_REQUEST_DELAY）の後から測るので、その分と、
  // 要約の後のキャッシュの破棄の時間も引く
  const summaryDeadline =
    startedAt +
    RUN_BUDGET_MINUTES * 60_000 -
    env.SUMMARY_TIMEOUT -
    env.SUMMARY_REQUEST_DELAY -
    CACHE_INVALIDATION_TIMEOUT_MS;
  if (deadline >= summaryDeadline) {
    logger.warn({ summaryDeadline: new Date(summaryDeadline) }, '--max-minutes leaves no time for summaries');
  }
  const where = contentFetchRetryWhere(new Date());

  if (dryRun) {
    const [candidates, pendingSummaries] = await Promise.all([
      prisma.article.count({ where }),
      prisma.article.count({ where: recoveredWithoutSummaryWhere() }),
    ]);
    console.log('dry_run=true');
    console.log(`candidates=${candidates}`);
    console.log(`pending_summaries=${pendingSummaries}`);
    return 0;
  }

  // 前回までに取り直せたのに、要約の生成が失敗した・打ち切られた記事。今回の分と一緒に要約を作る
  const pendingSummaryIds = (
    await prisma.article.findMany({
      where: recoveredWithoutSummaryWhere(),
      select: { id: true },
      // 古い順。今回取れた記事より先に作るので、時間切れで後回しにされ続けない
      orderBy: { contentFetchRetriedAt: 'asc' },
      take: MAX_PENDING_SUMMARIES,
    })
  ).map((a) => a.id);

  const articles = await prisma.article.findMany({
    where,
    select: contentFetchRetrySelect,
    orderBy: CONTENT_FETCH_RETRY_ORDER_BY,
    take: limit * CANDIDATE_POOL_FACTOR,
  });
  logger.info({ candidates: articles.length, limit, pendingSummaries: pendingSummaryIds.length }, 'Retrying content fetch');

  const enricherFactory = new ContentEnricherFactory();
  const deps = {
    getEnricher: (url: string, sourceId: string) => enricherFactory.getEnricher(url, sourceId),
    now: () => new Date(),
  };
  const counts: Record<ContentFetchRetryOutcome | 'errors', number> = {
    recovered: 0,
    failed: 0,
    host_deferred: 0,
    unsupported: 0,
    conflict: 0,
    errors: 0,
  };
  const throttle = new HostThrottle();
  const recoveredIds: string[] = [];
  // 記事に何かを試した数（ホストの都合で見送った記事は数えない）。limit に届いたら終える
  let processed = 0;
  let inFlight = 0;
  let reachedDeadline = false;

  const retryOne = async (article: (typeof articles)[number]): Promise<void> => {
    // 最初の await より前に数える（後にすると、別の枠の canStart が古い数を見て limit を超える）
    inFlight++;
    let fetchStarted = false;
    try {
      const outcome = await retryContentFetch(article, throttle, {
        ...deps,
        onFetchStart: () => {
          fetchStarted = true;
        },
      });
      counts[outcome]++;
      if (outcome !== 'host_deferred') processed++;
      if (outcome === 'recovered') recoveredIds.push(article.id);
    } catch (error) {
      // 1 件の DB の失敗で残りを止めない（書けなかった記事は次の実行でまた対象になる）
      counts.errors++;
      processed++;
      logger.warn({ articleId: article.id, errorSummary: summarizeError(error) }, 'Content fetch retry failed');
    } finally {
      inFlight--;
    }
    // 要求を送ったら、書き込みが競合で空振りしても、例外で失敗しても待つ（待つ間、同じサイトの次の記事は始まらない）
    if (fetchStarted) {
      await sleep(Math.max(resolveEnrichSleepMs(article.sourceId), RETRY_MIN_SLEEP_MS));
    }
  };

  await runKeyedPool(
    articles,
    {
      concurrency: FETCH_CONCURRENCY,
      keyOf: siteResolver(articles),
      canStart: () => {
        reachedDeadline ||= Date.now() >= deadline;
        // 処理中の分も数えて、limit を超えて始めない
        return !reachedDeadline && processed + inFlight < limit;
      },
    },
    retryOne
  );
  if (reachedDeadline) {
    logger.info({ processed }, 'Reached the time limit; the rest is left for the next run');
  }

  const summaryIds = [...new Set([...pendingSummaryIds, ...recoveredIds])];
  let generated = 0;
  let summaryErrors = 0;
  let summaryFailed = false;
  let summaryDeferred = 0;
  if (summaryIds.length > 0) {
    // 本文が入った記事を一覧と詳細に反映するため、要約の前後でキャッシュを捨てる（collect-feeds.ts と同じ）
    if (recoveredIds.length > 0) await invalidateCaches(recoveredIds);
    const chunkSize = env.SUMMARY_CONCURRENCY;
    // 試し終えた数（残りを summary_deferred に出す）
    let summaryDone = 0;
    try {
      // 要約が要るときだけ読み込む（型の付く動的 import）
      const { generateSummaries } = await import('./generate-summaries');
      for (let i = 0; i < summaryIds.length; i += chunkSize) {
        if (Date.now() >= summaryDeadline) {
          summaryDeferred = summaryIds.length - i;
          logger.info({ summaryDeferred }, 'Reached the summary time limit; the rest is left for the next run');
          break;
        }
        // 要約の失敗（モデルの提供終了・API キーの不備など）は、例外ではなく記事ごとの失敗として返り、
        // 記事に品質の失敗の印が付く。1 件も作れないまま失敗が続いたら、残りに印を付けないよう止める
        if (generated === 0 && summaryErrors >= env.MIN_PROCESSED_FOR_FAILURE) {
          summaryDeferred = summaryIds.length - i;
          logger.error({ summaryErrors, summaryDeferred }, 'Summaries keep failing; the rest is left for the next run');
          break;
        }
        // 選んだ後に別の処理が要約を作った・印を付けた記事は作らない（generateSummaries は ID と要約の有無しか見ない）
        const chunk = (
          await prisma.article.findMany({
            where: {
              AND: [{ id: { in: summaryIds.slice(i, i + chunkSize) } }, recoveredWithoutSummaryWhere()],
            },
            select: { id: true },
          })
        ).map((a) => a.id);
        if (chunk.length > 0) {
          const result = await generateSummaries({ articleIds: chunk });
          generated += result.generated;
          summaryErrors += result.errors;
        }
        summaryDone = Math.min(i + chunkSize, summaryIds.length);
      }
    } catch (error) {
      summaryDeferred = summaryIds.length - summaryDone;
      summaryFailed = true;
      logger.error({ errorSummary: summarizeError(error) }, 'Summary generation failed');
    }
    if (generated > 0) await invalidateCaches();
  }

  console.log(`candidates=${articles.length}`);
  console.log(`processed=${processed}`);
  for (const [name, count] of Object.entries(counts)) {
    console.log(`${name}=${count}`);
  }
  console.log(`summary_targets=${summaryIds.length}`);
  console.log(`summaries_generated=${generated}`);
  console.log(`summary_errors=${summaryErrors}`);
  console.log(`summary_deferred=${summaryDeferred}`);

  // 要約の生成が例外で止まった回と、1 件も作れずに失敗だけが出た回は、モデルの提供終了・API キーの不備などを
  // 知らせる（collect-feeds.ts と同じしきい値。少ない回は一時的な失敗のこともある）
  if (summaryFailed || (generated === 0 && summaryErrors >= env.MIN_PROCESSED_FOR_FAILURE)) {
    logger.error({ summaryErrors }, 'Summary generation produced no summaries');
    return 1;
  }
  // 試した記事がすべて DB の失敗で終わった回も知らせる（要約を 1 件でも作れた回は除く）
  if (generated === 0 && processed > 0 && counts.errors === processed) {
    logger.error({ errors: counts.errors }, 'Every content fetch retry failed');
    return 1;
  }
  return 0;
}

// Redis の接続が残るとプロセスが終わらないので、終わったら明示的に抜ける
main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    logger.error({ errorSummary: summarizeError(error, { stack: true }) }, 'Content fetch retry failed');
    await prisma.$disconnect();
    process.exit(1);
  });
