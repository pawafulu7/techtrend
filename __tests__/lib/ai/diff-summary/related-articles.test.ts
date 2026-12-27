import { prisma } from '@/lib/prisma';
import type { DiffChange } from '@/lib/ai/extraction/extraction-schemas';
import { fetchRelatedArticles } from '@/lib/ai/diff-summary/related-articles';

const findMany = (prisma as unknown as { article: { findMany: jest.Mock } }).article.findMany;

const change = (relatedArticleIds: string[]) => ({ relatedArticleIds }) as DiffChange;

describe('fetchRelatedArticles', () => {
  beforeEach(() => findMany.mockReset());

  it('1 トピックにつき画面に出す 2 件だけを、重複を除いて 1 回で引く', async () => {
    findMany.mockResolvedValue([
      { id: 'a', title: 'A', translatedTitle: null },
      { id: 'b', title: 'B', translatedTitle: '訳した題名' },
    ]);

    const articles = await fetchRelatedArticles([
      change(['a', 'b', 'unused']),
      change(['b', 'gone']),
    ]);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: ['a', 'b', 'gone'] },
      isHidden: false,
    });
    // 引けなかった記事（gone）は入らない
    expect(articles).toEqual({
      a: { id: 'a', title: 'A' },
      b: { id: 'b', title: '訳した題名' },
    });
  });

  it('関連記事の無い分析では DB を引かない', async () => {
    const withoutIds = {} as DiffChange;

    await expect(fetchRelatedArticles([change([]), withoutIds])).resolves.toEqual({});
    expect(findMany).not.toHaveBeenCalled();
  });

  it('題名を引けなければ、例外にせず undefined を返す', async () => {
    findMany.mockRejectedValue(new Error('connection reset'));

    await expect(fetchRelatedArticles([change(['a'])])).resolves.toBeUndefined();
  });
});
