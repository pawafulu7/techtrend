import { BaseFetcher } from './base';
import { CreateArticleInput, FetchResult } from '@/types';
import { Source } from '@/lib/prisma-exports';
import Parser from 'rss-parser';
import { fetchFeedXml } from './fetch-feed';
import { parseRSSDate } from '@/lib/utils/date';
import { extractContent } from '@/lib/fetchers/content-extractor';
import { ContentEnricherFactory } from '@/lib/enrichers';
import { normalizeTagInput } from '@/lib/tags/tag-input-normalizer';
import logger from '@/lib/logger';
import { hasWord, hasWordEndingWith } from './keyword-match';

interface MozillaHacksItem {
  title?: string;
  link?: string;
  pubDate?: string;
  isoDate?: string;
  categories?: string[];
  content?: string;
  contentSnippet?: string;
  guid?: string;
  creator?: string;
}

export class MozillaHacksFetcher extends BaseFetcher {
  private parser: Parser<unknown, MozillaHacksItem>;
  private rssUrl = 'https://hacks.mozilla.org/feed/';

  constructor(source: Source) {
    super(source);
    this.parser = new Parser({
      customFields: {
        item: [
          ['content:encoded', 'contentEncoded'],
          ['dc:creator', 'creator'],
        ],
      },
    });
  }

  async fetch(): Promise<FetchResult> {
    const articles: CreateArticleInput[] = [];
    const errors: Error[] = [];

    // 30日前の日付を計算
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    // 現在日時を取得（未来日付フィルタ用）
    const now = new Date();

    try {
      const feed = await this.retry(async () =>
        this.parser.parseString(await fetchFeedXml(this.rssUrl))
      );

      if (!feed.items || feed.items.length === 0) {
        return { articles, errors };
      }

      // ContentEnricherFactoryのインスタンス作成
      const enricherFactory = new ContentEnricherFactory();

      for (const item of feed.items) {
        try {
          if (!item.title || !item.link) continue;

          const publishedAt = item.isoDate
            ? new Date(item.isoDate)
            : item.pubDate
              ? parseRSSDate(item.pubDate)
              : new Date();

          // 30日以内かつ未来でない記事のみ処理
          if (publishedAt < thirtyDaysAgo || publishedAt > now) {
            continue;
          }

          // コンテンツの取得
          let content = extractContent(
            item as unknown as Record<string, unknown>
          );
          let thumbnail: string | undefined;

          // コンテンツエンリッチメント（2000文字未満の場合のみ実行）
          if (content && content.length < 2000) {
            const enricher = enricherFactory.getEnricher(
              item.link,
              this.source.id
            );
            if (enricher) {
              try {
                const enrichedData = await enricher.enrich(item.link);
                if (enrichedData) {
                  if (
                    enrichedData.content &&
                    enrichedData.content.length > content.length
                  ) {
                    content = enrichedData.content;
                  }
                  if (enrichedData.thumbnail && !thumbnail) {
                    thumbnail = enrichedData.thumbnail;
                  }
                }
              } catch (_error) {
                logger.error(
                  { err: _error },
                  `[Mozilla Hacks] Enrichment failed for ${item.link}`
                );
                // エラー時は元のコンテンツを使用
              }
            }
          }

          // タグの生成
          const tags = this.generateMozillaTags(item.categories, item.title);

          const article: CreateArticleInput = {
            title: this.sanitizeText(item.title),
            url: this.normalizeUrl(item.link),
            summary: undefined, // 要約は後で日本語で生成
            content: content || undefined,
            publishedAt,
            sourceId: this.source.id,
            tagNames: tags,
          };

          // サムネイルがある場合は追加
          if (thumbnail) {
            article.thumbnail = thumbnail;
          } else if (article.content) {
            // コンテンツからサムネイルを抽出
            const extractedThumbnail = this.extractThumbnail(article.content);
            if (extractedThumbnail) {
              article.thumbnail = extractedThumbnail;
            }
          }

          articles.push(article);
        } catch (_error) {
          errors.push(
            new Error(
              `Failed to parse item: ${_error instanceof Error ? _error.message : String(_error)}`
            )
          );
        }
      }

      // レート制限対策
      await new Promise((resolve) => setTimeout(resolve, 500));
    } catch (_error) {
      errors.push(
        new Error(
          `Failed to fetch Mozilla Hacks RSS feed: ${_error instanceof Error ? _error.message : String(_error)}`
        )
      );
    }

    // 日付順にソートして最新20件を返す
    articles.sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
    const limitedArticles = articles.slice(0, 20);

    return { articles: limitedArticles, errors };
  }

