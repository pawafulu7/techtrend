import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import {
  withUserValidation,
  type WithUserValidationContext,
} from '@/lib/middleware/with-user-validation';
import logger from '@/lib/logger';
import { parsePageParams } from '@/lib/pagination/page-params';

const baseArticleSelect = {
  id: true,
  title: true,
  url: true,
  summary: true,
  publishedAt: true,
  thumbnail: true,
  source: {
    select: {
      id: true,
      name: true,
    },
  },
} as const;

/**
 * お気に入りの画面が使う欄（lib/favorites/schema.ts の FavoriteArticleSchema が残す欄）。本文（content）と
 * 詳しい要約は読まない。画面は本文の文字数（contentLength の列）しか使わず、本文ごと返すと応答が本文の分だけ
 * 大きくなる
 */
const listArticleSelect = {
  ...baseArticleSelect,
  translatedTitle: true,
  contentLength: true,
  qualityScore: true,
  tags: {
    select: { id: true, name: true },
  },
} as const;

// GET: ユーザーのお気に入り記事一覧を取得
async function getHandler(
  request: NextRequest,
  context: WithUserValidationContext
) {
  const { validatedUser } = context;

  try {
    const { searchParams } = new URL(request.url);
    const { page, limit, skip } = parsePageParams(searchParams);

    const includeRelations = searchParams.get('includeRelations') === 'true';
    const lightweight = searchParams.get('lightweight') === 'true';

    // 非表示にした記事は出さない（記事の取得 GET /api/articles/[id] は 404 にしている）。
    // 無効なソースの記事は、本人のお気に入りでは残す（lib/database/enabled-source-filter.ts のユーザーの決定）
    const where = { userId: validatedUser.id, article: { isHidden: false } };

    // 件数と一覧は、同じ接続で順に読む。$transaction で包むと BEGIN と COMMIT の往復が増える（READ COMMITTED
    // なので、包んでも同じ時点の結果になるとは限らない）。Promise.all で並べると、使える接続が 1 本しか
    // 無いときに新しい接続を待つ（往復 1 回よりずっと長い。lib/database-config.ts）
    const total = await prisma.favorite.count({ where });
    const favorites = await prisma.favorite.findMany({
      where,
      include: lightweight
        ? {
            article: {
              select: baseArticleSelect,
            },
          }
        : includeRelations
          ? {
              article: {
                select: listArticleSelect,
              },
            }
          : {
              article: {
                select: {
                  ...baseArticleSelect,
                  tags: {
                    select: { id: true, name: true },
                  },
                },
              },
            },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    });

    return NextResponse.json({
      favorites: favorites.map((f) => ({
        ...f.article,
        favoriteId: f.id,
        favoritedAt: f.createdAt,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error({ err: error }, 'Favorites GET failed');
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export const GET = withUserValidation(getHandler);
