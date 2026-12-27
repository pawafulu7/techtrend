/**
 * Query helpers for lightweight articles list endpoint
 *
 * Handles WHERE clause construction, source/tag/search/date filtering,
 * and cursor pagination logic specific to the list route.
 *
 * Note: This is separate from app/api/articles/lib/query-builder.ts which
 * provides ArticleWhereClauseBuilder for the general articles API.
 * This module handles lightweight-specific filtering (e.g., content notIn whitespace patterns).
 */

import type { Prisma } from '@/lib/prisma-exports';
import { normalizeArticleCategory } from '@/lib/articles/article-category-normalizer';
import {
  getDateRangeFilter,
  parseDateFromTo,
  getCountDateFieldKey,
  getDateFieldForSort,
} from '@/lib/utils/date-range';
import { prisma } from '@/lib/prisma';
import { enabledSourceWhere } from '@/lib/database/enabled-source-filter';
import { BLANK_CONTENT_VALUES } from '@/lib/database/home-article-filter';
import logger from '@/lib/logger';
import {
  pushLowQualityFilter,
  pushOffTopicFilter,
  pushProcessedFilter,
  pushReadFilter,
  pushTagFilter,
  pushSearchFilter,
  searchCacheKey,
} from '@/app/api/articles/lib/where-clause-predicates';

import { cacheKeyValue } from '@/lib/cache/constants';
import { countCache } from './cache-config';

type ArticleWhereInput = Prisma.ArticleWhereInput;

/**
 * Valid sort fields for the list API.
 */
export const LIST_SORT_FIELDS = [
  'publishedAt',
  'createdAt',
  'qualityScore',
  'bookmarks',
  'userVotes',
] as const;

/** Sort field type specific to the list API */
export type ListSortField = (typeof LIST_SORT_FIELDS)[number];

/** Common filter parameters shared across list API query types */
export interface ListFilterParams {
  tag: string | null;
  tags: string | null;
  tagMode: string;
  dateRange: string | null;
  dateFrom: string | null;
  dateTo: string | null;
  readFilter: string | null;
  category: string | null;
  excludeUnprocessed: boolean;
  excludeLowQuality: boolean;
  /** 技術者向けでない記事も含める（既定は外す。issue #722） */
  includeOffTopic: boolean;
  finalSortBy: ListSortField;
}

/** Parameters parsed from search params for WHERE clause building */
export interface WhereClauseParams extends ListFilterParams {
  /** 名前ごとのタグ ID の組（resolveTagIdGroups(tag, tags) の戻り値）。空なら絞り込まない */
  tagIdGroups: string[][];
  sources: string | null;
  sourceId: string | null;
  excludeSources: string | null;
  search: string | null;
  userId: string | undefined;
}

/**
 * Ensure where.AND is an array and push one or more conditions into it.
 * This centralizes the defensive AND normalization pattern used throughout
 * WHERE clause construction.
 */
function pushToAND(
  where: ArticleWhereInput,
  ...conditions: ArticleWhereInput[]
): void {
  if (!where.AND) {
    where.AND = [];
  } else if (!Array.isArray(where.AND)) {
    where.AND = [where.AND];
  }
  (where.AND as ArticleWhereInput[]).push(...conditions);
}

/**
 * Build the complete WHERE clause for the lightweight articles query
 */
export function buildWhereClause(params: WhereClauseParams): ArticleWhereInput {
  const where: ArticleWhereInput = {};

  // Always exclude hidden articles from public-facing APIs
  pushToAND(where, { isHidden: false });

  // Exclude articles without content (matches home page behavior)
  pushToAND(where, {
    // Exclude articles without meaningful content.
    // Prisma does not support trim() in WHERE clauses, so we filter null
    // and empty string here, and additionally exclude common whitespace-only
    // patterns via notIn. The detail API (app/api/articles/[id]/route.ts)
    // applies content.trim() === '' check as a secondary guard, returning
    // 404 for any whitespace-only content that slips through.
    AND: [
      { content: { not: null } },
      { content: { notIn: [...BLANK_CONTENT_VALUES] } },
    ],
  });

  // Exclude articles without processed summaries
  pushProcessedFilter(
    where.AND as ArticleWhereInput[],
    params.excludeUnprocessed
  );

  // Exclude low quality articles
  pushLowQualityFilter(
    where.AND as ArticleWhereInput[],
    params.excludeLowQuality
  );

  // Exclude articles not aimed at engineers unless requested (issue #722)
  pushOffTopicFilter(where.AND as ArticleWhereInput[], params.includeOffTopic);

  // Apply read filter if user is authenticated
  pushReadFilter(where, params.readFilter, params.userId);

  // Apply source filter
  applySourceFilter(where, params.sources, params.sourceId);

  // Always filter to enabled sources only（issue #688）
  pushToAND(where, enabledSourceWhere());

  // Apply exclude sources filter
  applyExcludeSourcesFilter(where, params.excludeSources);

  // Apply category filter with normalization
  applyCategoryFilter(where, params.category);

  // Apply tag filter
  pushTagFilter(
    where,
    where.AND as ArticleWhereInput[],
    params.tagIdGroups,
    params.tagMode
  );

  // Apply search filter
  pushSearchFilter(where.AND as ArticleWhereInput[], params.search);

  // Apply date range filter (uses local wrapper to preserve logger.warn on invalid input)
  applyDateRangeFilter(
    where,
    params.finalSortBy,
    params.dateRange,
    params.dateFrom,
    params.dateTo
  );

  return where;
}

