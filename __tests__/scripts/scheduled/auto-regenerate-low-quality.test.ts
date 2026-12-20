/**
 * 低品質記事の再生成が DI の要約サービスを使い、記事スコアを保存することを検証する（issue #655）
 */

const mockGenerateSummary = jest.fn();
const mockScheduleEmbedding = jest.fn();
const mockCalculateArticleQualityScore = jest.fn();
const mockOnArticleUpdated = jest.fn();
const mockRateLimitDelay = jest.fn();
const mockWarn = jest.fn();

jest.mock('@/lib/di/bootstrap', () => ({
  getAppDependencies: () => ({
    service: {
      generateSummary: mockGenerateSummary,
      scheduleEmbedding: mockScheduleEmbedding,
    },
  }),
}));

jest.mock('@/lib/articles/quality-score', () => ({
  calculateArticleQualityScore: (...args: unknown[]) =>
    mockCalculateArticleQualityScore(...args),
}));

const mockOnBulkImport = jest.fn();

jest.mock('@/lib/cache/cache-invalidator', () => ({
  cacheInvalidator: {
    onArticleUpdated: (...args: unknown[]) => mockOnArticleUpdated(...args),
    onBulkImport: () => mockOnBulkImport(),
  },
}));

jest.mock('@/scripts/scheduled/utils/regeneration-helpers', () => ({
  reportResults: jest.fn(),
  rateLimitDelay: (...args: unknown[]) => mockRateLimitDelay(...args),
}));

