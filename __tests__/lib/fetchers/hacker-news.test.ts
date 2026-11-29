import { HackerNewsFetcher } from '@/lib/fetchers/hacker-news';
import { Source } from '@/lib/prisma-exports';

describe('HackerNewsFetcher', () => {
  let fetcher: HackerNewsFetcher;

  beforeEach(() => {
    // モックSourceオブジェクトを使用（データベース接続不要）
    const mockSource: Source = {
      id: 'hacker_news_test',
      name: 'Hacker News',
      type: 'rss',
      url: 'https://news.ycombinator.com/rss',
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    fetcher = new HackerNewsFetcher(mockSource);
  });

  describe('generateHackerNewsTags', () => {
    it('should not include source-based tags', () => {
      const tags = (fetcher as any).generateHackerNewsTags(
        'Test Article about JavaScript',
        'https://example.com'
      );

      // ソースベースタグが含まれていないこ とを確認
      expect(tags).not.toContain('Hacker News');
      expect(tags).not.toContain('Tech News');
    });

    it('should not include overly generic tags', () => {
      const tags = (fetcher as any).generateHackerNewsTags(
        'Test Article about React',
        'https://example.com'
      );

      // 一般的すぎるタグが含まれていないことを確認
      expect(tags).not.toContain('Technology');
      expect(tags).not.toContain('Programming');
    });

    it('should include content-based tags', () => {
      const tags = (fetcher as any).generateHackerNewsTags(
        'Building a React App with JavaScript and TypeScript',
        'https://github.com/example/repo'
      );

      // コンテンツベースのタグが含まれていることを確認
      expect(tags).toContain('JavaScript');
      expect(tags).toContain('TypeScript');
      expect(tags).toContain('React');
      expect(tags).toContain('GitHub');
      expect(tags).toContain('Open Source');
    });

    it('should include URL-based tags for GitHub', () => {
      const tags = (fetcher as any).generateHackerNewsTags(
        'Test Article',
        'https://github.com/facebook/react'
      );

      // URLベースのタグが含まれていることを確認
      expect(tags).toContain('GitHub');
      expect(tags).toContain('Open Source');
    });

    it('should include URL-based tags for arXiv', () => {
      const tags = (fetcher as any).generateHackerNewsTags(
        'Test Article',
        'https://arxiv.org/abs/2301.00001'
      );

      // URLベースのタグが含まれていることを確認
      expect(tags).toContain('Research');
      expect(tags).toContain('Academic');
    });

    it('should include title-based technology tags', () => {
      const tags = (fetcher as any).generateHackerNewsTags(
        'New AI model beats benchmarks with Machine Learning',
        'https://example.com'
      );

      // タイトルベースのタグが含まれていることを確認
      expect(tags).toContain('AI');
      expect(tags).toContain('Machine Learning');
    });

    // 開発 DB の Hacker News の Go タグの多くは、Algorithm・Google などの部分一致だけで付いていた
    it.each([
      [
        'A Deterministic Subexponential-Time Algorithm for the Discrete Logarithm Problem',
        'Go',
      ],
      ['Google will show solo Android developers phone numbers', 'Go'],
      ['Hard Drive pricing has gotten bad', 'Go'],
      ['Email is still broken, and here is why', 'AI'],
      ['Why I said no to the offer', 'AI'],
      ['HTML forms are underrated', 'Machine Learning'],
      ['Zero trust networking in practice', 'Rust'],
      ['A chain reaction in the supply chain', 'React'],
      ['New privacy laws take effect', 'Cloud'],
      ['Cryptography for beginners', 'Blockchain'],
      // 小文字の語には複数形の s を許さない（reacts は「反応する」）
      ['I built a light that reacts to radio waves', 'React'],
      ['Parsing JSON at gigabytes per second', 'JavaScript'],
    ])(
      '題の一部に含まれるだけの語ではタグを付けない: %s（%s）',
      (title, tag) => {
        const tags = (fetcher as any).generateHackerNewsTags(
          title,
          'https://example.com'
        );
        expect(tags).not.toContain(tag);
      }
    );

    it.each([
      ['Go 1.24 is released', 'Go'],
      ['Writing a compiler in Go', 'Go'],
      ['OpenAI releases a new model', 'AI'],
      ['AI-powered code review at scale', 'AI'],
      ['Rust 1.80 released', 'Rust'],
      ['Server components in React 20', 'React'],
      ['Debugging a Node.js memory leak', 'JavaScript'],
      ['AWS outage postmortem', 'Cloud'],
      ['Scaling PostgreSQL to millions of rows', 'Database'],
      // 以前の部分一致で付いていた AI のタグを落とさない（GenAI・複数形の AIs）
      ['GenAI Image Editing Showdown', 'AI'],
      ['We let AIs run radio stations', 'AI'],
      // AI・GenAI・ML は大文字小文字を問わない（Claude.ai のような小文字の名前）
      ['Claude.ai unavailable and elevated errors on the API', 'AI'],
      ['Genai tools for designers', 'AI'],
      ['2 years of ml vs 1 month of prompting', 'Machine Learning'],
      // 続けて書いた名前（ReactJS・VueJS）と、js で終わるライブラリの名前
      ['ReactJS performance guide', 'React'],
      ['VueJS 4 is out', 'Vue'],
      ['LittleJS: a tiny game engine', 'JavaScript'],
    ])('語として含むときはタグを付ける: %s（%s）', (title, tag) => {
      const tags = (fetcher as any).generateHackerNewsTags(
        title,
        'https://example.com'
      );
      expect(tags).toContain(tag);
    });

    it('should handle articles with no matching tags', () => {
      const tags = (fetcher as any).generateHackerNewsTags(
        'Some random article',
        'https://example.com'
      );

      // 空の配列ではないことを確認（最低限のタグはない）
      expect(Array.isArray(tags)).toBe(true);
      // ソースベースタグは含まれていないことを確認
      expect(tags).not.toContain('Hacker News');
      expect(tags).not.toContain('Tech News');
      expect(tags).not.toContain('Technology');
      expect(tags).not.toContain('Programming');
    });
  });
});
