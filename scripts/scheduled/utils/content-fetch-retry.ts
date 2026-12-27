/**
 * 本文の無い記事を、フィードから外れた後に間隔を空けて取り直す（retry-content-fetch.ts の本体）。
 *
 * 毎時の収集（collect-feeds.ts）が本文を取り直すのは、記事がフィードに載っている間だけなので、
 * 一時的な失敗（429・ボット対策の確認ページ・時間切れ）の記事も、フィードから外れると本文の無いまま
 * 残る。ここでは取り直した回数（contentFetchRetries）と時刻（contentFetchRetriedAt）から次の間隔を
 * 決め、上限の回数で諦める。取れたら要約まわりを戻して、要約の対象に入れる。
 */
import { prisma } from '@/lib/prisma';
import { Prisma, SkipReason } from '@/lib/prisma-exports';
import type { IContentEnricher } from '@/lib/enrichers';
import { HatenaContentEnricher } from '@/lib/enrichers/hatena';
import { isEnrichmentSkipped } from '@/lib/fetchers/config/foreign-rss-sources';
import { noContentSkipReason } from '@/lib/summary/pending-articles';
import { isYouTubeVideoUrl } from '@/lib/utils/url/youtube';
import { isValidThumbnailUrl } from './content-recovery';
import {
  describeEnrichmentFailure,
  enrichWithTrace,
  formatEnrichmentFailure,
  logEnrichmentFailure,
  type EnrichmentFailure,
} from './enrichment-failure';
import {
  contentStateWhere,
  isAcceptableEnrichedContent,
  summaryResetOnContentRecovery,
} from './summary-reset';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 取り直すまでの間隔（日）。添字はそれまでに取り直した回数。
 * 0 回目は取り込みから測る（最初の 1 日は、毎時の収集がフィードに載っている記事を取り直す）。
 * 回数がこの長さに届いたら諦める
 */
export const RETRY_INTERVAL_DAYS = [1, 3, 7, 14] as const;

/** 取り直す回数の上限。これに届いた記事は対象から外れる */
export const MAX_CONTENT_FETCH_RETRIES = RETRY_INTERVAL_DAYS.length;

/**
 * 1 回の実行で同じホストに取りに行く記事の数の上限。対象が 1 つのホストに偏っていても
 * （収集をやめた CodeZine だけで 700 件余り）、同じサイトに続けて要求を送らず、ほかのホストの記事に枠を回す
 */
export const MAX_FETCHES_PER_HOST_PER_RUN = 10;

/**
 * 同じホストがホスト側の理由（isHostLevelFailure）で続けてこの回数断ったら、その実行ではそのホストに取りに行かない。
 * 見送った記事は回数を使わない（次の実行でまた対象になる）
 */
export const HOST_FAILURE_LIMIT = 3;

/** 1 件の取り直しにかける時間の上限（enricher の中の再試行を含む） */
export const RETRY_FETCH_TIMEOUT_MS = 20_000;

/** 取り直しの後、同じサイトの次の記事まで空ける最小の時間。ソース別の待ち時間が 0 でも空ける */
export const RETRY_MIN_SLEEP_MS = 1000;

/**
 * 取り直しの対象の条件。要約も本文も無く、本文が原因の印（取得失敗）か印の無い記事のうち、
 * 回数が上限に届かず、前回（0 回目は取り込み）から間隔が空いたもの
 */
export function contentFetchRetryWhere(now: Date): Prisma.ArticleWhereInput {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
  return {
    AND: [
      { OR: [{ summary: null }, { summary: '' }] },
      { OR: [{ contentLength: null }, { contentLength: 0 }] },
      { OR: [{ skipReason: null }, { skipReason: SkipReason.CONTENT_FETCH_FAILED }] },
      {
        OR: RETRY_INTERVAL_DAYS.map((days, retries) =>
          retries === 0
            ? { contentFetchRetries: 0, createdAt: { lt: before(days) } }
            : { contentFetchRetries: retries, contentFetchRetriedAt: { lt: before(days) } }
        ),
      },
    ],
  };
}

/**
 * 回数の多い記事（期限の来た 2 回目以降）を先にし、同じ回数の中は新しく取り込んだ順。
 * 溜まった 0 回目の記事を消化する間も、2 回目以降を間隔どおりに取り直すため
 */
export const CONTENT_FETCH_RETRY_ORDER_BY: Prisma.ArticleOrderByWithRelationInput[] = [
  { contentFetchRetries: 'desc' },
  { createdAt: 'desc' },
];

/**
 * 取り直して本文が入ったのに要約の無い記事（要約の生成が失敗した・打ち切られた）。次の実行で要約を作り直す。
 * 要約の一時的な失敗が 2 回続くと QUALITY_FAILED が付いて、ここから外れる
 */
