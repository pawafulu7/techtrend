import { prisma } from '@/lib/prisma';
import { trendsCache } from '@/lib/cache/trends-cache';
import { articleAggregationSql } from '@/lib/database/article-aggregation-filter';
import { jstDateKeys } from '@/lib/utils/date';

export interface TrendAnalysis {
  topTags: { name: string; totalCount: number }[];
  timeline: Array<{
    date: string;
    [key: string]: string | number;
  }>;
  period: {
    from: string;
    to: string;
    days: number;
  };
}

export interface TagTrendAnalysis {
  tag: string;
  timeline: { date: string; count: number }[];
  relatedTags: { name: string; count: number }[];
  period: TrendAnalysis['period'];
}

async function loadTrendAnalysis(days: number, tagName?: string) {
  const now = new Date();
  const startDate = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  // 期間は [startDate, now)（ほかの集計と同じ決め方）。articleAggregationSql は ISO 文字列を ::timestamptz で
  // 読む（以前の ::timestamp はオフセットを捨て、セッションのタイムゾーンが UTC でないと時差の分ずれた）。
  // 上限を付け、未来の日時の記事を数えない
  const period = articleAggregationSql('a', { from: startDate, to: now });

  if (tagName) {
    // 特定タグの時系列データと関連タグは、互いの結果を使わないので並べて取る
    const [tagData, relatedTags] = await Promise.all([
      prisma.$queryRaw<{ date: string; count: bigint }[]>`
        SELECT
          TO_CHAR(a."publishedAt" AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') as date,
          COUNT(*) as count
        FROM "Tag" t
        JOIN "_ArticleToTag" at ON t.id = at."B"
        JOIN "Article" a ON at."A" = a.id
        WHERE lower(t.name) = lower(${tagName})
          AND ${period}
        GROUP BY 1
        ORDER BY date ASC
      `,
      prisma.$queryRaw<{ name: string; count: bigint }[]>`
        WITH related AS (
          SELECT at2."B" AS tag_id, COUNT(*) AS count
          FROM "Tag" t1
          JOIN "_ArticleToTag" at1 ON t1.id = at1."B"
          JOIN "Article" a ON at1."A" = a.id
          JOIN "_ArticleToTag" at2 ON a.id = at2."A"
          WHERE lower(t1.name) = lower(${tagName})
            AND at2."B" <> t1.id
            AND ${period}
          GROUP BY at2."B"
        )
        SELECT t2.name, r.count
        FROM related r
        JOIN "Tag" t2 ON t2.id = r.tag_id
        ORDER BY r.count DESC, t2.name ASC
        LIMIT 10
      `,
    ]);

    return {
      tag: tagName,
      timeline: tagData.map((d) => ({
        date: d.date,
        count: Number(d.count),
      })),
      relatedTags: relatedTags.map((t) => ({
        name: t.name,
        count: Number(t.count),
      })),
      period: {
        from: startDate.toISOString(),
        to: now.toISOString(),
        days,
      },
    };
  } else {
    // 全体のトレンド分析。上位 10 タグとその日ごとの件数を 1 回の問い合わせで取る。
    // タグ × 日で 1 度だけ数え、合計の多い 10 タグの行だけを返す。(A, B) が主キーなので DISTINCT は要らない
    const rows = await prisma.$queryRaw<
      { name: string; total_count: bigint; date: string; count: bigint }[]
    >`
        WITH daily AS MATERIALIZED (
          SELECT
            at."B" AS tag_id,
            (a."publishedAt" AT TIME ZONE 'Asia/Tokyo')::date AS day,
            COUNT(*) AS count
          FROM "Article" a
          JOIN "_ArticleToTag" at ON at."A" = a.id
          WHERE ${period}
          GROUP BY 1, 2
        ),
        totals AS (
          SELECT tag_id, SUM(count)::bigint AS total_count
          FROM daily
          GROUP BY tag_id
        ),
        top_tags AS (
          SELECT t.id, t.name, totals.total_count
          FROM totals
          JOIN "Tag" t ON t.id = totals.tag_id
          ORDER BY totals.total_count DESC, t.name ASC
          LIMIT 10
        )
        SELECT
          top_tags.name,
          top_tags.total_count,
          TO_CHAR(daily.day, 'YYYY-MM-DD') as date,
          daily.count
        FROM top_tags
        JOIN daily ON daily.tag_id = top_tags.id
        ORDER BY top_tags.total_count DESC, top_tags.name ASC, daily.day ASC
      `;

    // データを整形（行はタグの順位の順に並ぶ）
    const topTags: { name: string; totalCount: number }[] = [];
    const timelineByDate: Record<string, Record<string, number>> = {};
    for (const row of rows) {
      if (topTags.at(-1)?.name !== row.name) {
        topTags.push({ name: row.name, totalCount: Number(row.total_count) });
      }
      (timelineByDate[row.date] ??= {})[row.name] = Number(row.count);
    }

    // 全日付で全タグのデータを保証（日付は SQL と同じ日本時間の暦日）
    const dates = jstDateKeys(startDate, now);
    const tagNames = topTags.map((t) => t.name);

    const completeTimeline = dates.map((date) => {
      const dayData: Record<string, string | number> = { date };
      tagNames.forEach((tag) => {
        dayData[tag] = timelineByDate[date]?.[tag] || 0;
      });
      return dayData;
    });

    return {
      topTags,
      timeline: completeTimeline,
      period: {
        from: startDate.toISOString(),
        to: now.toISOString(),
        days,
      },
    };
  }
}

export function getTrendAnalysis(days: number): Promise<TrendAnalysis>;
export function getTrendAnalysis(
  days: number,
  tag: string
): Promise<TagTrendAnalysis>;
export function getTrendAnalysis(
  days: number,
  tag?: string
): Promise<TrendAnalysis | TagTrendAnalysis>;
export function getTrendAnalysis(days: number, tag?: string) {
  const key = trendsCache.generateTrendsKey({ days, tag });
  return trendsCache.getOrSetWithLock(key, () => loadTrendAnalysis(days, tag));
}
