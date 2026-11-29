/**
 * useInfiniteFavorites Hook Tests
 *
 * このフックの利用者は app/favorites/_components/favorites-content.tsx のみで、
 * /favorites が未マウントの間はフック内の window イベントリスナー（お気に入り追加・
 * 削除の同期）が一切動かない。そのため「マウント時に取り直す」経路を塞ぐと、
 * 他画面で行った変更が最大 gcTime（30 分）反映されないまま一覧が表示される。
 * ブランチ fix/forced-refetch-on-tab-return で一度この状態を作ってしまったため、
 * 外形（stale 化 → 再マウントで再取得される）をここで固定する。
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactNode } from 'react';
import {
  FavoritesFetchError,
  useInfiniteFavorites,
} from '@/app/hooks/use-infinite-favorites';
import { MAX_PAGE } from '@/lib/pagination/page-params';

const FAVORITES_URL = '/api/favorites';

// Mock fetch globally
const mockFetch = jest.fn();
global.fetch = mockFetch;

const PAGE_1_RESPONSE = {
  favorites: [],
  pagination: { page: 1, limit: 20, total: 0, totalPages: 1 },
};

function createTestQueryClient() {
  // staleTime / gcTime / refetchOn* はフック側の指定を検証対象にするため既定では触らない
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
}

/** お気に入り API への呼び出し URL を抽出 */
function favoritesUrls(): string[] {
  return mockFetch.mock.calls
    .map(([url]) => url)
    .filter(
      (url): url is string =>
        typeof url === 'string' && url.startsWith(FAVORITES_URL)
    );
}

function favoritesQuery(queryClient: QueryClient) {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: ['infinite-favorites'] })[0];
}

/** マイクロタスク + マクロタスクを 1 巡させ、遅延発火する refetch を取りこぼさない */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('useInfiniteFavorites', () => {
  beforeEach(() => {
    // jest.setup.dom.js の clearAllMocks は実装を消さないため、実装もここで固定する
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(PAGE_1_RESPONSE),
    });
  });

  it('refetchOnMount を false にしない（/favorites 未マウント中のお気に入り変更が反映されない回帰を防ぐ）', async () => {
    // 実際の導線を再現する:
    //   /favorites を開く → 離れる → ホームや記事詳細でお気に入りを追加・削除
    //   （app/providers/query-provider.tsx が refetchType: 'none' で stale 化する）
    //   → /favorites へ戻る
    // refetchOnMount: false だと最後の再マウントで取り直されず、追加した記事が
    // 一覧に出ない（削除した記事も残る）状態が gcTime の間続く。
    const queryClient = createTestQueryClient();
    const wrapper = createWrapper(queryClient);

    const { unmount } = renderHook(() => useInfiniteFavorites(), { wrapper });
    await waitFor(() => {
      expect(favoritesUrls()).toHaveLength(1);
    });
    unmount();

    // 未マウント中に他画面でお気に入りが変わった（provider による stale マーク）。
    // 表示中のクエリは再取得しない指定なので、ここでは fetch は起きない。
    act(() => {
      queryClient.invalidateQueries({
        queryKey: ['infinite-favorites'],
        refetchType: 'none',
      });
    });
    await flush();
    expect(favoritesUrls()).toHaveLength(1);

    // /favorites へ戻る（再マウント）
    const { result } = renderHook(() => useInfiniteFavorites(), { wrapper });
    await waitFor(() => {
      expect(favoritesUrls()).toHaveLength(2);
    });
    expect(result.current.isSuccess).toBe(true);

    // 併せて設定そのものも固定する（既定 true のまま = 明示的な false を禁止）
    expect(favoritesQuery(queryClient).options.refetchOnMount).not.toBe(false);
  });

  it('refetchOnReconnect をフック側で false 指定している（online イベントで全ページが取り直される回帰を防ぐ）', async () => {
    // 未設定だと networkMode !== 'always' により既定 true になり、スリープ復帰や
    // WiFi 再接続で読み込み済み全ページが 1 ページ目から取り直される。
    // グローバル既定ではなくフック側で指定するのは、グローバルに置くと fetch 失敗後の
    // クエリがネットワーク復帰で自動復帰しなくなる副作用が全クエリに及ぶため。
    const queryClient = createTestQueryClient();
    const { result } = renderHook(() => useInfiniteFavorites(), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    const query = favoritesQuery(queryClient);
    expect(query).toBeDefined();
    expect(query.options.refetchOnReconnect).toBe(false);
  });

  it('bfcache 復元（pageshow persisted）で再取得しない', async () => {
    // かつて pageshow(persisted) で invalidateQueries({ refetchType: 'active' })
    // していたため、/favorites に戻るたびに読み込み済みの全ページが 1 ページ目から
    // 取り直され、一覧の内容とスクロール位置が失われていた。
    // use-infinite-articles.ts と同じ判断で、この経路は持たない。
    const queryClient = createTestQueryClient();
    const { result } = renderHook(() => useInfiniteFavorites(), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(favoritesUrls()).toHaveLength(1);

    act(() => {
      const event = new Event('pageshow') as PageTransitionEvent;
      Object.defineProperty(event, 'persisted', { value: true });
      window.dispatchEvent(event);
    });
    await flush();

    // 再取得が起きていないこと、stale 化もされていないこと
    expect(favoritesUrls()).toHaveLength(1);
    expect(favoritesQuery(queryClient).state.isInvalidated).toBe(false);
  });
});

