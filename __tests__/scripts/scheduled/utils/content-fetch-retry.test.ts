/**
 * 本文の無い記事を、フィードから外れた後に取り直す処理（scripts/scheduled/utils/content-fetch-retry.ts）
 */
import { prisma } from '@/lib/prisma';
import { SkipReason } from '@/lib/prisma-exports';
import type { IContentEnricher } from '@/lib/enrichers';
import { recordFetchOutcome } from '@/lib/utils/url/fetch-trace';
import { logEnrichmentFailure } from '@/scripts/scheduled/utils/enrichment-failure';
import {
  CONTENT_FETCH_RETRY_ORDER_BY,
  HOST_FAILURE_LIMIT,
  HostThrottle,
  MAX_CONTENT_FETCH_RETRIES,
  MAX_FETCHES_PER_HOST_PER_RUN,
  RETRY_INTERVAL_DAYS,
  contentFetchRetryWhere,
  hostOf,
  isHostLevelFailure,
  retryContentFetch,
  siteResolver,
  type ContentFetchRetryArticle,
} from '@/scripts/scheduled/utils/content-fetch-retry';

jest.mock('@/scripts/scheduled/utils/enrichment-failure', () => ({
  ...jest.requireActual('@/scripts/scheduled/utils/enrichment-failure'),
  logEnrichmentFailure: jest.fn(),
}));

// @/lib/prisma は jest.config の moduleNameMapper で共有の prismaMock に置き換わる
const mockUpdateMany = (prisma as unknown as { article: { updateMany: jest.Mock } })
  .article.updateMany;
const mockLog = logEnrichmentFailure as jest.MockedFunction<typeof logEnrichmentFailure>;

