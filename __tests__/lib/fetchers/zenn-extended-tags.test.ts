import type { Source } from '@/lib/prisma-exports';
import { ZennExtendedFetcher } from '@/lib/fetchers/zenn-extended';

/**
 * Zenn の記事の URL のスラッグから付ける技術のタグ。スラッグを - で区切った語で照合する
 * （部分一致だと google-drive・category の go に当たる）
 */
describe('ZennExtendedFetcher のスラッグからのタグ', () => {
  const source = {
    id: 'zenn',
    name: 'Zenn',
    type: 'rss',
    url: 'https://zenn.dev/feed',
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as Source;
  const fetcher = new ZennExtendedFetcher(source) as unknown as {
    extractTagsFromUrl(url: string): string[];
  };
  const tags = (slug: string) =>
    fetcher.extractTagsFromUrl(`https://zenn.dev/user/articles/${slug}`);

  it.each([
    ['react-hooks-guide', 'react'],
    ['go-generics', 'go'],
    // 版の数字を続けた語も同じ語として当てる
    ['vue3-guide', 'vue'],
    ['python3-tutorial', 'python'],
    // js を続けて書いた名前と、その後ろの版の数字
    ['nextjs-app-router', 'next'],
    ['nextjs15-upgrade', 'next'],
    ['nodejs-streams', 'node'],
  ])('%s に %s を付ける', (slug, tag) => {
    expect(tags(slug)).toContain(tag);
  });

  it.each([
    ['google-drive-api', 'go'],
    ['category-design', 'go'],
    // gojs は図を描く JavaScript のライブラリで、Go ではない
    ['gojs-diagram', 'go'],
    ['trust-boundary', 'rust'],
  ])('%s に %s を付けない', (slug, tag) => {
    expect(tags(slug)).not.toContain(tag);
  });
});
