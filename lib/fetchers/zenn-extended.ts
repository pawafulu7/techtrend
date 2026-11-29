import { Source } from '@/lib/prisma-exports';
import Parser from 'rss-parser';
import { fetchFeedXml } from './fetch-feed';
import { BaseFetcher } from './base';
import { FetchResult } from '@/types/fetchers';
import { CreateArticleInput } from '@/types';
import { parseRSSDate } from '@/lib/utils/date';
import { isUrlFromDomain } from '@/lib/utils/url/url-validator';
import { generateZennThumbnail } from '@/lib/fetchers/zenn-thumbnail';
import type { ContentEnricherFactory } from '../enrichers';
import logger from '@/lib/logger';

interface ZennRSSItem {
  title?: string;
  link?: string;
  creator?: string;
  pubDate?: string;
  enclosure?: {
    url?: string;
    type?: string;
  };
  content?: string;
  contentSnippet?: string;
  guid?: string;
  isoDate?: string;
}

/** スラッグで js を続けて書く名前がある語（nextjs・nodejs・reactjs・vuejs） */
const JS_SUFFIXED_KEYWORDS = new Set(['react', 'vue', 'next', 'node']);

export class ZennExtendedFetcher extends BaseFetcher {
  private parser: Parser<unknown, ZennRSSItem>;

  constructor(source: Source) {
    super(source);
    this.parser = new Parser();
  }

  async fetch(): Promise<FetchResult> {
    const articles: CreateArticleInput[] = [];
    const errors: Error[] = [];
    const seenUrls = new Set<string>();

    // ContentEnricherFactoryのインスタンス作成
    const { ContentEnricherFactory } = await import('../enrichers');
    const enricherFactory = new ContentEnricherFactory();

    // 複数のトピックから取得
    const topics = [
      'javascript',
      'typescript',
      'react',
      'nextjs',
      'python',
      'go',
      'rust',
      'aws',
      'docker',
      'kubernetes',
    ];

    // まずメインフィードから取得
    try {
      const mainFeed = await this.retry(async () =>
        this.parser.parseString(await fetchFeedXml(this.source.url))
      );
      for (const item of mainFeed.items || []) {
        if (item.title && item.link && !seenUrls.has(item.link)) {
          seenUrls.add(item.link);
          const article = await this.createArticleWithEnrichment(
            item,
            enricherFactory
          );
          articles.push(article);
        }
      }
    } catch (_error) {
      errors.push(
        new Error(
          `メインフィード取得エラー: ${_error instanceof Error ? _error.message : String(_error)}`
        )
      );
    }

    // 各トピックから追加取得
    for (const topic of topics) {
      if (articles.length >= 30) break; // 30件に達したら終了

      try {
        const topicUrl = `https://zenn.dev/topics/${topic}/feed?order=daily`;
        const feed = await this.retry(async () =>
          this.parser.parseString(await fetchFeedXml(topicUrl))
        );

        for (const item of (feed.items || []).slice(0, 5)) {
          // 各トピックから最大5件
          if (item.title && item.link && !seenUrls.has(item.link)) {
            seenUrls.add(item.link);
            const article = await this.createArticleWithEnrichment(
              item,
              enricherFactory
            );
            articles.push(article);

            if (articles.length >= 30) break;
          }
        }

        // レート制限対策
        await new Promise((resolve) => setTimeout(resolve, 300));
      } catch (_error) {
        // 個別トピックのエラーは警告レベル
      }
    }

    return { articles: articles.slice(0, 30), errors };
  }

  private async createArticleWithEnrichment(
    item: ZennRSSItem,
    enricherFactory: ContentEnricherFactory
  ): Promise<CreateArticleInput> {
    // 基本的な記事データを作成
    const article = this.createArticle(item);

    // エンリッチメント処理
    if (item.link && enricherFactory) {
      const enricher = enricherFactory.getEnricher(item.link, this.source.id);
      if (enricher) {
        try {
          const currentContent = article.content || '';
          const enrichedData = await enricher.enrich(item.link);

          if (enrichedData) {
            if (
              enrichedData.content &&
              enrichedData.content.length > currentContent.length
            ) {
              article.content = enrichedData.content;
            }
            if (enrichedData.thumbnail && !article.thumbnail) {
              article.thumbnail = enrichedData.thumbnail;
            }
          }
        } catch (_error) {
          logger.error(
            { err: _error, url: article.url },
            '[Zenn] Enrichment failed'
          );
        }
      }
    }

    return article;
  }

  private createArticle(item: ZennRSSItem): CreateArticleInput {
    const article: CreateArticleInput = {
      title: this.sanitizeText(item.title || ''),
      url: this.normalizeUrl(item.link || ''),
      summary: undefined, // 要約は後で日本語で生成
      content: item.content || item.contentSnippet || undefined,
      publishedAt: item.isoDate
        ? new Date(item.isoDate)
        : item.pubDate
          ? parseRSSDate(item.pubDate)
          : new Date(),
      sourceId: this.source.id,
      tagNames: this.extractTagsFromUrl(item.link),
    };

    // Use enclosure URL as thumbnail if available
    if (item.enclosure?.url) {
      article.thumbnail = item.enclosure.url;
    }

    // Fallback: generate Cloudinary OGP thumbnail from Zenn article URL
    if (!article.thumbnail && item.link) {
      article.thumbnail = generateZennThumbnail(item.link, item.title);
    }

    return article;
  }

  private extractTagsFromUrl(url?: string): string[] {
    if (!url) return [];

    const tags: string[] = [];

    // Zenn URLs often contain article type information
    // Note: 'article' tag is not added as it's redundant (all items are articles)
    // First validate it's a Zenn URL, then check the path
    if (isUrlFromDomain(url, 'zenn.dev')) {
      if (url.includes('/books/')) {
        tags.push('book');
      } else if (url.includes('/scraps/')) {
        tags.push('scrap');
      }
    }

    // Try to extract topic from URL slug
    const match = url.match(/\/(?:articles|books|scraps)\/([a-z0-9-]+)/);
    if (match && match[1]) {
      // Extract potential topics from slug
      const slug = match[1];

      // Common tech keywords
      const techKeywords = [
        'react',
        'vue',
        'next',
        'node',
        'typescript',
        'javascript',
        'python',
        'go',
        'rust',
        'docker',
        'aws',
        'gcp',
        'azure',
      ];

      // - で区切った語で照合する（部分一致だと google-drive・category の go に当たる）。
      // vue3・python3 のように版の数字を続けた語と、nextjs・nodejs・vuejs のように js を続けた語も当てる。
      // js を続けるのは、その書き方の名前がある語だけ（gojs は図を描く JavaScript のライブラリで、Go ではない）
      const slugWords = slug.split('-');
      for (const keyword of techKeywords) {
        const jsSuffix = JS_SUFFIXED_KEYWORDS.has(keyword) ? '(?:js)?' : '';
        const pattern = new RegExp(`^${keyword}${jsSuffix}\\d*$`);
        if (slugWords.some((word) => pattern.test(word))) {
          tags.push(keyword);
        }
      }
    }

    return tags;
  }
}