export function recoveredWithoutSummaryWhere(): Prisma.ArticleWhereInput {
  return {
    contentFetchRetriedAt: { not: null },
    contentLength: { gt: 0 },
    skipReason: null,
    OR: [{ summary: null }, { summary: '' }],
  };
}

export const contentFetchRetrySelect = {
  id: true,
  url: true,
  sourceId: true,
  thumbnail: true,
  skipReason: true,
  contentLength: true,
  contentUpdatedAt: true,
  contentFetchRetries: true,
  contentFetchRetriedAt: true,
  source: { select: { name: true } },
} satisfies Prisma.ArticleSelect;

export type ContentFetchRetryArticle = Prisma.ArticleGetPayload<{
  select: typeof contentFetchRetrySelect;
}>;

/**
 * 1 件の結果。
 * - recovered: 本文を取れて保存した
 * - failed: 取りに行ったが、本文を取れなかった（回数を 1 つ進める）
 * - host_deferred: このホストへの今回の要求を打ち切ったので、取りに行かなかった（何も書かない）
 * - unsupported: 本文を取る手段が無い（動画・本文の上書きをしないソース・担当の enricher が無い）。諦める
 * - conflict: 読んだ後に別の処理（ほかの実行・毎時の収集・要約）が記事を書き換えた。何もしない
 */
export type ContentFetchRetryOutcome =
  | 'recovered'
  | 'failed'
  | 'host_deferred'
  | 'unsupported'
  | 'conflict';

export interface ContentFetchRetryDeps {
  getEnricher: (url: string, sourceId: string) => IContentEnricher | null;
  now: () => Date;
  /**
   * 記事のページに要求を送る直前に呼ぶ。呼び出し元はこれを見て、後の書き込みが失敗・競合しても待つ
   * （戻り値で返すと、書き込みが例外を投げたときに伝わらない）
   */
  onFetchStart: () => void;
}

/** 記事の URL のホスト。読めない URL は記事の ID で分ける（ほかの記事と数をまとめない） */
export function hostOf(article: Pick<ContentFetchRetryArticle, 'id' | 'url'>): string {
  try {
    return new URL(article.url).hostname.replace(/^www\./, '');
  } catch {
    return `invalid:${article.id}`;
  }
}

const hatenaEnricher = new HatenaContentEnricher();

type SiteArticle = Pick<ContentFetchRetryArticle, 'id' | 'url' | 'sourceId'>;

/**
 * 取り直す記事の全体から、同時に要求を送らない単位（サイト）を返す関数を作る。単位はドメインの末尾 2 つ。
 *
 * `a.example.com` と `b.example.com` のように、ホストが違っても同じ事業者のサーバーのことが多いため。
 * `co.jp` のように無関係なサイトもまとまるが、同時に送る数が減るだけで害は無い。
 * はてなブログは、独自ドメインの記事も同じサーバーで、まとめて 429 で断られる（enrich-sleep.ts）ので、1 つにまとめる。
 * 独自ドメインがはてなブログかはソースで分かるので、同じホストの記事が別のソースから来ていても、同じ単位にする
 */
export function siteResolver(
  articles: SiteArticle[]
): (article: SiteArticle) => string {
  const hatenaHosts = new Set(
    articles.filter((a) => hatenaEnricher.canHandle(a.url, a.sourceId)).map(hostOf)
  );
  return (article) => {
    const host = hostOf(article);
    return hatenaHosts.has(host) ? 'hatena' : host.split('.').slice(-2).join('.');
  };
}

/**
 * ホスト側の理由で断られた失敗か（拒否・回数の制限・サーバーの障害・時間切れ・通信の失敗）。
 * 記事ごとの失敗（404・本文が短い・抜き出せない）は、同じホストのほかの記事が取れない根拠にならないので外す
 */
