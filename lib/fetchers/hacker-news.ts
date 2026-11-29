import { BaseFetcher } from './base';
import { CreateArticleInput, FetchResult } from '@/types';
import { Source } from '@/lib/prisma-exports';
import { isUrlFromDomain } from '@/lib/utils/url/url-validator';
import { fetchWithTimeout } from '../utils/fetch-with-timeout';
import { hasExactWord, hasWord, hasWordEndingWith } from './keyword-match';

interface HackerNewsStory {
  id: number;
  title: string;
  url?: string;
  score: number;
  by: string;
  time: number;
  descendants?: number;
  text?: string;
  type: string;
}

/**
 * 題から付ける技術のタグ。保守のスクリプト（scripts/maintenance/remove-hn-substring-tags.ts）も、以前の
 * 部分一致で付いた誤ったタグを見分けるのに使う
 */
export function hackerNewsTitleTags(title: string): string[] {
  const tags = new Set<string>();

  // タイトルベースのタグ。短い語は語として照合する（部分一致だと go が Google に、ai が said に当たる。
  // lib/fetchers/keyword-match.ts）。長くて紛れの無い語は部分一致のまま（PostgreSQL の sql など）
  if (title) {
    const lowerTitle = title.toLowerCase();

    // プログラミング言語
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
    if (hasWord(lowerTitle, 'rust')) {
      tags.add('Rust');
    }
    // 小文字の go は英語の動詞なので、大文字の Go だけを当てる
    if (hasExactWord(title, 'Go') || lowerTitle.includes('golang')) {
      tags.add('Go');
    }
    if (lowerTitle.includes('typescript')) {
      tags.add('TypeScript');
    }
    // ReactJS・VueJS と続けて書いた名前も当てる（reaction・reacts は当てない）
    if (hasWord(lowerTitle, 'react') || hasWord(lowerTitle, 'reactjs')) {
      tags.add('React');
    }
    if (hasWord(lowerTitle, 'vue') || hasWord(lowerTitle, 'vuejs')) {
      tags.add('Vue');
    }

    // テクノロジー分野。AI・GenAI・ML は大文字小文字を問わず語として照合する（Claude.ai・Character.ai の
    // ような小文字の名前にも当て、said・email・HTML の一部には当てない）。OpenAI・GenAI は以前の部分一致でも当たっていた。
    // ML は小文字の語として照合する（複数形を許すと MLS に当たる）
    if (
      hasWord(lowerTitle, 'AI') ||
      hasWord(lowerTitle, 'openai') ||
      hasWord(lowerTitle, 'genai') ||
      lowerTitle.includes('artificial intelligence')
    ) {
      tags.add('AI');
    }
    if (lowerTitle.includes('machine learning') || hasWord(lowerTitle, 'ml')) {
      tags.add('Machine Learning');
    }
    // crypto は語として（cryptography はセキュリティの話）
    if (
      lowerTitle.includes('blockchain') ||
      hasWord(lowerTitle, 'crypto') ||
      lowerTitle.includes('cryptocurrenc')
    ) {
      tags.add('Blockchain');
    }
    if (lowerTitle.includes('security')) {
      tags.add('Security');
      tags.add('セキュリティ');
    }
    if (lowerTitle.includes('database') || lowerTitle.includes('sql')) {
      tags.add('Database');
    }
    if (
      lowerTitle.includes('devops') ||
      lowerTitle.includes('kubernetes') ||
      lowerTitle.includes('docker')
    ) {
      tags.add('DevOps');
    }
    if (
      lowerTitle.includes('cloud') ||
      hasWord(lowerTitle, 'aws') ||
      hasWord(lowerTitle, 'gcp') ||
      lowerTitle.includes('azure')
    ) {
      tags.add('Cloud');
    }
  }

  return Array.from(tags);
}

export class HackerNewsFetcher extends BaseFetcher {
  private apiBase = 'https://hacker-news.firebaseio.com/v0';

