import { BaseFetcher } from './base';
import { CreateArticleInput, FetchResult } from '@/types';
import { Source } from '@/lib/prisma-exports';
import Parser from 'rss-parser';
import { fetchFeedXml } from './fetch-feed';
import { parseRSSDate } from '@/lib/utils/date';
import { extractContent } from '@/lib/fetchers/content-extractor';
import { ContentEnricherFactory } from '@/lib/enrichers';
import { classifyEnrichmentError } from '@/lib/enrichers/error-classifier';
import { normalizeTagInput } from '@/lib/tags/tag-input-normalizer';
import logger from '@/lib/logger';
import { hasWord, hasWordEndingWith } from './keyword-match';

interface MediumItem {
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

interface MediumFeed {
  name: string;
  url: string;
  tags: string[];
}

export class MediumEngineeringFetcher extends BaseFetcher {
  private parser: Parser<unknown, MediumItem>;

  // 主要な技術系Mediumブログ
  // Uber Engineering（eng.uber.com のフィードは 404。移転先の uber.com/blog にもフィードが無い）は、
  // 一度も記事を取れていなかったので外した（2026-10 時点）
  // Netflix TechBlog と Spotify Engineering は専用のソースが同じフィードを読むので外した。両方が読むと、
  // 記事がどちらに付くかが取得の順で決まる
  private feeds: MediumFeed[] = [
    {
      name: 'Engineering at Medium',
      url: 'https://medium.engineering/feed',
      tags: ['Medium', 'Engineering'],
    },
    {
      name: 'Airbnb Engineering',
      url: 'https://medium.com/feed/airbnb-engineering',
      tags: ['Airbnb', 'Travel Tech'],
    },
  ];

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
    const seenUrls = new Set<string>(); // 重複除去用

    // 30日前の日付を計算
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    // 現在日時を取得（未来日付フィルタ用）
    const now = new Date();

    // ContentEnricherFactoryのインスタンス作成
    const enricherFactory = new ContentEnricherFactory();

    // 各フィードから記事を取得
    for (const feedInfo of this.feeds) {
      try {
        const feed = await this.retry(async () =>
          this.parser.parseString(await fetchFeedXml(feedInfo.url))
        );

        if (!feed.items || feed.items.length === 0) {
          continue;
        }

        for (const item of feed.items) {
          try {
            if (!item.title || !item.link) continue;

            // URLを正規化（Mediumのトラッキングパラメータを除去）
            const cleanUrl = this.cleanMediumUrl(item.link);

            // 重複チェック
            if (seenUrls.has(cleanUrl)) {
              continue;
            }
            seenUrls.add(cleanUrl);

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

            // Medium記事のコンテンツエンリッチメント
            if (content && content.length < 2000) {
              const enricher = enricherFactory.getEnricher(
                cleanUrl,
                this.source.id
              );
              if (enricher) {
                try {
                  const enrichedData = await enricher.enrich(cleanUrl);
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
                  const classified = classifyEnrichmentError(_error);
                  logger.error(
                    {
                      err:
                        _error instanceof Error
                          ? _error
                          : new Error(String(_error)),
                      url: cleanUrl,
                      sourceId: this.source.id,
                      sourceName: this.source.name,
                      errorCode: classified.errorCode,
                      status: classified.status,
                      errorName: classified.errorName,
                      errorMessage: classified.errorMessage,
                    },
                    `[Medium Engineering] Enrichment failed for ${cleanUrl}`
                  );
                }
              }
            }

            // タグの生成（フィード固有のタグ + カテゴリ + 自動生成）
            const tags = this.generateMediumTags(
              feedInfo.tags,
              item.categories,
              item.title,
              item.creator
            );

            const article: CreateArticleInput = {
              title: this.sanitizeText(item.title),
              url: cleanUrl,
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

            // メタデータとして著者情報を追加
            if (item.creator) {
              article.metadata = {
                author: item.creator,
                publication: feedInfo.name,
              };
            }

            articles.push(article);
          } catch (_error) {
            errors.push(
              new Error(
                `Failed to parse item from ${feedInfo.name}: ${_error instanceof Error ? _error.message : String(_error)}`
              )
            );
          }
        }

        // レート制限対策
        await new Promise((resolve) => setTimeout(resolve, 500));
      } catch (_error) {
        errors.push(
          new Error(
            `Failed to fetch ${feedInfo.name} RSS feed: ${_error instanceof Error ? _error.message : String(_error)}`
          )
        );
      }
    }

    // 日付順にソートして最新記事を返す
    articles.sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
    const limitedArticles = articles.slice(0, 40); // 最大40件

    return { articles: limitedArticles, errors };
  }

