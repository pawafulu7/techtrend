import { RedisCache } from './index';
import type { PaginatedResponse } from '@/types/api';
import type { ArticleWithRelations } from '@/types/models';
import logger from '@/lib/logger';
import { env } from '@/lib/config/env';
import { getCountDateFieldKey } from '@/lib/utils/date-range';
import { cacheKeyValue } from './constants';

/**
 * 記事クエリパラメータの型定義
 */
export interface ArticleQueryParams {
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  sources?: string;
  sourceId?: string;
  excludeSources?: string;
  tag?: string;
  tags?: string;
  tagMode?: string;
  search?: string;
  dateRange?: string;
  dateFrom?: string;
  dateTo?: string;
  readFilter?: string;
  userId?: string;
  category?: string;
  /** 興味の分野の ID（並べ替えてカンマでつないだもの） */
  interestCategoryIds?: string;
  /** 興味の分野の期間（月数） */
  periodMonths?: number;
  includeRelations?: boolean;
  includeEmptyContent?: boolean;
  excludeUnprocessed?: boolean;
  excludeLowQuality?: boolean;
  includeOffTopic?: boolean;
  lightweight?: boolean;
  fields?: string;
  includeUserData?: boolean;
  returning?: string;
}

/**
 * 3層キャッシュアーキテクチャを実装するクラス
 * L1: パブリックキャッシュ（基本的な記事リスト）
 * L2: ユーザーキャッシュ（お気に入り、既読状態）
 * L3: 検索キャッシュ（検索結果）
 */
export class LayeredCache {
  private l1Cache: RedisCache; // パブリックキャッシュ
  private l2Cache: RedisCache; // ユーザーキャッシュ
  private l3Cache: RedisCache; // 検索キャッシュ

  constructor() {
    // TTL設定を環境変数で制御可能にして段階的調整を可能にする
    // デフォルトは最適化された値を使用

    // L1: パブリックキャッシュ（デフォルト: 1時間）- RSS更新頻度に同期
    const l1Ttl = env.CACHE_L1_TTL;
    this.l1Cache = new RedisCache({
      ttl: l1Ttl, // デフォルト1時間（RSS更新サイクルに合わせる）
      namespace: '@techtrend/cache:l1:public',
    });

    // L2: ユーザーキャッシュ（デフォルト: 20分）- 実際のセッション利用パターンに合わせる
    const l2Ttl = env.CACHE_L2_TTL;
    this.l2Cache = new RedisCache({
      ttl: l2Ttl, // デフォルト20分（ユーザーセッション実態に合わせる）
      namespace: '@techtrend/cache:l2:user',
    });

    // L3: 検索キャッシュ（デフォルト: 10分）- 検索の即時性を重視
    const l3Ttl = env.CACHE_L3_TTL;
    this.l3Cache = new RedisCache({
      ttl: l3Ttl, // デフォルト10分（検索結果の鮮度を優先）
      namespace: '@techtrend/cache:l3:search',
    });
  }

  /**
   * 記事データを取得（キャッシュから、またはfetcherを使用）
   */
  async getArticles<T = PaginatedResponse<ArticleWithRelations>>(
    params: ArticleQueryParams,
    fetcher?: () => Promise<T>
  ): Promise<T | null> {
    // includeUserDataがtrueの場合はキャッシュを使用しない（常に最新データを取得）
    if (params.includeUserData) {
      logger.debug({ params }, 'Skipping cache due to includeUserData=true');
      return fetcher ? await fetcher() : null;
    }

    const cacheKey = this.getCacheKey(params);

    // L1: 基本的なクエリ（検索、ユーザー固有フィルターなし）
    if (this.isBasicQuery(params)) {
      logger.debug({ cacheKey, layer: 'L1' }, 'Checking L1 cache');

      if (fetcher) {
        return await this.l1Cache.getOrSet(cacheKey.key, fetcher);
      }
      return await this.l1Cache.get(cacheKey.key);
    }

    // L2: ユーザー固有のクエリ
    if (this.isUserQuery(params)) {
      logger.debug(
        { cacheKey, layer: 'L2', userId: params.userId },
        'Checking L2 cache'
      );

      if (fetcher) {
        return await this.l2Cache.getOrSet(cacheKey.key, fetcher);
      }
      return await this.l2Cache.get(cacheKey.key);
    }

    // L3: 検索クエリ
    if (this.isSearchQuery(params)) {
      logger.debug(
        { cacheKey, layer: 'L3', search: params.search },
        'Checking L3 cache'
      );

      if (fetcher) {
        return await this.l3Cache.getOrSet(cacheKey.key, fetcher);
      }
      return await this.l3Cache.get(cacheKey.key);
    }

    // どのレイヤーにも該当しない場合は、キャッシュを使用しない
    logger.debug({ params }, 'Query does not match cache layer');
    return fetcher ? await fetcher() : null;
  }