const NOW = new Date('2026-12-13T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const LONG_CONTENT = '本文'.repeat(400);
const HOST = 'blog.example.com';

function article(overrides: Partial<ContentFetchRetryArticle> = {}): ContentFetchRetryArticle {
  return {
    id: 'a1',
    url: `https://${HOST}/entry/1`,
    sourceId: 'src',
    thumbnail: null,
    skipReason: SkipReason.CONTENT_FETCH_FAILED,
    contentLength: null,
    contentUpdatedAt: null,
    contentFetchRetries: 1,
    contentFetchRetriedAt: new Date('2026-12-01T00:00:00.000Z'),
    source: { name: 'Hacker News' },
    ...overrides,
  };
}

function fakeEnricher(enrich: IContentEnricher['enrich']): IContentEnricher {
  return { canHandle: () => true, enrich };
}

/** 指定の状態コードを返して本文を返さない enricher */
function failingEnricher(status: number): IContentEnricher {
  return fakeEnricher(async () => {
    recordFetchOutcome({ kind: 'response', status, challenge: false });
    return null;
  });
}

function deps(enricher: IContentEnricher | null) {
  return { getEnricher: jest.fn(() => enricher), now: () => NOW, onFetchStart: jest.fn() };
}

/** updateMany に渡した引数（n 回目） */
function updateArgs(call = 0): { where: Record<string, unknown>; data: Record<string, unknown> } {
  return mockUpdateMany.mock.calls[call][0];
}

beforeEach(() => {
  mockUpdateMany.mockReset();
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockLog.mockReset();
});

describe('contentFetchRetryWhere', () => {
  const where = contentFetchRetryWhere(NOW);
  const schedule = (where.AND as Array<{ OR?: unknown[] }>)[3].OR as Array<Record<string, unknown>>;

  it('要約も本文も無く、取得失敗か印の無い記事だけを対象にする', () => {
    expect((where.AND as unknown[]).slice(0, 3)).toEqual([
      { OR: [{ summary: null }, { summary: '' }] },
      { OR: [{ contentLength: null }, { contentLength: 0 }] },
      { OR: [{ skipReason: null }, { skipReason: SkipReason.CONTENT_FETCH_FAILED }] },
    ]);
  });

  it('0 回目は取り込みから、以後は前回の取り直しから、回数ごとの間隔を空ける', () => {
    expect(schedule).toEqual([
      { contentFetchRetries: 0, createdAt: { lt: new Date(NOW.getTime() - 1 * DAY_MS) } },
      { contentFetchRetries: 1, contentFetchRetriedAt: { lt: new Date(NOW.getTime() - 3 * DAY_MS) } },
      { contentFetchRetries: 2, contentFetchRetriedAt: { lt: new Date(NOW.getTime() - 7 * DAY_MS) } },
      { contentFetchRetries: 3, contentFetchRetriedAt: { lt: new Date(NOW.getTime() - 14 * DAY_MS) } },
    ]);
  });

  it('上限の回数に届いた記事は、どの条件にも入らない', () => {
    expect(MAX_CONTENT_FETCH_RETRIES).toBe(RETRY_INTERVAL_DAYS.length);
    expect(schedule.map((s) => s.contentFetchRetries)).not.toContain(MAX_CONTENT_FETCH_RETRIES);
  });

  it('期限の来た 2 回目以降を、溜まった 0 回目より先に取り直す', () => {
    expect(CONTENT_FETCH_RETRY_ORDER_BY[0]).toEqual({ contentFetchRetries: 'desc' });
  });
});

describe('hostOf', () => {
  it('www. を外したホストを返す', () => {
    expect(hostOf(article({ url: 'https://www.example.com/a' }))).toBe('example.com');
  });

  it('読めない URL は記事ごとに分ける', () => {
    expect(hostOf(article({ id: 'x', url: 'not a url' }))).toBe('invalid:x');
  });
});

describe('isHostLevelFailure', () => {
  it.each([
    [{ errorCode: 'HTTP_403', status: 403 }, true],
    [{ errorCode: 'HTTP_429', status: 429 }, true],
    [{ errorCode: 'HTTP_503', status: 503 }, true],
    [{ errorCode: 'TIMEOUT' }, true],
    [{ errorCode: 'NETWORK', detail: 'UND_ERR_SOCKET' }, true],
    [{ errorCode: 'HTTP_404', status: 404 }, false],
    [{ errorCode: 'THIN', detail: '120文字' }, false],
    [{ errorCode: 'NO_CONTENT', status: 200 }, false],
    [{ errorCode: 'NO_CONTENT', status: 200, detail: 'challenge' }, true],
    [{ errorCode: 'TOO_LARGE' }, false],
  ] as const)('%j → %s', (failure, expected) => {
    expect(isHostLevelFailure(failure)).toBe(expected);
  });
});

describe('HostThrottle', () => {
  it(`ホスト側の理由で続けて ${HOST_FAILURE_LIMIT} 回断られたら見送る（間に成功があれば数え直す）`, () => {
    const throttle = new HostThrottle();
    throttle.recordFetch(HOST, true);
    throttle.recordFetch(HOST, true);
    throttle.recordFetch(HOST, false);
    throttle.recordFetch(HOST, true);
    throttle.recordFetch(HOST, true);
    expect(throttle.shouldDefer(HOST)).toBe(false);
    throttle.recordFetch(HOST, true);
    expect(throttle.shouldDefer(HOST)).toBe(true);
    expect(throttle.shouldDefer('other.example.com')).toBe(false);
  });

  it(`1 回の実行で同じホストに ${MAX_FETCHES_PER_HOST_PER_RUN} 件取りに行ったら見送る`, () => {
    const throttle = new HostThrottle();
    for (let i = 0; i < MAX_FETCHES_PER_HOST_PER_RUN; i++) throttle.recordFetch(HOST, false);
    expect(throttle.shouldDefer(HOST)).toBe(true);
  });
});

describe('retryContentFetch', () => {
  it('本文を取れたら保存し、要約まわりを戻して回数を進める（読んだときの状態を条件にする）', async () => {
    const enricher = fakeEnricher(async () => ({
      content: LONG_CONTENT,
      thumbnail: `https://${HOST}/og.png`,
    }));
    const target = article();

    const d = deps(enricher);

    const result = await retryContentFetch(target, new HostThrottle(), d);

    expect(result).toBe('recovered');
    expect(d.onFetchStart).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(updateArgs().where).toEqual({
      id: 'a1',
      sourceId: 'src',
      skipReason: SkipReason.CONTENT_FETCH_FAILED,
      contentFetchRetries: 1,
      contentFetchRetriedAt: target.contentFetchRetriedAt,
      AND: [
        { contentLength: null, contentUpdatedAt: null },
        { OR: [{ summary: null }, { summary: '' }] },
      ],
    });
    expect(updateArgs().data).toMatchObject({
      content: LONG_CONTENT,
      thumbnail: `https://${HOST}/og.png`,
      contentUpdatedAt: NOW,
      skipReason: null,
      summaryError: null,
      summary: null,
      contentFetchRetries: { increment: 1 },
      contentFetchRetriedAt: NOW,
    });
    expect(mockLog).not.toHaveBeenCalled();
  });

  it('http(s) でないサムネイルは使わず、元のサムネイルを残す', async () => {
    const enricher = fakeEnricher(async () => ({
      content: LONG_CONTENT,
      thumbnail: 'javascript:alert(1)',
    }));

    await retryContentFetch(
      article({ thumbnail: `https://${HOST}/old.png` }),
      new HostThrottle(),
      deps(enricher)
    );

    expect(updateArgs().data.thumbnail).toBe(`https://${HOST}/old.png`);
  });

  it('短い本文しか取れなければ失敗として回数を進め、理由を残す（ホストは止めない）', async () => {
    const enricher = fakeEnricher(async () => {
      recordFetchOutcome({ kind: 'response', status: 200, challenge: false });
      return { content: '短い本文', thumbnail: null };
    });
    const throttle = new HostThrottle();

    const result = await retryContentFetch(article(), throttle, deps(enricher));

    expect(result).toBe('failed');
    // 理由は回数と同じ書き込みで残す
    expect(updateArgs().data).toEqual({
      summaryError: expect.stringMatching(/^本文の取得に失敗: THIN/),
      contentFetchRetries: { increment: 1 },
      contentFetchRetriedAt: NOW,
    });
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'retry',
        failure: expect.objectContaining({ errorCode: 'THIN' }),
      })
    );
    for (let i = 0; i < HOST_FAILURE_LIMIT; i++) {
      await retryContentFetch(article(), throttle, deps(enricher));
    }
    expect(throttle.shouldDefer(HOST)).toBe(false);
  });

  it('印の無い古い記事が取れなかったら、取得失敗の印を付ける', async () => {
    await retryContentFetch(article({ skipReason: null }), new HostThrottle(), deps(failingEnricher(403)));

    expect(updateArgs().data).toMatchObject({ skipReason: SkipReason.CONTENT_FETCH_FAILED });
  });

  it('ホスト側の理由で続けて断られたら、そのホストの次の記事は取りに行かず、何も書かない', async () => {
    const throttle = new HostThrottle();
    for (let i = 0; i < HOST_FAILURE_LIMIT; i++) {
      await retryContentFetch(article({ id: `a${i}` }), throttle, deps(failingEnricher(403)));
    }
    mockUpdateMany.mockClear();
    const enrich = jest.fn();

    const d = deps(fakeEnricher(enrich));

    const result = await retryContentFetch(article({ id: 'next' }), throttle, d);

    expect(result).toBe('host_deferred');
    expect(d.onFetchStart).not.toHaveBeenCalled();
    expect(enrich).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['本文を上書きしないソース', article({ source: { name: 'Hugging Face Papers' } }), fakeEnricher(jest.fn())],
    ['担当の enricher が無い', article(), null],
  ])('%sは取りに行かず、回数を上限にして対象から外す', async (_label, target, enricher) => {
    const d = deps(enricher);

    const result = await retryContentFetch(target, new HostThrottle(), d);

    expect(result).toBe('unsupported');
    expect(d.onFetchStart).not.toHaveBeenCalled();
    expect(updateArgs().data).toMatchObject({
      contentFetchRetries: MAX_CONTENT_FETCH_RETRIES,
      contentFetchRetriedAt: NOW,
    });
    if (enricher) expect(enricher.enrich).not.toHaveBeenCalled();
  });

  it('印の無い動画は取りに行かず、VIDEO の印を付けて対象から外す', async () => {
    const enrich = jest.fn();

    const result = await retryContentFetch(
      article({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', skipReason: null }),
      new HostThrottle(),
      deps(fakeEnricher(enrich))
    );

    expect(result).toBe('unsupported');
    expect(enrich).not.toHaveBeenCalled();
    expect(updateArgs().data).toMatchObject({
      skipReason: SkipReason.VIDEO,
      contentFetchRetries: MAX_CONTENT_FETCH_RETRIES,
    });
  });

  it('取りに行った後に別の処理が記事を書き換えていたら、conflict を返す（取りに行ったことは知らせる）', async () => {
    mockUpdateMany.mockResolvedValue({ count: 0 });
    const d = deps(failingEnricher(403));

    const result = await retryContentFetch(article(), new HostThrottle(), d);

    expect(result).toBe('conflict');
    expect(d.onFetchStart).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
  });

  it('取りに行った後の書き込みが例外で失敗しても、取りに行ったことは先に知らせてある', async () => {
    mockUpdateMany.mockRejectedValue(new Error('db down'));
    const d = deps(failingEnricher(403));

    await expect(retryContentFetch(article(), new HostThrottle(), d)).rejects.toThrow('db down');

    expect(d.onFetchStart).toHaveBeenCalledTimes(1);
  });

  it('本文を取れても、別の処理が先に書き換えていたら conflict を返す', async () => {
    mockUpdateMany.mockResolvedValue({ count: 0 });
    const enricher = fakeEnricher(async () => ({ content: LONG_CONTENT, thumbnail: null }));

    const result = await retryContentFetch(article(), new HostThrottle(), deps(enricher));

    expect(result).toBe('conflict');
  });
});

