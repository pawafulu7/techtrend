import { Prisma, type PrismaClient } from '@/lib/prisma-exports';
import { articleAggregationSql } from './article-aggregation-filter';

/**
 * 初めて公開集計の対象になったタグ。非表示・無効ソースの過去記事は初出とみなさない。
 *
 * 期間内のタグを先に数え、過去の記事の有無はタグごとに 1 件見つけた時点で止める（LIMIT 1）。NOT EXISTS で
 * 書くと、過去の全記事と全タグの組をハッシュで結ぶ計画になり、約 4 倍かかる（開発 DB の 7 日間で 1.2 秒と
 * 0.3 秒）。(A, B) が主キーなので「タグ × 記事」は一意で、DISTINCT は要らない
 */
export async function findNewTags(
  db: Pick<PrismaClient, '$queryRaw'>,
  { from, to, limit }: { from: Date; to: Date; limit?: number }
): Promise<{ id: string; name: string; count: number }[]> {
  const rows = await db.$queryRaw<
    { id: string; name: string; count: bigint }[]
  >`
    WITH period_tags AS MATERIALIZED (
      SELECT at."B" AS tag_id, COUNT(*) AS count
      FROM "Article" a
      JOIN "_ArticleToTag" at ON at."A" = a.id
      WHERE ${articleAggregationSql('a', { from, to })}
      GROUP BY at."B"
    )
    SELECT t.id, t.name, p.count
    FROM period_tags p
    JOIN "Tag" t ON t.id = p.tag_id
    LEFT JOIN LATERAL (
      SELECT true AS seen
      FROM "_ArticleToTag" at2
      JOIN "Article" a2 ON at2."A" = a2.id
      WHERE at2."B" = p.tag_id
        AND ${articleAggregationSql('a2', { to: from })}
      LIMIT 1
    ) past ON true
    WHERE t.name <> ''
      AND past.seen IS NULL
    ORDER BY p.count DESC, t.id ASC
    ${limit === undefined ? Prisma.empty : Prisma.sql`LIMIT ${limit}`}
  `;
  return rows.map((row) => ({ ...row, count: Number(row.count) }));
}