  /**
   * 記事データをキャッシュに保存
   */
  async setArticles<T>(params: ArticleQueryParams, data: T): Promise<void> {
    // includeUserDataがtrueの場合はキャッシュに保存しない
    if (params.includeUserData) {
      logger.debug(
        { params },
        'Skipping cache set due to includeUserData=true'
      );
      return;
    }

    const cacheKey = this.getCacheKey(params);

    if (this.isBasicQuery(params)) {
      await this.l1Cache.set(cacheKey.key, data);
    } else if (this.isUserQuery(params)) {
      await this.l2Cache.set(cacheKey.key, data);
    } else if (this.isSearchQuery(params)) {
      await this.l3Cache.set(cacheKey.key, data);
    }
  }

  /**
   * 基本的なクエリかどうかを判定
   * 検索、ユーザー固有フィルター、タグフィルターがない場合
   */
  private isBasicQuery(params: ArticleQueryParams): boolean {
    return !params.search && !params.readFilter && !params.userId;
    // タグの条件を削除 - タグはフィルター条件の一種として基本クエリに含める
  }

  /**
   * ユーザー固有のクエリかどうかを判定
   */
  private isUserQuery(params: ArticleQueryParams): boolean {
    return (
      !params.search &&
      params.userId !== undefined &&
      (params.readFilter === 'read' || params.readFilter === 'unread')
    );
  }

  /**
   * 検索クエリかどうかを判定
   */
  private isSearchQuery(params: ArticleQueryParams): boolean {
    return params.search !== undefined && params.search !== '';
  }

  /**
   * キャッシュキーを生成
   */
  private getCacheKey(params: ArticleQueryParams): {
    key: string;
    layer: 'L1' | 'L2' | 'L3' | 'none';
  } {
    // 基本クエリのキー（簡素化されたパラメータ）
    if (this.isBasicQuery(params)) {
      const key = this.generateBasicKey(params);
      return { key, layer: 'L1' };
    }

    // ユーザークエリのキー
    if (this.isUserQuery(params)) {
      const key = this.generateUserKey(params);
      return { key, layer: 'L2' };
    }

    // 検索クエリのキー
    if (this.isSearchQuery(params)) {
      const key = this.generateSearchKey(params);
      return { key, layer: 'L3' };
    }

    return { key: '', layer: 'none' };
  }

  /** 件数と記事一覧に共通する絞り込み条件 */
  private getFilterKeyParams(params: ArticleQueryParams) {
    return {
      category: params.category || 'all',
      interestCategoryIds: cacheKeyValue(params.interestCategoryIds, 'none'),
      periodMonths: params.periodMonths ?? 0,
      sources: params.sources || 'all',
      sourceId: params.sourceId || 'none',
      excludeSources: params.excludeSources || 'none',
      tag: cacheKeyValue(params.tag, 'none'),
      tags: cacheKeyValue(params.tags, 'none'),
      tagMode: params.tagMode || 'OR',
      dateRange: params.dateRange || 'all',
      dateFrom: params.dateFrom || 'none',
      dateTo: params.dateTo || 'none',
      includeEmptyContent: params.includeEmptyContent ?? false,
      excludeUnprocessed: params.excludeUnprocessed ?? false,
      excludeLowQuality: params.excludeLowQuality ?? false,
      includeOffTopic: params.includeOffTopic ?? false,
    };
  }

  /** buildSelectFields が取得列を変える指定（件数には影響しない） */
  private getSelectKeyParams(params: ArticleQueryParams) {
    return {
      lightweight: params.lightweight ?? false,
      fields: params.fields || '',
      includeRelations: params.includeRelations ?? false,
    };
  }