function parseSourceIds(
  sources: string | null,
  sourceId: string | null
): string[] {
  if (sources) {
    return sources
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const normalizedSourceId = sourceId?.trim();
  return normalizedSourceId ? [normalizedSourceId] : [];
}

function applySourceFilter(
  where: ArticleWhereInput,
  sources: string | null,
  sourceId: string | null
): void {
  if (sources || sourceId) {
    const normalizedSourcesValue = sources?.trim().toLowerCase();

    if (normalizedSourcesValue === 'none') {
      where.sourceId = { in: [] };
    } else if (normalizedSourcesValue !== 'all') {
      const sourceIds = parseSourceIds(sources, sourceId);

      if (sourceIds.length > 0) {
        where.sourceId = {
          in: sourceIds,
        };
      }
    }
  }
}

function applyExcludeSourcesFilter(
  where: ArticleWhereInput,
  excludeSources: string | null
): void {
  if (!excludeSources) return;

  const excludeIds = parseSourceIds(excludeSources, null);

  if (excludeIds.length === 0) return;

  const currentSourceId = where.sourceId;
  if (currentSourceId && typeof currentSourceId === 'object') {
    const existingNotIn =
      'notIn' in currentSourceId && Array.isArray(currentSourceId.notIn)
        ? currentSourceId.notIn
        : [];
    const mergedNotIn = [...new Set([...existingNotIn, ...excludeIds])];
    where.sourceId = {
      ...currentSourceId,
      notIn: mergedNotIn,
    };
  } else if (currentSourceId && typeof currentSourceId === 'string') {
    if (excludeIds.includes(currentSourceId)) {
      where.sourceId = { in: [] };
    }
  } else {
    where.sourceId = { notIn: excludeIds };
  }
}

function applyCategoryFilter(
  where: ArticleWhereInput,
  category: string | null
): void {
  if (category && category !== 'all') {
    if (category === 'uncategorized') {
      where.category = null;
    } else {
      const normalizedCategory = normalizeArticleCategory(category);
      if (normalizedCategory) {
        where.category = normalizedCategory;
      }
    }
  }
}

function applyDateRangeFilter(
  where: ArticleWhereInput,
  finalSortBy: string,
  dateRange: string | null,
  dateFrom: string | null,
  dateTo: string | null
): void {
  const dateField = getDateFieldForSort(finalSortBy);
  if (dateFrom || dateTo) {
    const customRange = parseDateFromTo(dateFrom, dateTo);
    if (customRange) {
      where[dateField] = {
        gte: customRange.from,
        lte: customRange.to,
      };
    } else {
      logger.warn(
        `articles-list.invalid-custom-date-range: Ignored invalid custom date range dateFrom=${dateFrom} dateTo=${dateTo}`
      );
    }
  } else if (dateRange && dateRange !== 'all') {
    const startDate = getDateRangeFilter(dateRange);
    if (startDate) {
      const now = new Date();
      const validStartDate = startDate > now ? now : startDate;
      where[dateField] = {
        gte: validStartDate,
        lte: now,
      };
    }
  }
}

/**
 * Normalize search string for cache key consistency
 */
export function normalizeSearchForCacheKey(search: string | null): string {
  return searchCacheKey(search);
}

/**
 * Normalize sources string for cache key consistency
 *
 * ソース ID は大文字小文字を変えない。検索の条件（applySourceFilter）は送られた ID のまま DB と
 * 大文字小文字を区別して照合するので、キーだけ小文字にすると、大文字で送った要求の結果（0 件など）が
 * 正しい要求と同じキーに入ってしまう。そろえるのは、結果の変わらない空白・重複・順序だけ。
 * ID の並びには `ids:` を付け、特別な値（sources=all・none）と同じキーにしない。条件は sources が
 * ちょうど all・none のときだけ特別に扱い、sourceId=all や sources=all, は ID が all のソースに絞るため
 */
export function normalizeSourcesForCacheKey(
  sources: string | null,
  sourceId: string | null
): string {
  if (sources) {
    const trimmedLower = sources.trim().toLowerCase();
    if (trimmedLower === 'all' || trimmedLower === 'none') {
      return trimmedLower;
    }
    return sourceIdsKey(parseSourceIds(sources, null), 'all');
  }
  return sourceIdsKey(parseSourceIds(null, sourceId), 'all');
}

/**
 * Normalize excludeSources string for cache key consistency
 * （大文字小文字を変えない理由と `ids:` を付ける理由は normalizeSourcesForCacheKey と同じ）
 */
export function normalizeExcludeSourcesForCacheKey(
  excludeSources: string | null
): string {
  if (!excludeSources) return 'none';
  return sourceIdsKey(parseSourceIds(excludeSources, null), 'none');
}

/**
 * ID の並びのキー（重複を除いて並べる）。空なら絞り込まないときの値。
 * 並びは JSON で書く。カンマでつなぐと、sourceId=a,b（ID が「a,b」の 1 件）と sources=a,b（a と b の 2 件）が
 * 同じキーになり、前者の 0 件の結果が後者に返る
 */
function sourceIdsKey(ids: string[], whenEmpty: 'all' | 'none'): string {
  const unique = [...new Set(ids)].sort();
  return unique.length > 0 ? `ids:${JSON.stringify(unique)}` : whenEmpty;
}

/** Parameters for fetching total count with caching */
export interface CountParams extends ListFilterParams {
  where: ArticleWhereInput;
  normalizedSources: string;
  normalizedExcludeSources: string;
  normalizedSearch: string;
  userId: string | undefined;
}

/**
 * 総件数を件数のキャッシュから返し、無ければ数えて入れる。
 * 利用者が送った総件数（以前の ?total=）は使わない。その件数で作った応答が、利用者を区別しない
 * 一覧のキャッシュに入り、全員のページ数を変えてしまうため（小さい値なら無限スクロールが途中で止まる）
 */
export async function fetchTotalCount(params: CountParams): Promise<number> {
  const isUserScopedCount =
    params.readFilter === 'read' || params.readFilter === 'unread';
  // 既読・未読の件数は、利用者が記事を読むたびに変わる。キャッシュすると、既読にした後も古い件数が
  // 返り、毎回取り直す記事の一覧と食い違う。キャッシュを通さずに数える（/api/articles の handlers/get.ts と同じ）
  if (isUserScopedCount) {
    return prisma.article.count({ where: { ...params.where } });
  }
  const countCacheKey = countCache.generateCacheKey('articles:count', {
    params: {
      sources: params.normalizedSources,
      excludeSources: params.normalizedExcludeSources,
      tag: cacheKeyValue(params.tag, 'all'),
      tags: cacheKeyValue(params.tags, 'none'),
      tagMode: params.tagMode,
      search: params.normalizedSearch,
      dateRange: params.dateRange || 'all',
      dateFrom: params.dateFrom || '',
      dateTo: params.dateTo || '',
      dateField: getCountDateFieldKey(params.finalSortBy, params),
      readFilter: params.readFilter || 'all',
      category: params.category || 'all',
      userId: isUserScopedCount ? (params.userId ?? 'anonymous') : 'n/a',
      excludeUnprocessed: params.excludeUnprocessed ? 'true' : 'false',
      excludeLowQuality: params.excludeLowQuality ? 'true' : 'false',
      includeOffTopic: params.includeOffTopic ? 'true' : 'false',
    },
  });

  let cachedCount: number | null = null;
  try {
    cachedCount = await countCache.get<number>(countCacheKey);
  } catch (cacheError) {
    logger.warn(
      { err: cacheError, route: '/api/articles/list' },
      'Cache get error, continuing without cache'
    );
  }
  if (cachedCount !== null) {
    return cachedCount;
  }

  const countWhere = { ...params.where };
  const computedTotal = await prisma.article.count({ where: countWhere });
  try {
    await countCache.set(countCacheKey, computedTotal);
  } catch (cacheError) {
    logger.warn(
      { err: cacheError, route: '/api/articles/list' },
      'Cache set error, continuing without caching'
    );
  }
  return computedTotal;
}