describe('siteResolver', () => {
  /** 並べた記事それぞれのサイト */
  const sitesOf = (...articles: ContentFetchRetryArticle[]) =>
    articles.map(siteResolver(articles));

  it.each([
    ['https://example.com/a', 'example.com'],
    ['https://one.blog.example.com/a', 'example.com'],
    ['https://two.example.co.jp/a', 'co.jp'],
    ['https://localhost/a', 'localhost'],
  ])('%s は %s にまとめる', (url, site) => {
    expect(sitesOf(article({ url }))).toEqual([site]);
  });

  it('はてなブログは、独自ドメインの記事も 1 つのサイトとして扱う', () => {
    const sites = sitesOf(
      article({ url: 'https://one.hatenablog.com/entry/1' }),
      article({ url: 'https://two.hatenablog.jp/entry/1' }),
      article({ url: 'https://tech.nri-net.com/entry/1' }),
      article({ url: 'https://unlisted.example.org/entry/1', sourceId: 'hatena_blog_dev' })
    );

    expect(new Set(sites).size).toBe(1);
  });

  it('はてなブログの独自ドメインの記事は、別のソースから来ていても同じサイトとして扱う', () => {
    const url = (n: number) => `https://unlisted.example.org/entry/${n}`;
    const [other, hatena, elsewhere] = sitesOf(
      article({ url: url(1) }),
      article({ url: url(2), sourceId: 'hatena_blog_dev' }),
      article({ url: 'https://www.example.org/' })
    );

    expect(other).toBe(hatena);
    expect(elsewhere).toBe('example.org');
  });

  it('URL を読めない記事は、記事ごとに別のサイトとして扱う', () => {
    const [a, b] = sitesOf(
      article({ id: 'a1', url: 'not a url' }),
      article({ id: 'a2', url: 'not a url' })
    );
    expect(a).not.toBe(b);
  });
});
