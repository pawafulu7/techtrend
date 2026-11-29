/**
 * useInfiniteArticles Hook Tests
 *
 * 記事カードが詳細へのリンクに付ける `returning` は「詳細から戻ってきた」ことを示す
 * UI 用フラグで取得結果には影響しない。これが queryKey / API クエリに混ざると
 * 一覧へ戻るたびに別クエリ扱いになり 1 ページ目から取り直しになる（＝読み込み済みの
 * ページとスクロール位置が失われる）。normalizedFilters 構築時の除外を単一の除外点と
 * しているため、その除外が外れたことを検出できるテストをここに置く。
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactNode } from 'react';
import { useInfiniteArticles } from '@/app/hooks/use-infinite-articles';
import { isSiteGateArticlesError } from '@/lib/articles/articles-fetch-error';
import {
  infiniteArticlesQueryKey,
  normalizeArticleFilters,
  type ArticleFilters,
} from '@/lib/articles/home-articles-query';

// Mock fetch globally
const mockFetch = jest.fn();
global.fetch = mockFetch;

// 一覧を見ているユーザー（前の一覧を残すかどうかの判定に使う）。テストの中で切り替える
let mockSession: { data: { user: { id: string } } | null; isPending: boolean } =
  { data: null, isPending: false };
jest.mock('@/lib/auth/auth-client', () => ({
  authClient: { useSession: () => mockSession },
}));

const PAGE_1_RESPONSE = {
  data: { items: [], total: 1, page: 1, totalPages: 1, limit: 20 },
};

function createTestQueryClient() {
  // gcTime / staleTime / refetchOnMount はフック側の指定を検証対象にするため既定では触らない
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

/** 記事一覧 API（/api/articles, /api/articles/list）への呼び出し URL を抽出 */
function articleListUrls(): string[] {
  return mockFetch.mock.calls
    .map(([url]) => url)
    .filter(
      (url): url is string =>
        typeof url === 'string' && url.startsWith('/api/articles')
    );
}

function infiniteArticlesQueryKeys(queryClient: QueryClient) {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: ['infinite-articles'] })
    .map((query) => query.queryKey);
}