export function isHostLevelFailure(failure: EnrichmentFailure): boolean {
  if (failure.errorCode === 'TIMEOUT' || failure.errorCode === 'NETWORK') return true;
  // ボット対策の確認ページは、HTTP 200 で返るときもある（Zenn の API など）
  if (failure.detail === 'challenge') return true;
  const status = failure.status;
  if (status === undefined) return false;
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

/** 1 回の実行の中で、ホストごとに送った要求の数と、ホスト側の理由で続けて断られた数を持つ */
export class HostThrottle {
  private readonly fetches = new Map<string, number>();
  private readonly failures = new Map<string, number>();

  shouldDefer(host: string): boolean {
    return (
      (this.fetches.get(host) ?? 0) >= MAX_FETCHES_PER_HOST_PER_RUN ||
      (this.failures.get(host) ?? 0) >= HOST_FAILURE_LIMIT
    );
  }

  recordFetch(host: string, hostLevelFailure: boolean): void {
    this.fetches.set(host, (this.fetches.get(host) ?? 0) + 1);
    this.failures.set(host, hostLevelFailure ? (this.failures.get(host) ?? 0) + 1 : 0);
  }
}

/**
 * 書き込みの条件。読んだ後に、本文・回数・時刻・スキップ理由・要約・ソースのどれかを別の処理が書いていたら書かない。
 * 本文の状態だけで比べると、同じ記事を 2 つの実行が読んで両方失敗したとき、回数が 2 つ進む。
 * ソースは、毎時の収集が同じ arXiv の記事を Hacker News から Hugging Face Papers（本文を上書きしない）へ
 * 移すことがあるため。読んだときのソースで選んだ enricher の本文を、移した後の記事に書かない
 */
function unchangedSinceReadWhere(article: ContentFetchRetryArticle): Prisma.ArticleWhereInput {
  return {
    id: article.id,
    sourceId: article.sourceId,
    skipReason: article.skipReason,
    contentFetchRetries: article.contentFetchRetries,
    contentFetchRetriedAt: article.contentFetchRetriedAt,
    AND: [contentStateWhere(article), { OR: [{ summary: null }, { summary: '' }] }],
  };
}

async function updateIfUnchanged(
  article: ContentFetchRetryArticle,
  data: Prisma.ArticleUpdateManyMutationInput
): Promise<boolean> {
  const { count } = await prisma.article.updateMany({
    where: unchangedSinceReadWhere(article),
    data,
  });
  return count > 0;
}

/**
 * 取り直しを諦めたときの印。印の無い記事（要約の期間から外れて判定されなかった古い記事）には、
 * 管理画面で理由が分かるよう本文なしの印（取得失敗。動画は VIDEO）を付ける
 */
function noContentSkipReasonUpdate(
  article: ContentFetchRetryArticle
): Prisma.ArticleUpdateManyMutationInput {
  return article.skipReason === null ? { skipReason: noContentSkipReason(article.url) } : {};
}

/** 1 件の記事を取り直す。throttle はその実行で共有する */
export async function retryContentFetch(
  article: ContentFetchRetryArticle,
  throttle: HostThrottle,
  deps: ContentFetchRetryDeps
): Promise<ContentFetchRetryOutcome> {
  const enricher =
    isYouTubeVideoUrl(article.url) || isEnrichmentSkipped(article.source.name)
      ? null
      : deps.getEnricher(article.url, article.sourceId);
  if (!enricher) {
    // 何度試しても同じなので、回数を上限にして対象から外す
    const written = await updateIfUnchanged(article, {
      ...noContentSkipReasonUpdate(article),
      contentFetchRetries: MAX_CONTENT_FETCH_RETRIES,
      contentFetchRetriedAt: deps.now(),
    });
    return written ? 'unsupported' : 'conflict';
  }

  const host = hostOf(article);
  if (throttle.shouldDefer(host)) {
    return 'host_deferred';
  }

  deps.onFetchStart();
  const attempt = await enrichWithTrace(
    enricher,
    article.url,
    RETRY_FETCH_TIMEOUT_MS,
    `Content fetch retry timeout after ${RETRY_FETCH_TIMEOUT_MS}ms`
  );
  const content = attempt.data?.content;

  if (content && isAcceptableEnrichedContent(content)) {
    throttle.recordFetch(host, false);
    const now = deps.now();
    const written = await updateIfUnchanged(article, {
      content,
      thumbnail: isValidThumbnailUrl(attempt.data?.thumbnail)
        ? attempt.data?.thumbnail
        : article.thumbnail,
      contentUpdatedAt: now,
      // 対象は取得失敗か印の無い記事なので、要約まわりは必ず戻る（PDF / SLIDE は対象に入らない）
      ...summaryResetOnContentRecovery(article.skipReason),
      contentFetchRetries: { increment: 1 },
      contentFetchRetriedAt: now,
    });
    return written ? 'recovered' : 'conflict';
  }

  const failure = describeEnrichmentFailure(attempt, content?.length || undefined);
  const enricherName = enricher.constructor.name;
  throttle.recordFetch(host, isHostLevelFailure(failure));
  // 書き込みが例外で失敗しても理由が残るよう、ログは先に出す
  logEnrichmentFailure({
    url: article.url,
    failure,
    enricherName,
    sourceId: article.sourceId,
    sourceName: article.source.name,
    phase: 'retry',
  });
  // 取れなかった理由（管理画面と次の調査のため）は、回数と同じ書き込みで残す。別に書くと、理由だけが
  // 書けずに回数が上限へ進んだ記事が、理由の無いまま対象から外れる
  const written = await updateIfUnchanged(article, {
    ...noContentSkipReasonUpdate(article),
    summaryError: formatEnrichmentFailure(failure, enricherName),
    contentFetchRetries: { increment: 1 },
    contentFetchRetriedAt: deps.now(),
  });
  return written ? 'failed' : 'conflict';
}