  constructor(source: Source) {
    super(source);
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
      // Top storiesのIDを取得（最大500件）
      const topStoriesResponse = await fetchWithTimeout(
        `${this.apiBase}/topstories.json`,
        {
          sourceName: 'Hacker News',
        }
      );
      const topStoryIds = (await topStoriesResponse.json()) as number[];

      // 最初の30件のみ処理
      const storyIdsToFetch = topStoryIds.slice(0, 30);

      // 各ストーリーの詳細を取得
      for (const storyId of storyIdsToFetch) {
        try {
          const storyResponse = await fetchWithTimeout(
            `${this.apiBase}/item/${storyId}.json`,
            {
              sourceName: 'Hacker News',
            }
          );
          const story = (await storyResponse.json()) as HackerNewsStory;

          // storyタイプでURLがあるものだけ処理
          if (story.type !== 'story' || !story.url || !story.title) {
            continue;
          }

          // Hacker News自身のディスカッションページは除外
          if (story.url.startsWith('https://news.ycombinator.com/')) {
            continue;
          }

          const publishedAt = new Date(story.time * 1000);

          // 30日以内かつ未来でない記事のみ処理
          if (publishedAt < thirtyDaysAgo || publishedAt > now) {
            continue;
          }

          // スコアが低い記事は除外（品質フィルタ）
          if (story.score < 50) {
            continue;
          }

          const content = story.text || '';
          const thumbnail = undefined;

          // タグの生成
          const tags = this.generateHackerNewsTags(story.title, story.url);

          const article: CreateArticleInput = {
            title: this.sanitizeText(story.title),
            url: this.normalizeUrl(story.url),
            summary: undefined, // 要約は後で日本語で生成
            content: content || undefined,
            publishedAt,
            sourceId: this.source.id,
            tagNames: tags,
            bookmarks: story.score || 0,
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

          // メタデータとしてHNスコアとコメント数を追加
          article.metadata = {
            hnScore: story.score,
            hnComments: story.descendants || 0,
            hnUser: story.by,
          };

          articles.push(article);

          // レート制限対策（APIコールの間に短い待機）
          await new Promise((resolve) => setTimeout(resolve, 100));
        } catch (_error) {
          errors.push(
            new Error(
              `Failed to fetch story ${storyId}: ${_error instanceof Error ? _error.message : String(_error)}`
            )
          );
        }
      }
    } catch (_error) {
      errors.push(
        new Error(
          `Failed to fetch Hacker News top stories: ${_error instanceof Error ? _error.message : String(_error)}`
        )
      );
    }

    // 日付順にソートして返す
    articles.sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());

    return { articles, errors };
  }

  private generateHackerNewsTags(title: string, url: string): string[] {
    const tags = new Set<string>();

    // ソースベースタグは削除（ソース情報はSourceテーブルで管理）
    // AI生成タグとコンテンツベースのタグのみを使用

    // URLベースのタグ（安全なドメイン検証を使用）
    try {
      // 主要なドメインに対するタグ付け（セキュアなURL検証）
      if (isUrlFromDomain(url, 'github.com')) {
        tags.add('GitHub');
        tags.add('Open Source');
      }
      if (isUrlFromDomain(url, 'arxiv.org')) {
        tags.add('Research');
        tags.add('Academic');
      }
      if (isUrlFromDomain(url, 'medium.com')) {
        tags.add('Medium');
      }
      if (isUrlFromDomain(url, 'substack.com')) {
        tags.add('Newsletter');
      }
    } catch {
      // Invalid URL - skip domain-based tags
    }

    // タイトルベースのタグ（hackerNewsTitleTags）
    for (const tag of hackerNewsTitleTags(title)) {
      tags.add(tag);
    }

    // 一般的すぎるタグは削除（'Technology', 'Programming'）
    // AI要約サービスとコンテンツベースのタグで十分な分類が可能

    return Array.from(tags);
  }
}