/** マイクロタスク + マクロタスクを 1 巡させ、遅延発火する refetch を取りこぼさない */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('useInfiniteArticles', () => {
  beforeEach(() => {
    // jest.setup.dom.js の clearAllMocks は実装を消さないため、実装もここで固定する
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(PAGE_1_RESPONSE),
    });
  });

  it.each([
    [401, { success: false, error: 'x', code: 'GATE_SESSION_REQUIRED' }, 'サイトに入り直す必要があります。ページを開き直してください'],
    [403, { success: false, error: 'x', code: 'GATE_NOT_ALLOWED' }, 'サイトに入り直す必要があります。ページを開き直してください'],
    [403, { error: 'Forbidden' }, 'Failed to fetch articles: 403'],
    [403, { error: { message: 'サーバーの文言' } }, 'Failed to fetch articles: 403'],
    [401, { error: { message: 'ログインしてください' } }, 'ログインしてください'],
  ] as const)('%d %j のときの失敗の文言', async (status, body, message) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status,
      statusText: '',
      json: () => Promise.resolve(body),
    });
    const queryClient = createTestQueryClient();
    const filters: ArticleFilters = { tags: 'React' };
    const { result } = renderHook(() => useInfiniteArticles(filters), {
      wrapper: createWrapper(queryClient),
    });
    // フックは 1 回だけ 1 秒後に再試行する
    await waitFor(() => expect(result.current.error).toBeTruthy(), { timeout: 5000 });
    expect((result.current.error as Error).message).toContain(message);
  });

  it('サイトの入口に拒否された一覧は、お気に入りの変更イベントで書き換えない（拒否の案内が消えないように）', async () => {
    const queryClient = createTestQueryClient();
    const filters: ArticleFilters = { tags: 'React' };
    const { result } = renderHook(() => useInfiniteArticles(filters), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    mockFetch.mockResolvedValue({
      ok: false,
      status: 403,
      statusText: '',
      json: () =>
        Promise.resolve({ success: false, error: 'x', code: 'GATE_NOT_ALLOWED' }),
    });
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() =>
      expect(isSiteGateArticlesError(result.current.error)).toBe(true)
    );

    // setQueryData は error を消して success にするので、拒否の間は書き換えない
    act(() => {
      window.dispatchEvent(
        new CustomEvent('article-favorite-changed', {
          detail: { articleId: 'a1', isFavorited: true, timestamp: Date.now() },
        })
      );
      window.dispatchEvent(
        new CustomEvent('article-read-status-changed', {
          detail: { articleId: 'a1', isRead: true },
        })
      );
    });
    await flush();
    expect(isSiteGateArticlesError(result.current.error)).toBe(true);
    expect(result.current.isError).toBe(true);
  });

  it('returning の有無で queryKey が同一になる（詳細から戻るたびに1ページ目から取り直す回帰を防ぐ）', async () => {
    // returning が queryKey に混ざると別クエリ扱いになり、読み込み済みページと
    // スクロール位置が失われる。同一 QueryClient 上でキャッシュエントリが
    // 1 つに収まることで「同じクエリ」であることを検証する。
    const queryClient = createTestQueryClient();
    const wrapper = createWrapper(queryClient);

    const { result: withoutReturning } = renderHook(
      () => useInfiniteArticles({ sourceId: 'source-1' }),
      { wrapper }
    );
    await waitFor(() => {
      expect(withoutReturning.current.isSuccess).toBe(true);
    });

    const { result: withReturning } = renderHook(
      () => useInfiniteArticles({ sourceId: 'source-1', returning: 'true' }),
      { wrapper }
    );
    await waitFor(() => {
      expect(withReturning.current.isSuccess).toBe(true);
    });

    const keys = infiniteArticlesQueryKeys(queryClient);
    expect(keys).toHaveLength(1);
    expect(JSON.stringify(keys[0])).not.toContain('returning');
  });

  it('returning が API のリクエストパラメータに含まれない（サーバー側の未知パラメータ/キャッシュ分裂を防ぐ）', async () => {
    // normalizedFilters が searchParams の唯一の供給元なので、除外が外れると
    // queryKey と同時に API クエリ文字列も汚染される。
    renderHook(
      () => useInfiniteArticles({ sourceId: 'source-1', returning: 'true' }),
      { wrapper: createWrapper(createTestQueryClient()) }
    );

    await waitFor(() => {
      expect(articleListUrls()).toHaveLength(1);
    });
    expect(articleListUrls()[0]).toContain('sourceId=source-1');
    expect(articleListUrls()[0]).not.toContain('returning');
  });

  it('returning 付きでマウントしても即座に再取得しない（returning による staleTime/refetchOnMount 分岐撤去の回帰を防ぐ）', async () => {
    // 実際の導線（一覧 → 詳細 → returning 付きで一覧へ戻る）を再現する。
    // 修正前は returning があると staleTime: 0 / refetchOnMount: 'always' になり、
    // 戻るたびに全ページが取り直されていた。
    const queryClient = createTestQueryClient();
    const wrapper = createWrapper(queryClient);

    const { unmount } = renderHook(
      () => useInfiniteArticles({ sourceId: 'source-1' }),
      { wrapper }
    );
    await waitFor(() => {
      expect(articleListUrls()).toHaveLength(1);
    });
    unmount();

    // 詳細から戻ってきた想定: 同じフィルタ + returning
    const { result } = renderHook(
      () => useInfiniteArticles({ sourceId: 'source-1', returning: 'true' }),
      { wrapper }
    );
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    await flush();

    // キャッシュから復元され、追加の fetch は発生しない
    expect(articleListUrls()).toHaveLength(1);
    expect(result.current.isFetching).toBe(false);
  });

  describe('サーバーで先読みした1ページ目（issue #714）', () => {
    const FILTERS = {
      tags: 'React',
      excludeUnprocessed: 'true',
      includeUserData: true,
    };

    function seedServerPage(queryClient: QueryClient) {
      // サーバー（app/components/home/prefetch-home-articles.ts）と同じ関数でキーを作る
      queryClient.setQueryData(
        infiniteArticlesQueryKey(normalizeArticleFilters(FILTERS)),
        {
          pages: [
            {
              data: { items: [], total: 45, page: 1, totalPages: 3, limit: 20 },
              fetchedAt: Date.now(),
              requestedAt: Date.now(),
            },
          ],
          pageParams: [1],
        }
      );
    }

    it('マウントしても1ページ目を取り直さない', async () => {
      const queryClient = createTestQueryClient();
      seedServerPage(queryClient);

      const { result } = renderHook(() => useInfiniteArticles(FILTERS), {
        wrapper: createWrapper(queryClient),
      });

      expect(result.current.isSuccess).toBe(true);
      await flush();
      expect(articleListUrls()).toEqual([]);
      expect(infiniteArticlesQueryKeys(queryClient)).toHaveLength(1);
    });

    it('次のページは、総件数を送らずに取る（総件数はサーバーが数える）', async () => {
      const queryClient = createTestQueryClient();
      seedServerPage(queryClient);

      const { result } = renderHook(() => useInfiniteArticles(FILTERS), {
        wrapper: createWrapper(queryClient),
      });
      expect(result.current.hasNextPage).toBe(true);

      await act(async () => {
        await result.current.fetchNextPage();
      });

      expect(articleListUrls()).toHaveLength(1);
      const url = new URL(articleListUrls()[0], 'http://localhost');
      expect(url.pathname).toBe('/api/articles/list');
      expect(url.searchParams.get('page')).toBe('2');
      // 送った総件数で作った応答が、利用者を区別しない一覧のキャッシュに入らないように、送らない
      expect(url.searchParams.has('total')).toBe(false);
    });

    it('手動更新で総件数が増えたら、続きのページを読める（総件数は送らない）', async () => {
      // 手動更新は全ページを順に取り直し、全部そろってからキャッシュを書き換える。
      // 総件数はサーバーが数えるので、取り直した応答の総件数で続きの有無が決まる
      const queryClient = createTestQueryClient();
      seedServerPage(queryClient);
      let total = 45;
      mockFetch.mockImplementation((url: string) => {
        const page = Number(new URL(url, 'http://localhost').searchParams.get('page'));
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              data: { items: [], total, page, totalPages: Math.ceil(total / 20), limit: 20 },
            }),
        });
      });
      const { result } = renderHook(() => useInfiniteArticles(FILTERS), {
        wrapper: createWrapper(queryClient),
      });
      await act(async () => {
        await result.current.fetchNextPage();
      });

      total = 65;
      mockFetch.mockClear();
      await act(async () => {
        await result.current.refetch();
      });

      const page2 = articleListUrls()
        .map((url) => new URL(url, 'http://localhost'))
        .find((url) => url.searchParams.get('page') === '2');
      expect(page2).toBeDefined();
      expect(page2?.searchParams.has('total')).toBe(false);
      expect(result.current.hasNextPage).toBe(true);
    });
  });

  /**
   * 条件を変えたら、前の条件のクエリを 200ms の debounce の後に消す。消さないと、
   * ブラウザで戻ったときにキャッシュの一覧をそのまま出して取り直さない
   * （refetchOnMount: false）。
   */
  describe('条件を変えたときの前の条件のクエリ（issue #778）', () => {
    const FILTERS_A: ArticleFilters = { tags: 'React', includeUserData: true };
    const FILTERS_B: ArticleFilters = { ...FILTERS_A, sortBy: 'qualityScore' };
    const FILTERS_C: ArticleFilters = { ...FILTERS_A, sortBy: 'bookmarks' };
    const KEY_A = infiniteArticlesQueryKey(normalizeArticleFilters(FILTERS_A));
    const KEY_B = infiniteArticlesQueryKey(normalizeArticleFilters(FILTERS_B));
    const KEY_C = infiniteArticlesQueryKey(normalizeArticleFilters(FILTERS_C));

    /** debounce（200ms）が発火するまで待つ */
    async function waitForDebounce() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
    }

    function renderWithFilters(queryClient: QueryClient) {
      // サーバーで先読みした1ページ目（hydration で入る）を再現する
      queryClient.setQueryData(KEY_A, {
        pages: [
          {
            data: { items: [], total: 1, page: 1, totalPages: 1, limit: 20 },
          },
        ],
        pageParams: [1],
      });
      return renderHook(
        ({ filters }: { filters: ArticleFilters }) =>
          useInfiniteArticles(filters),
        {
          wrapper: createWrapper(queryClient),
          initialProps: { filters: FILTERS_A },
        }
      );
    }

    it('マウントから 200ms 以上たってから変えると、前の条件のクエリを消す', async () => {
      const queryClient = createTestQueryClient();
      const { rerender } = renderWithFilters(queryClient);
      await waitForDebounce();

      rerender({ filters: FILTERS_B });
      await waitForDebounce();

      expect(infiniteArticlesQueryKeys(queryClient)).toEqual([KEY_B]);
    });

    it('マウントの直後（200ms 以内）に変えても、前の条件のクエリを消す', async () => {
      // hydration が遅れると、マウントの直後に並び替えのクリックが届く。
      // 前の条件を debounce の発火で覚えていたため、マウントの分の発火が取り消され、
      // 最初の条件のクエリが残っていた
      const queryClient = createTestQueryClient();
      const { rerender } = renderWithFilters(queryClient);

      rerender({ filters: FILTERS_B });
      await waitForDebounce();

      expect(infiniteArticlesQueryKeys(queryClient)).toEqual([KEY_B]);
    });

    it('200ms 以内に続けて変えても、途中の条件のクエリを消し、戻ったときに取り直す', async () => {
      // 発火のときに前の条件を覚えていたため、途中の条件（B）の分が取り消されて残り、
      // B に戻ったときにキャッシュを出して取り直さなかった
      const queryClient = createTestQueryClient();
      const { rerender } = renderWithFilters(queryClient);
      await waitForDebounce();

      rerender({ filters: FILTERS_B });
      rerender({ filters: FILTERS_C });
      await waitForDebounce();
      expect(infiniteArticlesQueryKeys(queryClient)).toEqual([KEY_C]);

      mockFetch.mockClear();
      rerender({ filters: FILTERS_B });
      await waitFor(() => {
        expect(
          articleListUrls().filter(
            (url) =>
              new URL(url, 'http://localhost').searchParams.get('sortBy') ===
              'qualityScore'
          )
        ).toHaveLength(1);
      });
    });

    it('条件を変えた直後（200ms 以内）にアンマウントしても、前の条件のクエリを消す', async () => {
      // 検索・タグの変更などで一覧が作り直されると、debounce が cleanup で取り消され、
      // 前の条件のクエリが残っていた。同じ QueryClient で戻ると取り直さない
      const queryClient = createTestQueryClient();
      const { rerender, unmount } = renderWithFilters(queryClient);
      await waitForDebounce();

      rerender({ filters: FILTERS_B });
      unmount();
      expect(infiniteArticlesQueryKeys(queryClient)).not.toContainEqual(KEY_A);

      mockFetch.mockClear();
      renderHook(() => useInfiniteArticles(FILTERS_A), {
        wrapper: createWrapper(queryClient),
      });
      await waitFor(() => {
        expect(
          articleListUrls().filter(
            (url) =>
              !new URL(url, 'http://localhost').searchParams.has('sortBy')
          )
        ).toHaveLength(1);
      });
    });

    it('200ms 以内に元の条件へ戻したら、そのクエリは消さない', async () => {
      const queryClient = createTestQueryClient();
      const { rerender } = renderWithFilters(queryClient);
      await waitForDebounce();

      rerender({ filters: FILTERS_B });
      rerender({ filters: FILTERS_A });
      await waitForDebounce();

      expect(infiniteArticlesQueryKeys(queryClient)).toContainEqual(KEY_A);
    });
  });

  it('refetchOnReconnect をフック側で false 指定している（online イベントで全ページが取り直される回帰を防ぐ）', async () => {
    // 未設定だと networkMode !== 'always' により既定 true になり、スリープ復帰や
    // WiFi 再接続で読み込み済み全ページが 1 ページ目から取り直される。
    // グローバル既定ではなくフック側で指定するのは、グローバルに置くと fetch 失敗後の
    // クエリがネットワーク復帰で自動復帰しなくなる副作用が全クエリに及ぶため。
    const queryClient = createTestQueryClient();
    const { result } = renderHook(
      () => useInfiniteArticles({ sourceId: 'source-1' }),
      { wrapper: createWrapper(queryClient) }
    );
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    const [query] = queryClient
      .getQueryCache()
      .findAll({ queryKey: ['infinite-articles'] });
    expect(query).toBeDefined();
    // refetchOnReconnect は observer（フック）の設定で、クエリの設定の型には無い
    expect(query.observers[0].options.refetchOnReconnect).toBe(false);
  });

  /**
   * 全ページの取り直し（ホームの手動更新。issue #707）は、全ページを取り終えてから
   * キャッシュを置き換える。取り直しの途中で成功したお気に入りの変更は、先に取った
   * ページの応答に入っておらず、置き換えで巻き戻っていた。
   */
  describe('取り直しの途中で成功したお気に入りの変更', () => {
    function pageWith(isFavorited: boolean) {
      return {
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: {
              items: [{ id: 'article-a', title: 'A', isFavorited }],
              total: 1,
              page: 1,
              totalPages: 1,
              limit: 20,
            },
          }),
      };
    }

    type HookResult = { current: ReturnType<typeof useInfiniteArticles> };

    function isFavorited(result: HookResult) {
      return result.current.data?.pages[0].data.items[0].isFavorited;
    }

    // TanStack Query は読まれたプロパティの変更でしか再描画を通知しない
    // （query-core の queryObserver.ts の trackedProps）。data を先に読んでおく
    async function waitForInitialPage(result: HookResult) {
      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true);
        expect(isFavorited(result)).toBe(false);
      });
    }

    function dispatchFavorite(isFavorited: boolean, timestamp: number) {
      act(() => {
        window.dispatchEvent(
          new CustomEvent('article-favorite-changed', {
            detail: { articleId: 'article-a', isFavorited, timestamp },
          })
        );
      });
    }

    async function refetchWithDelayedResponse(
      result: HookResult,
      duringRefetch: () => void
    ) {
      let respond: (value: unknown) => void = () => {};
      mockFetch.mockImplementationOnce(
        () => new Promise((resolve) => (respond = resolve))
      );
      let refetching: Promise<unknown> = Promise.resolve();
      act(() => {
        refetching = result.current.refetch();
      });
      // 要求を送った後に、お気に入りの変更が成功する
      await waitFor(() => expect(articleListUrls()).toHaveLength(2));
      duringRefetch();
      // 応答は変更前の状態（未登録）
      await act(async () => {
        respond(pageWith(false));
        await refetching;
      });
      await flush();
    }

    it('要求を送った後に成功した変更は、取り直しの応答で巻き戻らない', async () => {
      mockFetch.mockResolvedValue(pageWith(false));
      const queryClient = createTestQueryClient();
      const { result, unmount } = renderHook(() => useInfiniteArticles({}), {
        wrapper: createWrapper(queryClient),
      });
      await waitForInitialPage(result);

      await refetchWithDelayedResponse(result, () =>
        dispatchFavorite(true, Date.now() + 1)
      );

      expect(isFavorited(result)).toBe(true);

      // キャッシュにも残る（一覧を再マウントしても巻き戻らない）
      unmount();
      const remounted = renderHook(() => useInfiniteArticles({}), {
        wrapper: createWrapper(queryClient),
      });
      expect(isFavorited(remounted.result)).toBe(true);
    });

    it('要求を送る前の変更は、応答（サーバーの状態）を優先する', async () => {
      mockFetch.mockResolvedValue(pageWith(false));
      const queryClient = createTestQueryClient();
      const { result, unmount } = renderHook(() => useInfiniteArticles({}), {
        wrapper: createWrapper(queryClient),
      });
      await waitForInitialPage(result);

      // 要求を送る前に成功した変更（その後、別の画面で取り消されたなど）。
      // 応答はその後のサーバーの状態なので、応答を優先する
      dispatchFavorite(true, Date.now());
      // 通知は setTimeout(0) を経て届く（query-core の notifyManager）
      await waitFor(() => expect(isFavorited(result)).toBe(true));
      await refetchWithDelayedResponse(result, () => {});

      expect(isFavorited(result)).toBe(false);
      unmount();
    });
  });

  describe('条件を変えたときの前の一覧（keepPreviousData。ホーム）', () => {
    const FIRST = { sortBy: 'publishedAt' } as ArticleFilters;
    const SECOND = { sortBy: 'createdAt' } as ArticleFilters;

    async function renderWithFirstList(userId: string | null) {
      mockSession = {
        data: userId ? { user: { id: userId } } : null,
        isPending: false,
      };
      const queryClient = createTestQueryClient();
      const hook = renderHook(
        ({ filters }: { filters: ArticleFilters }) =>
          useInfiniteArticles(filters, { keepPreviousData: true }),
        {
          wrapper: createWrapper(queryClient),
          initialProps: { filters: FIRST },
        }
      );
      await waitFor(() => expect(hook.result.current.data).toBeDefined());
      // 次の条件の取得は返さない（取得中のまま）
      mockFetch.mockImplementation(() => new Promise(() => {}));
      return hook;
    }

    afterEach(() => {
      mockSession = { data: null, isPending: false };
    });

    it('新しい一覧が届くまで前の一覧を返す', async () => {
      const { result, rerender } = await renderWithFirstList('user-1');
      rerender({ filters: SECOND });

      expect(result.current.isPlaceholderData).toBe(true);
      expect(result.current.data).toBeDefined();
    });

    it('ユーザーの判定中（セッションの取り直しなど）は、前の一覧を返さない', async () => {
      const { result, rerender } = await renderWithFirstList('user-1');
      mockSession = { data: null, isPending: true };
      rerender({ filters: SECOND });

      expect(result.current.isPlaceholderData).toBe(false);
      expect(result.current.data).toBeUndefined();
    });

    it('前の一覧を取った後にユーザーが替わったら（サインアウトなど）、前の一覧を返さない', async () => {
      const { result, rerender } = await renderWithFirstList('user-1');
      mockSession = { data: null, isPending: false };
      rerender({ filters: SECOND });

      expect(result.current.isPlaceholderData).toBe(false);
      expect(result.current.data).toBeUndefined();
    });
  });
});
