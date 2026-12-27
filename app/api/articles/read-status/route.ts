import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '@/lib/prisma-exports';
import {
  enabledSourceSql,
  enabledSourceWhere,
} from '@/lib/database/enabled-source-filter';
import { getRedisService } from '@/lib/redis/factory';
import logger from '@/lib/logger';
import { withCSRFProtection } from '@/lib/middleware/csrf-protection';
import { withRateLimit } from '@/lib/middleware/with-rate-limit';
import {
  invalidateUserViewCache,
  invalidateViewCache,
} from '@/lib/dataloader/article-view-loader';
import {
  withUserValidation,
  type WithUserValidationContext,
} from '@/lib/middleware/with-user-validation';
import { handlePrismaError } from '@/lib/utils/prisma-error-handler';
import { digestService } from '@/lib/personalization/digest-service';

// GET: 記事の既読状態を取得
/**
 * 未読数（GET）と一括既読（PUT）の対象の範囲。PUT は remainingUnreadCount: 0 を返すので、
 * 両者は同じ範囲（過去 90 日・無効化したソースの記事と非表示の記事を除く。issue #688）でなければならない。
 * 非表示の記事は一覧に出ないので、数えると「すべて既読」の件数が一覧の未読より多くなる
 * 無効の間に一括既読したソースを後で有効に戻すと、その記事は未読として出る（受け入れる）
 */
function unreadScopeStart(): Date {
  const ninetyDaysAgo = new Date();
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
  return ninetyDaysAgo;
}

async function getHandler(
  req: NextRequest,
  context: WithUserValidationContext
) {
  const { validatedUser } = context;

  try {
    const { searchParams } = new URL(req.url);
    const articleIds = (searchParams.get('articleIds') ?? '')
      .split(',')
      .filter(Boolean);

    // 未読カウント条件（unreadScopeStart の説明を参照）
    const unreadWhere: Prisma.ArticleWhereInput = {
      publishedAt: { gte: unreadScopeStart() },
      isHidden: false,
      AND: [enabledSourceWhere()],
      OR: [
        {
          articleViews: {
            none: {
              userId: validatedUser.id,
            },
          },
        },
        {
          articleViews: {
            some: {
              userId: validatedUser.id,
              isRead: false,
            },
          },
        },
      ],
    };

    // 既読の ID は、ID を指定したときだけ返す。指定の無い要求（「その他」メニューの「すべて既読にする」）は
    // 未読の件数しか使わない。全件を返すと、一括既読のたびに増える既読の行（直近 90 日の全記事ぶん）を毎回送る
    if (articleIds.length === 0) {
      const unreadCount = await prisma.article.count({ where: unreadWhere });
      return NextResponse.json({ readArticleIds: [], unreadCount });
    }

    // 件数と既読の ID は、同じ接続で順に読む。$transaction で包むと BEGIN と COMMIT の往復が増える。Promise.all で
    // 並べると、使える接続が 1 本しか無いときに新しい接続を待つ（往復 1 回よりずっと長い。lib/database-config.ts）
    const unreadCount = await prisma.article.count({ where: unreadWhere });
    const readArticles = await prisma.articleView.findMany({
      where: {
        userId: validatedUser.id,
        isRead: true,
        articleId: { in: articleIds },
      },
      select: { articleId: true },
    });

    return NextResponse.json({
      readArticleIds: readArticles.map((a) => a.articleId),
      unreadCount,
    });
  } catch (error) {
    logger.error({ err: error }, 'Error fetching read status');
    return NextResponse.json(
      { error: 'Failed to fetch read status' },
      { status: 500 }
    );
  }
}

const ReadStatusRequestSchema = z.object({
  articleId: z.string().trim().min(1, 'Article ID is required'),
});

// POST: 記事を既読にマーク
async function postHandler(
  req: NextRequest,
  context: WithUserValidationContext
) {
  const { validatedUser } = context;

  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const parseResult = ReadStatusRequestSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json(
        { error: 'Article ID is required' },
        { status: 400 }
      );
    }
    const { articleId } = parseResult.data;

    // 記事の存在確認。非表示の記事は無いものとして扱う（閲覧の記録 POST /api/article-views・
    // お気に入りの登録と同じ。同じ ArticleView の行を書くので、こちらだけ通すと非表示の記事の行ができる）
    const article = await prisma.article.findUnique({
      where: { id: articleId },
      select: { id: true, isHidden: true },
    });
    if (!article || article.isHidden) {
      return NextResponse.json({ error: 'Article not found' }, { status: 404 });
    }

    // Upsert: 既存のレコードがあれば更新、なければ作成
    const articleView = await prisma.articleView.upsert({
      where: {
        userId_articleId: {
          userId: validatedUser.id,
          articleId,
        },
      },
      update: {
        isRead: true,
        readAt: new Date(),
        // viewedAtは更新しない（既読マークのみ）
      },
      create: {
        userId: validatedUser.id,
        articleId,
        isRead: true,
        readAt: new Date(),
      },
    });

    // Invalidate view-status cache so list endpoints return fresh isRead immediately
    try {
      await invalidateViewCache(validatedUser.id, articleId);
    } catch (cacheError) {
      logger.warn(
        { err: cacheError, userId: validatedUser.id, articleId },
        'Failed to invalidate view cache'
      );
    }

    // Also invalidate digest cache (fire-and-forget)
    digestService.invalidateUserCache(validatedUser.id).catch((error) => {
      logger.warn(
        { err: error, userId: validatedUser.id },
        'Failed to invalidate digest cache'
      );
    });

    return NextResponse.json({ success: true, articleView });
  } catch (error) {
    // Handle FK constraint violations (race condition with user deletion)
    const prismaErrorResponse = handlePrismaError(error);
    if (prismaErrorResponse) {
      return prismaErrorResponse;
    }

    logger.error({ err: error }, 'Error marking article as read');
    return NextResponse.json(
      { error: 'Failed to mark article as read' },
      { status: 500 }
    );
  }
}

