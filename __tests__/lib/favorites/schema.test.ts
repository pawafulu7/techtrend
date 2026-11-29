import { FavoritesResponseSchema } from '@/lib/favorites/schema';

describe('FavoritesResponseSchema', () => {
  const favorite = {
    id: 'a1',
    title: '記事',
    summary: null,
    url: 'https://example.com/a1',
    publishedAt: '2026-01-01T00:00:00.000Z',
    source: { id: 's1', name: 'Source' },
    favoriteId: 'f1',
    favoritedAt: '2026-01-02T00:00:00.000Z',
  };
  const pagination = { page: 1, limit: 20, total: 1, totalPages: 1 };

  // 本文を取れなかった記事は文字数の列が NULL。受け付けないと、お気に入りの一覧の全体が
  // 「データ形式が不正です」になる
  it('本文を取れなかった記事（文字数が null）を受け付ける', () => {
    const parsed = FavoritesResponseSchema.safeParse({
      favorites: [{ ...favorite, contentLength: null }],
      pagination,
    });
    expect(parsed.success).toBe(true);
  });

  it('文字数の欄が無い応答（軽量の取得）を受け付ける', () => {
    const parsed = FavoritesResponseSchema.safeParse({
      favorites: [favorite],
      pagination,
    });
    expect(parsed.success).toBe(true);
  });
});
