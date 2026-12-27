import { prisma } from '@/lib/prisma';
import { enabledSourceWhere } from '@/lib/database/enabled-source-filter';
import logger from '@/lib/logger';
import { summarizeError } from '@/lib/utils/sanitize-error';
import {
  RELATED_ARTICLES_PER_TOPIC,
  type DiffChange,
} from '../extraction/extraction-schemas';

export interface RelatedArticle {
  id: string;
  title: string;
}

/**
 * 分析の画面に出す関連記事の題名を、記事の ID をキーにして返す。
 * 消えた記事・非表示の記事・無効なソースの記事は入れない（画面は、ここに無い ID を出さない）。
 * 題名が引けなくても分析そのものは出せるので、失敗したら例外にせず undefined を返す
 */
export async function fetchRelatedArticles(
  changes: DiffChange[]
): Promise<Record<string, RelatedArticle> | undefined> {
  // 以前に保存した分析は 1 トピックに 10 件ほど持つので、画面に出す分だけを引く
  const ids = new Set(
    changes.flatMap((change) =>
      (change.relatedArticleIds ?? []).slice(0, RELATED_ARTICLES_PER_TOPIC)
    )
  );
  if (ids.size === 0) return {};

  try {
    const articles = await prisma.article.findMany({
      where: { id: { in: [...ids] }, isHidden: false, AND: [enabledSourceWhere()] },
      select: { id: true, title: true, translatedTitle: true },
    });
    return Object.fromEntries(
      articles.map(({ id, title, translatedTitle }) => [
        id,
        { id, title: translatedTitle || title },
      ])
    );
  } catch (error) {
    logger.warn(
      { errorSummary: summarizeError(error) },
      'Failed to fetch related article titles for diff summary'
    );
    return undefined;
  }
}