// PUT: 全未読記事を一括既読にマーク
async function putHandler(
  _req: NextRequest,
  context: WithUserValidationContext
) {
  const { validatedUser } = context;

  try {
    // SQL直接実行による高速化
    // gen_random_uuid()はPostgreSQL 13以降で使用可能
    // GETハンドラと同じ範囲を使用（unreadScopeStart の説明を参照。アプリ時間で統一）
    const ninetyDaysAgo = unreadScopeStart();

    const result = await prisma.$executeRaw`
      INSERT INTO "ArticleView" ("id", "userId", "articleId", "isRead", "readAt", "viewedAt")
      SELECT
        gen_random_uuid(),
        ${validatedUser.id},
        a.id,
        true,
        NOW(),
        NULL
      FROM "Article" a
      WHERE a."publishedAt" >= ${ninetyDaysAgo}
        AND a."isHidden" = false
        AND ${enabledSourceSql()}
        AND NOT EXISTS (
          SELECT 1 FROM "ArticleView" av
          WHERE av."userId" = ${validatedUser.id}
          AND av."articleId" = a.id
          AND av."isRead" = true
        )
      ON CONFLICT ("userId", "articleId")
      DO UPDATE SET
        "isRead" = true,
        "readAt" = NOW()
    `;

    // 処理件数を取得
    const markedCount = result;

    // Redisキャッシュをクリア
    const redisService = getRedisService();
    if (redisService) {
      try {
        await redisService.clearPattern(`unread:${validatedUser.id}*`);
        await redisService.clearPattern(`read:${validatedUser.id}*`);
      } catch (redisError) {
        logger.error({ err: redisError }, 'Redis cache clear error');
        // Redisエラーは無視して処理を続行
      }
    }

    // Also clear DataLoader view-status cache (L1/L2) for this user
    try {
      await invalidateUserViewCache(validatedUser.id);
    } catch (cacheError) {
      logger.warn(
        { err: cacheError, userId: validatedUser.id },
        'Failed to invalidate user view cache'
      );
    }

    // Also invalidate digest cache (fire-and-forget)
    digestService.invalidateUserCache(validatedUser.id).catch((error) => {
      logger.warn(
        { err: error, userId: validatedUser.id },
        'Failed to invalidate digest cache'
      );
    });

    return NextResponse.json({
      success: true,
      markedCount,
      remainingUnreadCount: 0,
    });
  } catch (error) {
    // Handle FK constraint violations (race condition with user deletion)
    const prismaErrorResponse = handlePrismaError(error);
    if (prismaErrorResponse) {
      return prismaErrorResponse;
    }

    logger.error({ err: error }, 'Error marking all articles as read');
    return NextResponse.json(
      { error: 'Failed to mark all articles as read' },
      { status: 500 }
    );
  }
}

const DeleteReadStatusQuerySchema = z.object({
  articleId: z.string().trim().min(1, 'Article ID is required'),
});

// DELETE: 記事を未読に戻す
async function deleteHandler(
  req: NextRequest,
  context: WithUserValidationContext
) {
  const { validatedUser } = context;

  try {
    const { searchParams } = new URL(req.url);
    const parseResult = DeleteReadStatusQuerySchema.safeParse({
      articleId: searchParams.get('articleId'),
    });

    if (!parseResult.success) {
      return NextResponse.json(
        { error: 'Article ID is required' },
        { status: 400 }
      );
    }
    const { articleId } = parseResult.data;

    // 既読状態をfalseに更新
    await prisma.articleView.updateMany({
      where: {
        userId: validatedUser.id,
        articleId,
      },
      data: {
        isRead: false,
        readAt: null,
      },
    });

    // Invalidate view-status cache so list endpoints return fresh isRead immediately
    try {
      await invalidateViewCache(validatedUser.id, articleId);
    } catch (cacheError) {
      logger.warn(
        { err: cacheError, userId: validatedUser.id, articleId },
        'Failed to invalidate view cache'
      );
    }

    // Also invalidate digest cache (fire-and-forget)
    digestService.invalidateUserCache(validatedUser.id).catch((error) => {
      logger.warn(
        { err: error, userId: validatedUser.id },
        'Failed to invalidate digest cache'
      );
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    // Handle FK constraint violations (race condition with user deletion)
    const prismaErrorResponse = handlePrismaError(error);
    if (prismaErrorResponse) {
      return prismaErrorResponse;
    }

    logger.error({ err: error }, 'Error marking article as unread');
    return NextResponse.json(
      { error: 'Failed to mark article as unread' },
      { status: 500 }
    );
  }
}

export const GET = withUserValidation(getHandler);
export const POST = withCSRFProtection(
  withRateLimit('write:read-status', withUserValidation(postHandler))
);
export const PUT = withCSRFProtection(
  withRateLimit('write:read-status', withUserValidation(putHandler))
);
export const DELETE = withCSRFProtection(
  withRateLimit('write:read-status', withUserValidation(deleteHandler))
);