  /**
   * 基本クエリ用のキーを生成
   */
  private generateBasicKey(params: ArticleQueryParams): string {
    const basicParams = {
      ...this.getFilterKeyParams(params),
      ...this.getSelectKeyParams(params),
      page: params.page || 1,
      limit: params.limit || 20,
      sortBy: params.sortBy || 'publishedAt',
      sortOrder: params.sortOrder || 'desc',
    };

    // パラメータをソートして一貫性を保つ
    const sortedParams = Object.entries(basicParams)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`)
      .join(':');

    return `articles:basic:${sortedParams}`;
  }

  /**
   * 件数キャッシュ用のキーを生成
   * 並び順・page・limit と取得列の指定を除外。並び順は、日付で絞るときに見る列だけを含める
   */
  private generateCountKey(params: ArticleQueryParams): string {
    // 検索キーワードを正規化（スペース区切りでソート）- generateSearchKey と同一ロジック
    const normalizedSearch = params.search
      ? params.search
          .trim()
          .split(/[\s　]+/)
          .filter((k) => k.length > 0)
          .sort()
          .join(',')
      : '';

    // 件数に影響するパラメータのみを使用（ページネーションは除外）
    const countParams = {
      ...this.getFilterKeyParams(params),
      search: normalizedSearch || 'none',
      dateField: getCountDateFieldKey(params.sortBy, params),
    };

    const sortedParams = Object.entries(countParams)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`)
      .join(':');

    return `articles:count:${sortedParams}`;
  }

  /**
   * 記事件数を取得（ソート順に依存しない共通キャッシュを使用）
   * スタンピード対策としてロック機構を使用
   */
  async getArticleCount(
    params: ArticleQueryParams,
    fetcher: () => Promise<{ total: number }>
  ): Promise<{ total: number }> {
    const countKey = this.generateCountKey(params);

    logger.debug({ countKey }, 'Getting article count from cache');

    // L1キャッシュを使用（基本的なクエリと同じTTL）
    return await this.l1Cache.getOrSetWithLock(countKey, fetcher);
  }

  /**
   * ユーザークエリ用のキーを生成
   */
  private generateUserKey(params: ArticleQueryParams): string {
    const userParams = {
      ...this.getFilterKeyParams(params),
      ...this.getSelectKeyParams(params),
      userId: params.userId,
      readFilter: params.readFilter || 'all',
      page: params.page || 1,
      limit: params.limit || 20,
      sortBy: params.sortBy || 'publishedAt',
      sortOrder: params.sortOrder || 'desc',
    };

    const sortedParams = Object.entries(userParams)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`)
      .join(':');

    return `user:${params.userId}:articles:${sortedParams}`;
  }

  /**
   * 検索クエリ用のキーを生成
   */
  private generateSearchKey(params: ArticleQueryParams): string {
    // 検索キーワードを正規化（スペース区切りでソート）
    const normalizedSearch = params.search
      ? params.search
          .trim()
          .split(/[\s　]+/)
          .filter((k) => k.length > 0)
          .sort()
          .join(',')
      : '';

    const searchParams = {
      ...this.getFilterKeyParams(params),
      ...this.getSelectKeyParams(params),
      search: normalizedSearch,
      page: params.page || 1,
      limit: params.limit || 20,
      sortBy: params.sortBy || 'publishedAt',
      sortOrder: params.sortOrder || 'desc',
    };

    const sortedParams = Object.entries(searchParams)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`)
      .join(':');

    return `search:${sortedParams}`;
  }

  /**
   * 統計情報を取得
   */
  async getStats() {
    const l1Stats = this.l1Cache.getStats();
    const l2Stats = this.l2Cache.getStats();
    const l3Stats = this.l3Cache.getStats();

    return {
      l1: {
        namespace: '@techtrend/cache:l1:public',
        ttl: '1 hour',
        ...l1Stats,
      },
      l2: {
        namespace: '@techtrend/cache:l2:user',
        ttl: '20 minutes',
        ...l2Stats,
      },
      l3: {
        namespace: '@techtrend/cache:l3:search',
        ttl: '10 minutes',
        ...l3Stats,
      },
      overall: {
        totalHits: l1Stats.hits + l2Stats.hits + l3Stats.hits,
        totalMisses: l1Stats.misses + l2Stats.misses + l3Stats.misses,
        overallHitRate: this.calculateHitRate(
          l1Stats.hits + l2Stats.hits + l3Stats.hits,
          l1Stats.misses + l2Stats.misses + l3Stats.misses
        ),
      },
    };
  }

  /**
   * ヒット率を計算
   */
  private calculateHitRate(hits: number, misses: number): number {
    const total = hits + misses;
    return total > 0 ? Math.round((hits / total) * 100) : 0;
  }

  /**
   * 統計をリセット
   */
  resetStats(): void {
    this.l1Cache.resetStats();
    this.l2Cache.resetStats();
    this.l3Cache.resetStats();
  }
}

// Note: LayeredCache is instantiated per-use (e.g., in API handlers) rather than as a singleton.
// This allows for better testability (mocking) and avoids shared state issues in serverless environments.