  private cleanMediumUrl(url: string): string {
    // Mediumのトラッキングパラメータを除去
    const cleanUrl = url.split('?')[0].split('#')[0];
    return this.normalizeUrl(cleanUrl);
  }

  private generateMediumTags(
    feedTags: string[],
    categories?: string[],
    title?: string,
    _author?: string
  ): string[] {
    const tags = new Set<string>();

    // ソースベースタグは削除（'Medium', 'Engineering Blog'）
    // フィード固有のタグから企業名を除外してから追加
    feedTags.forEach((tag) => {
      // 企業名（Medium, Netflix, Airbnb, Uber, Spotify）は除外
      const companyNames = ['Medium', 'Netflix', 'Airbnb', 'Uber', 'Spotify'];
      if (!companyNames.includes(tag)) {
        tags.add(tag);
      }
    });

    // カテゴリベースのタグ
    if (categories && categories.length > 0) {
      for (const category of categories) {
        const normalizedTags = normalizeTagInput(category);
        normalizedTags.forEach((tag) => tags.add(tag));
      }
    }

    // タイトルベースのタグ
    if (title) {
      const lowerTitle = title.toLowerCase();

      // プログラミング言語
      // 短い語は語として照合する（部分一致だと ios が scenarios に、swift が swiftly に当たる。keyword-match.ts）
      // nextjs・Yjs のように js を続けて書いたライブラリの名前も当てる（以前の部分一致では当たっていた）
      if (
        lowerTitle.includes('javascript') ||
        hasWord(lowerTitle, 'js') ||
        hasWordEndingWith(lowerTitle, 'js')
      ) {
        tags.add('JavaScript');
      }
      if (lowerTitle.includes('python')) {
        tags.add('Python');
      }
      if (hasWord(lowerTitle, 'java')) {
        tags.add('Java');
      }
      if (lowerTitle.includes('kotlin')) {
        tags.add('Kotlin');
      }
      if (hasWord(lowerTitle, 'swift')) {
        tags.add('Swift');
      }
      // ReactJS と続けて書いた名前も当てる（reaction・reacts は当てない）
      if (hasWord(lowerTitle, 'react') || hasWord(lowerTitle, 'reactjs')) {
        tags.add('React');
      }
      if (lowerTitle.includes('android')) {
        tags.add('Android');
      }
      if (hasWord(lowerTitle, 'ios')) {
        tags.add('iOS');
      }

      // テクノロジー分野
      if (lowerTitle.includes('microservice')) {
        tags.add('Microservices');
      }
      if (lowerTitle.includes('kubernetes') || lowerTitle.includes('k8s')) {
        tags.add('Kubernetes');
      }
      if (lowerTitle.includes('docker')) {
        tags.add('Docker');
      }
      if (
        lowerTitle.includes('machine learning') ||
        /\bml\b/.test(lowerTitle)
      ) {
        tags.add('Machine Learning');
      }
      if (
        lowerTitle.includes('data engineering') ||
        lowerTitle.includes('data pipeline')
      ) {
        tags.add('Data Engineering');
      }
      if (lowerTitle.includes('architecture')) {
        tags.add('Architecture');
        tags.add('アーキテクチャ');
      }
      if (lowerTitle.includes('performance')) {
        tags.add('Performance');
        tags.add('パフォーマンス');
      }
      if (lowerTitle.includes('scalability') || lowerTitle.includes('scale')) {
        tags.add('Scalability');
      }
    }

    // 一般的すぎるタグは削除（'Tech Companies', 'Software Engineering'）

    return Array.from(tags);
  }
}
