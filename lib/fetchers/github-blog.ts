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
import { hasWord } from './keyword-match';

interface GitHubBlogItem {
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

export class GitHubBlogFetcher extends BaseFetcher {
  private parser: Parser<unknown, GitHubBlogItem>;
  private rssUrl = 'https://github.blog/feed/';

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
                  `[GitHub Blog] Enrichment failed for ${item.link}`
                );
                // エラー時は元のコンテンツを使用
              }
            }
          }

          // タグの生成
          const tags = this.generateGitHubTags(item.categories);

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
          `Failed to fetch GitHub Blog RSS feed: ${_error instanceof Error ? _error.message : String(_error)}`
        )
      );
    }

    // 日付順にソートして最新30件を返す
    articles.sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
    const limitedArticles = articles.slice(0, 30);

    return { articles: limitedArticles, errors };
  }

  private generateGitHubTags(categories?: string[]): string[] {
    const tags = new Set<string>();

    // ソースベースタグ'GitHub'は削除

    // カテゴリベースのタグ
    if (categories && categories.length > 0) {
      for (const category of categories) {
        const normalizedCategory = category.toLowerCase().trim();

        // カテゴリマッピング
        if (normalizedCategory.includes('security')) {
          tags.add('Security');
          tags.add('セキュリティ');
        }
        if (
          normalizedCategory.includes('product') ||
          normalizedCategory.includes('feature')
        ) {
          tags.add('Product Update');
          tags.add('新機能');
        }
        if (
          normalizedCategory.includes('engineering') ||
          normalizedCategory.includes('technical')
        ) {
          tags.add('Engineering');
          tags.add('技術');
        }
        if (normalizedCategory.includes('open source')) {
          tags.add('Open Source');
          tags.add('OSS');
        }
        if (
          // ai は語として（部分一致だと Maintainers などに当たる。keyword-match.ts）
          hasWord(normalizedCategory, 'ai') ||
          normalizedCategory.includes('copilot')
        ) {
          tags.add('AI');
          tags.add('GitHub Copilot');
        }
        if (normalizedCategory.includes('action')) {
          tags.add('GitHub Actions');
          tags.add('CI/CD');
        }
        if (normalizedCategory.includes('api')) {
          tags.add('API');
        }
        if (normalizedCategory.includes('enterprise')) {
          tags.add('Enterprise');
        }

        // オリジナルカテゴリも追加（正規化）
        const normalizedTags = normalizeTagInput(category);
        normalizedTags.forEach((tag) => tags.add(tag));
      }
    }

    return Array.from(tags);
  }
}