describe('useInfiniteFavorites: セッション切れ（401、issue #729）', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'Unauthorized' }),
    });
  });

  it('401 は status を持つエラーにし、自動では再試行しない', async () => {
    const queryClient = createTestQueryClient();
    const { result } = renderHook(() => useInfiniteFavorites(), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(result.current.error).toBeInstanceOf(FavoritesFetchError);
    expect((result.current.error as FavoritesFetchError | null)?.status).toBe(
      401
    );
    expect(result.current.hasFailedSinceMount).toBe(true);
    // フック側の retry は 401 で再試行しない（再試行の待ちは 1 秒）
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });
    expect(favoritesUrls()).toHaveLength(1);
  });

  it('401 の後はお気に入りの変更イベントでの invalidate では取り直さず、手動の refetch では取り直す', async () => {
    const queryClient = createTestQueryClient();
    const { result } = renderHook(() => useInfiniteFavorites(), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });

    // 取り直すと data の無いクエリは error が消え、ログインの案内が一般の失敗表示に変わるため
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ['infinite-favorites'],
        refetchType: 'active',
      });
    });
    await flush();
    expect(favoritesUrls()).toHaveLength(1);

    await act(async () => {
      await result.current.refetch();
    });
    expect(favoritesUrls()).toHaveLength(2);
  });

  it('401 以外の失敗は 1 回だけ自動で再試行する', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ error: 'Internal server error' }),
    });
    const queryClient = createTestQueryClient();
    const { result } = renderHook(() => useInfiniteFavorites(), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(
      () => {
        expect(result.current.isError).toBe(true);
      },
      { timeout: 3000 }
    );
    expect(favoritesUrls()).toHaveLength(2);
    expect((result.current.error as FavoritesFetchError | null)?.status).toBe(
      500
    );
  });

  it('前回の 401 がキャッシュに残っていても、開き直したら取り直す', async () => {
    const queryClient = createTestQueryClient();
    const wrapper = createWrapper(queryClient);
    const { result, unmount } = renderHook(() => useInfiniteFavorites(), {
      wrapper,
    });
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    unmount();
    // 前回の 401 の記録と再マウントが同じミリ秒にならないようにする
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    // ログインし直してから /favorites へ戻る
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(PAGE_1_RESPONSE),
    });
    const { result: remounted } = renderHook(() => useInfiniteFavorites(), {
      wrapper,
    });
    // 開き直した直後は「この画面を開いてからの失敗」ではない（スケルトンを出す）
    expect(remounted.current.hasFailedSinceMount).toBe(false);
    await waitFor(() => {
      expect(remounted.current.isSuccess).toBe(true);
    });
    expect(favoritesUrls()).toHaveLength(2);
  });

  it('続きのページの 401 は再試行せず、その後の解除イベントでも 401 の状態を消さない', async () => {
    const page1 = {
      favorites: [
        {
          id: 'a1',
          title: 'Article',
          summary: null,
          url: 'https://example.com/a1',
          publishedAt: '2026-01-01T00:00:00.000Z',
          source: { id: 's1', name: 'Source' },
          favoriteId: 'f1',
          favoritedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      pagination: { page: 1, limit: 20, total: 21, totalPages: 2 },
    };
    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(page1),
      })
      .mockResolvedValue({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: 'Unauthorized' }),
      });
    const queryClient = createTestQueryClient();
    const { result } = renderHook(() => useInfiniteFavorites(), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => {
      expect(result.current.isFetchNextPageError).toBe(true);
    });
    expect(favoritesUrls()).toHaveLength(2);
    // 2 ページ目に前のページの件数（total）を送らない（API は読まず、毎回数える）
    expect(
      new URL(favoritesUrls()[1], 'http://localhost').searchParams.has('total')
    ).toBe(false);
    expect((result.current.error as FavoritesFetchError | null)?.status).toBe(
      401
    );

    // 遅れて届いた解除の完了イベント。setQueryData は error を消すので、401 の間は書き換えない
    act(() => {
      window.dispatchEvent(
        new CustomEvent('article-favorite-changed', {
          detail: { articleId: 'a1', isFavorited: false },
        })
      );
    });
    await flush();
    expect((result.current.error as FavoritesFetchError | null)?.status).toBe(
      401
    );
    expect(favoritesUrls()).toHaveLength(2);
  });

  it('続きのページがサイトの入口の 403 になったら、その後の解除イベントでも状態を消さない', async () => {
    const page1 = {
      favorites: [
        {
          id: 'a1',
          title: 'Article',
          summary: null,
          url: 'https://example.com/a1',
          publishedAt: '2026-01-01T00:00:00.000Z',
          source: { id: 's1', name: 'Source' },
          favoriteId: 'f1',
          favoritedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      pagination: { page: 1, limit: 20, total: 21, totalPages: 2 },
    };
    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(page1),
      })
      .mockResolvedValue({
        ok: false,
        status: 403,
        json: () =>
          Promise.resolve({ success: false, error: 'Site access revoked', code: 'GATE_NOT_ALLOWED' }),
      });
    const queryClient = createTestQueryClient();
    const { result } = renderHook(() => useInfiniteFavorites(), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    await act(async () => {
      await result.current.fetchNextPage();
    });
    // 入口の拒否は取り直しても同じなので、再試行しない
    await waitFor(() => {
      expect(result.current.isFetchNextPageError).toBe(true);
    });
    expect(favoritesUrls()).toHaveLength(2);
    expect((result.current.error as FavoritesFetchError | null)?.siteGate).toBe(true);

    // 遅れて届いた解除の完了イベント。setQueryData は error を消すので、入口の拒否の間は書き換えない
    act(() => {
      window.dispatchEvent(
        new CustomEvent('article-favorite-changed', {
          detail: { articleId: 'a1', isFavorited: false },
        })
      );
    });
    await flush();
    expect((result.current.error as FavoritesFetchError | null)?.siteGate).toBe(true);
  });
});

describe('useInfiniteFavorites の次のページ', () => {
  afterEach(() => {
    mockFetch.mockReset();
  });

  // API は page を MAX_PAGE で切るので、その先を求めると同じページが返り続ける
  it('総ページ数が上限を超えても、上限のページの先は取りに行かない', async () => {
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          favorites: [],
          pagination: {
            page: MAX_PAGE,
            limit: 20,
            total: MAX_PAGE * 40,
            totalPages: MAX_PAGE * 2,
          },
        }),
    });
    const { result } = renderHook(() => useInfiniteFavorites(), {
      wrapper: createWrapper(createTestQueryClient()),
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.hasNextPage).toBe(false);
  });
});