  private generateMozillaTags(categories?: string[], title?: string): string[] {
    const tags = new Set<string>();

    // ソースベースタグ'Mozilla'は削除
    // 'Web Standards'は技術分野として有効なので保持
    tags.add('Web Standards');

    // タイトルベースのタグ
    if (title) {
      const lowerTitle = title.toLowerCase();

      if (lowerTitle.includes('firefox')) {
        tags.add('Firefox');
        tags.add('ブラウザ');
      }
      if (lowerTitle.includes('webassembly') || lowerTitle.includes('wasm')) {
        tags.add('WebAssembly');
        tags.add('WASM');
      }
      // 短い語は語として照合する（部分一致だと rust が trust に当たる。keyword-match.ts）。
      // nextjs・Yjs のように js を続けて書いたライブラリの名前も当てる（以前の部分一致では当たっていた）
      if (
        lowerTitle.includes('javascript') ||
        hasWord(lowerTitle, 'js') ||
        hasWordEndingWith(lowerTitle, 'js')
      ) {
        tags.add('JavaScript');
      }
      if (lowerTitle.includes('css')) {
        tags.add('CSS');
      }
      if (lowerTitle.includes('html')) {
        tags.add('HTML');
      }
      if (lowerTitle.includes('web api') || lowerTitle.includes('webapi')) {
        tags.add('Web API');
      }
      if (
        lowerTitle.includes('devtools') ||
        lowerTitle.includes('developer tools')
      ) {
        tags.add('Developer Tools');
        tags.add('開発者ツール');
      }
      if (lowerTitle.includes('performance')) {
        tags.add('Performance');
        tags.add('パフォーマンス');
      }
      if (lowerTitle.includes('security')) {
        tags.add('Security');
        tags.add('セキュリティ');
      }
      if (lowerTitle.includes('privacy')) {
        tags.add('Privacy');
        tags.add('プライバシー');
      }
      if (hasWord(lowerTitle, 'rust')) {
        tags.add('Rust');
      }
      if (lowerTitle.includes('servo')) {
        tags.add('Servo');
      }
      if (
        lowerTitle.includes('pwa') ||
        lowerTitle.includes('progressive web')
      ) {
        tags.add('PWA');
        tags.add('Progressive Web Apps');
      }
    }

    // カテゴリベースのタグ
    if (categories && categories.length > 0) {
      for (const category of categories) {
        const normalizedCategory = category.toLowerCase().trim();

        // カテゴリマッピング
        if (normalizedCategory.includes('javascript')) {
          tags.add('JavaScript');
        }
        if (normalizedCategory.includes('css')) {
          tags.add('CSS');
        }
        if (normalizedCategory.includes('webassembly')) {
          tags.add('WebAssembly');
        }
        if (normalizedCategory.includes('api')) {
          tags.add('Web API');
        }
        if (normalizedCategory.includes('performance')) {
          tags.add('Performance');
        }
        if (normalizedCategory.includes('security')) {
          tags.add('Security');
        }
        if (normalizedCategory.includes('firefox')) {
          tags.add('Firefox');
        }
        if (normalizedCategory.includes('standards')) {
          tags.add('Web Standards');
        }

        // オリジナルカテゴリも追加（正規化）
        const normalizedTags = normalizeTagInput(category);
        normalizedTags.forEach((tag) => tags.add(tag));
      }
    }

    // 一般的すぎるタグは削除（'Web Development', 'Frontend'）
    // より具体的なタグ（'Web Standards', 'JavaScript', 'CSS'等）で十分

    return Array.from(tags);
  }
}