jest.mock('@/lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  createLogger: () => ({
    info: jest.fn(),
    warn: (...args: unknown[]) => mockWarn(...args),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import { prisma } from '@/lib/prisma';
import { SkipReason } from '@/lib/prisma-exports';
import { resetEnvCache } from '@/lib/config/env';
import { noSummaryFailureYetWhere } from '@/lib/summary/pending-articles';
import { SUMMARY_VERSION } from '@/types/article';
import { autoRegenerateLowQuality } from '@/scripts/scheduled/auto-regenerate-low-quality';

// @/lib/prisma は jest.config の moduleNameMapper で共有の prismaMock に置き換わる
const mockPrisma = prisma as unknown as {
  article: { findMany: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
  $disconnect: jest.Mock;
};

const longContent = '本文'.repeat(200); // 400 字

function lowQualityArticle(content: string | null, id = 'art-1') {
  return {
    id,
    title: 'タイトル',
    url: 'https://example.com/a',
    content,
    contentLength: content === null ? null : content.length,
    summary: null as string | null,
    qualityScore: 40,
    summaryVersion: SUMMARY_VERSION.CURRENT - 1,
    tags: [],
    source: { name: 'Source' },
  };
}

// 本番で Gemini が本文を拒否した（promptFeedback.blockReason: PROHIBITED_CONTENT）ときの例外の形
const blockedError = () =>
  new Error(
    'Failed to generate quality summary after 3 attempts: No candidates in response'
  );

/** 要約の無い記事の失敗を記録するときの条件（lib/summary/pending-articles.ts） */
const pendingWhere = (id: string) => ({
  id,
  skipReason: null,
  OR: [{ summary: null }, { summary: '' }],
  // 本文が読んだときのままの記事だけを更新する
  contentLength: longContent.length,
});

const serviceResult = {
  summary: '一覧要約',
  detailedSummary: '・詳細',
  translatedTitle: '翻訳タイトル',
  tags: [],
  qualityScore: 95, // 要約の品質スコア。保存しない
  processingTimeMs: 1,
  summaryVersion: SUMMARY_VERSION.CURRENT,
};

describe('autoRegenerateLowQuality', () => {
  const originalApiKey = process.env.GEMINI_API_KEY;

  beforeAll(() => {
    process.env.GEMINI_API_KEY = 'test-key';
    resetEnvCache();
  });

  afterAll(() => {
    if (originalApiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = originalApiKey;
    }
    resetEnvCache();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRateLimitDelay.mockResolvedValue(undefined);
    mockOnArticleUpdated.mockResolvedValue(undefined);
    mockOnBulkImport.mockResolvedValue(undefined);
    mockPrisma.article.updateMany.mockResolvedValue({ count: 1 });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('DI の要約サービスで生成し、定期実行と同じ状態フィールドと記事スコアを保存する', async () => {
    mockPrisma.article.findMany.mockResolvedValue([lowQualityArticle(longContent)]);
    mockGenerateSummary.mockResolvedValue(serviceResult);
    mockCalculateArticleQualityScore.mockReturnValue(72);

    const result = await autoRegenerateLowQuality({ limit: 1 });

    expect(mockGenerateSummary).toHaveBeenCalledWith({
      title: 'タイトル',
      content: longContent,
      qualityThreshold: 40,
    });
    // 埋め込みのジョブは、要約を保存した後に積む
    expect(mockScheduleEmbedding).toHaveBeenCalledWith('art-1');
    // 一覧のキャッシュは onArticleUpdated では消えないので、最後にまとめて消す
    expect(mockOnBulkImport).toHaveBeenCalledTimes(1);
    expect(mockScheduleEmbedding.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockPrisma.article.update.mock.invocationCallOrder[0]
    );
    expect(mockCalculateArticleQualityScore).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '一覧要約', detailedSummary: '・詳細' })
    );
    expect(mockPrisma.article.update).toHaveBeenCalledTimes(1);
    const { data } = mockPrisma.article.update.mock.calls[0][0];
    expect(data).toEqual({
      summary: '一覧要約',
      detailedSummary: '・詳細',
      translatedTitle: '翻訳タイトル',
      summaryVersion: SUMMARY_VERSION.CURRENT,
      articleType: 'unified',
      summaryComputedAt: expect.any(Date),
      summaryError: null,
      skipReason: null,
      qualityScore: 72,
      qualityScoreComputedAt: expect.any(Date),
    });
    expect(data.summaryComputedAt).toBe(data.qualityScoreComputedAt);
    expect(mockOnArticleUpdated).toHaveBeenCalledWith('art-1', {
      summary: '一覧要約',
      detailedSummary: '・詳細',
    });
    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
  });

  it('取得時に本文の短い記事を除外し、エンリッチメント優先を切っても limit 件に絞る', async () => {
    mockPrisma.article.findMany.mockResolvedValue([
      lowQualityArticle(longContent, 'art-1'),
      lowQualityArticle(longContent, 'art-2'),
    ]);
    mockGenerateSummary.mockResolvedValue(serviceResult);
    mockCalculateArticleQualityScore.mockReturnValue(72);

    const result = await autoRegenerateLowQuality({
      limit: 1,
      priorityEnriched: false,
    });

    expect(mockPrisma.article.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ contentLength: { gte: 100 } }),
        take: 2,
      })
    );
    expect(result.totalProcessed).toBe(1);
    expect(mockGenerateSummary).toHaveBeenCalledTimes(1);
  });

  it('要約の処理が諦めた記事（skipReason あり）と、作り直しに失敗した要約のある記事は取得しない', async () => {
    mockPrisma.article.findMany.mockResolvedValue([]);

    await autoRegenerateLowQuality({ limit: 10 });

    const { where } = mockPrisma.article.findMany.mock.calls[0][0];
    expect(where.skipReason).toBeNull();
    expect(where.AND).toContainEqual({
      OR: [{ summary: null }, { summary: '' }, { summaryError: null }],
    });
  });

  it('要約のある記事の作り直しに失敗したら、summaryError だけを書く（諦めの印は付けない）', async () => {
    mockPrisma.article.findMany.mockResolvedValue([
      { ...lowQualityArticle(longContent), summary: '古い要約' },
    ]);
    mockGenerateSummary.mockRejectedValue(blockedError());

    await autoRegenerateLowQuality({ limit: 1 });

    expect(mockPrisma.article.updateMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.article.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'art-1',
        contentLength: longContent.length,
        NOT: [{ summary: null }, { summary: '' }],
      },
      data: { summaryError: blockedError().message },
    });
  });

  it.each([
    ['429', 'Failed to generate quality summary after 3 attempts: Retryable error during summarization: HTTP 429 RESOURCE_EXHAUSTED'],
    ['遮断', 'Failed to generate quality summary after 3 attempts: Fatal error during summarization: Circuit breaker is open (tier: standard)'],
    ['キーの不備', 'Failed to generate quality summary after 3 attempts: Fatal error during summarization: HTTP 401'],
    ['権限の不備', 'Failed to generate quality summary after 3 attempts: Fatal error during summarization: HTTP 403 PERMISSION_DENIED'],
    ['モデルの提供終了', 'Failed to generate quality summary after 3 attempts: Fatal error during summarization: HTTP 404 NOT_FOUND'],
  ])('記事のせいではない失敗（%s）は記録しない', async (_label, message) => {
    mockPrisma.article.findMany.mockResolvedValue([lowQualityArticle(longContent)]);
    mockGenerateSummary.mockRejectedValue(new Error(message));

    const result = await autoRegenerateLowQuality({ limit: 1 });

    expect(mockPrisma.article.updateMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ succeeded: 0, failed: 1 });
  });

  it('本文の 400 字などの数字を含む品質不足の失敗は記録する（HTTP の状態と取り違えない）', async () => {
    mockPrisma.article.findMany.mockResolvedValue([lowQualityArticle(longContent)]);
    mockGenerateSummary.mockRejectedValue(
      new Error('Failed to generate quality summary after 3 attempts: Quality too low: 35 < 40. Issues: 詳細要約が長すぎる: 404文字')
    );

    await autoRegenerateLowQuality({ limit: 1 });

    expect(mockPrisma.article.updateMany).toHaveBeenCalled();
  });

  it('生成に失敗した記事は、要約の無い記事の1回目の失敗として記録する', async () => {
    mockPrisma.article.findMany.mockResolvedValue([lowQualityArticle(longContent)]);
    mockGenerateSummary.mockRejectedValue(blockedError());

    const result = await autoRegenerateLowQuality({ limit: 1 });

    expect(mockPrisma.article.updateMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.article.updateMany).toHaveBeenCalledWith({
      where: { ...pendingWhere('art-1'), AND: [noSummaryFailureYetWhere()] },
      data: { summaryError: blockedError().message },
    });
    expect(result).toMatchObject({ succeeded: 0, failed: 1 });
  });

  it('失敗が既に記録された記事がまた失敗したら QUALITY_FAILED にして、次の回の取得から外す', async () => {
    mockPrisma.article.findMany.mockResolvedValue([lowQualityArticle(longContent)]);
    mockGenerateSummary.mockRejectedValue(blockedError());
    // 1回目の失敗を記録する条件に合わない（失敗が既に記録されている）
    mockPrisma.article.updateMany.mockResolvedValueOnce({ count: 0 });

    await autoRegenerateLowQuality({ limit: 1 });

    expect(mockPrisma.article.updateMany).toHaveBeenCalledTimes(2);
    expect(mockPrisma.article.updateMany).toHaveBeenLastCalledWith({
      where: pendingWhere('art-1'),
      data: {
        skipReason: SkipReason.QUALITY_FAILED,
        summaryError: blockedError().message,
      },
    });
  });

  it('失敗の記録に失敗しても、残りの記事の再生成を続ける', async () => {
    mockPrisma.article.findMany.mockResolvedValue([
      lowQualityArticle(longContent, 'art-1'),
      lowQualityArticle(longContent, 'art-2'),
    ]);
    mockGenerateSummary
      .mockRejectedValueOnce(blockedError())
      .mockResolvedValueOnce(serviceResult);
    mockPrisma.article.updateMany.mockRejectedValueOnce(new Error('db down'));
    mockCalculateArticleQualityScore.mockReturnValue(72);

    const result = await autoRegenerateLowQuality({ limit: 2 });

    expect(result).toMatchObject({ success: true, succeeded: 1, failed: 1 });
    expect(mockPrisma.article.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'art-2' } })
    );
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ articleId: 'art-1' }),
      expect.any(String)
    );
  });

  it('skipReason の書き込みが失敗しても、結果を返し、もう片方の書き込みは行う', async () => {
    mockPrisma.article.findMany.mockResolvedValue([
      lowQualityArticle(' '.repeat(200), 'art-no-content'),
      lowQualityArticle(`${'a'.repeat(50)}${' '.repeat(100)}`, 'art-thin'),
    ]);
    // 本文なしの記事（CONTENT_FETCH_FAILED）の書き込みだけ失敗させる
    mockPrisma.article.updateMany.mockImplementation(async ({ data }) => {
      if (data.skipReason === SkipReason.CONTENT_FETCH_FAILED) throw new Error('db down');
      return { count: 1 };
    });

    const result = await autoRegenerateLowQuality({ limit: 2 });

    expect(result).toMatchObject({ succeeded: 0, failed: 2 });
    expect(mockPrisma.article.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { skipReason: SkipReason.THIN_CONTENT } })
    );
    expect(mockWarn).toHaveBeenCalled();
  });

  it('本文が空白だけの記事は URL を本文にせず、生成しないで失敗として数える', async () => {
    mockPrisma.article.findMany.mockResolvedValue([
      lowQualityArticle(' '.repeat(200)),
    ]);

    const result = await autoRegenerateLowQuality({ limit: 1 });

    expect(mockGenerateSummary).not.toHaveBeenCalled();
    expect(mockPrisma.article.update).not.toHaveBeenCalled();
    expect(result).toMatchObject({ succeeded: 0, failed: 1 });
    expect(result.results[0].error).toContain('要約生成をスキップ');
    // 定期実行の要約と同じ skipReason を付け、次の回の取得から外す
    expect(mockPrisma.article.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'art-1',
        OR: [{ summary: null }, { summary: '' }],
        contentLength: 200,
      },
      data: { skipReason: SkipReason.CONTENT_FETCH_FAILED },
    });
  });

  it('空白を除くと本文が短すぎる記事には THIN_CONTENT を付ける', async () => {
    const content = `${'a'.repeat(50)}${' '.repeat(100)}`;
    mockPrisma.article.findMany.mockResolvedValue([lowQualityArticle(content)]);

    await autoRegenerateLowQuality({ limit: 1 });

    expect(mockGenerateSummary).not.toHaveBeenCalled();
    expect(mockPrisma.article.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'art-1',
        OR: [{ summary: null }, { summary: '' }],
        contentLength: 150,
      },
      data: { skipReason: SkipReason.THIN_CONTENT },
    });
  });

  it('要約サービスが例外を投げたら失敗として数え、記事を更新しない', async () => {
    mockPrisma.article.findMany.mockResolvedValue([lowQualityArticle(longContent)]);
    mockGenerateSummary.mockRejectedValue(
      new Error('Failed to generate quality summary after 3 attempts: Quality too low')
    );

    const result = await autoRegenerateLowQuality({ limit: 1 });

    expect(mockPrisma.article.update).not.toHaveBeenCalled();
    // 1 件も再生成できなかった回は失敗として返す（CLI の終了コードに反映される）
    expect(result).toMatchObject({ success: false, succeeded: 0, failed: 1 });
    expect(result.results[0].error).toContain('Failed to generate quality summary');
    expect(mockRateLimitDelay).not.toHaveBeenCalledWith(60000);
    // 何も書いていないので一覧のキャッシュは消さない
    expect(mockOnBulkImport).not.toHaveBeenCalled();
  });

  it.each([
    [
      '包まれた 429',
      'Failed to generate quality summary after 3 attempts: Retryable error during summarization: HTTP 429: Resource exhausted',
    ],
    [
      'サーキットブレーカー',
      'Failed to generate quality summary after 3 attempts: Fatal error during summarization: Circuit breaker is open (tier: standard)',
    ],
    [
      '429 以外のステータスでの割り当ての枯渇',
      'Failed to generate quality summary after 3 attempts: Retryable error during summarization: HTTP 503: {"error":{"status":"RESOURCE_EXHAUSTED"}}',
    ],
  ])('%s で失敗したら 60 秒待つ', async (_label, message) => {
    mockPrisma.article.findMany.mockResolvedValue([lowQualityArticle(longContent)]);
    mockGenerateSummary.mockRejectedValue(new Error(message));

    await autoRegenerateLowQuality({ limit: 1 });

    expect(mockRateLimitDelay).toHaveBeenCalledWith(60000);
  });

  it('GEMINI_API_KEY が無ければ記事を取得せずに失敗を返す', async () => {
    process.env.GEMINI_API_KEY = '';
    resetEnvCache();
    try {
      const result = await autoRegenerateLowQuality({ limit: 1 });

      expect(result.success).toBe(false);
      expect(result.error).toBe('GEMINI_API_KEY is not set');
      expect(mockPrisma.article.findMany).not.toHaveBeenCalled();
    } finally {
      process.env.GEMINI_API_KEY = 'test-key';
      resetEnvCache();
    }
  });

  it('一部でも再生成できた回は成功として返す', async () => {
    mockPrisma.article.findMany.mockResolvedValue([
      lowQualityArticle(longContent, 'art-1'),
      lowQualityArticle(longContent, 'art-2'),
    ]);
    mockGenerateSummary
      .mockRejectedValueOnce(new Error('Quality too low'))
      .mockResolvedValueOnce(serviceResult);
    mockCalculateArticleQualityScore.mockReturnValue(72);

    const result = await autoRegenerateLowQuality({ limit: 2 });

    expect(result).toMatchObject({ success: true, succeeded: 1, failed: 1 });
  });

  it('関数自体は共有の prisma クライアントを切断しない', async () => {
    mockPrisma.article.findMany.mockResolvedValue([]);

    await autoRegenerateLowQuality({ limit: 1 });

    expect(mockPrisma.$disconnect).not.toHaveBeenCalled();
  });
});
