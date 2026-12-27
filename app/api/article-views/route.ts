import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import logger from '@/lib/logger';
import {
  withUserValidation,
  type WithUserValidationContext,
} from '@/lib/middleware/with-user-validation';
import { withCSRFProtection } from '@/lib/middleware/csrf-protection';
import { withRateLimit } from '@/lib/middleware/with-rate-limit';
import { handlePrismaError } from '@/lib/utils/prisma-error-handler';
import { parsePageParams } from '@/lib/pagination/page-params';

/**
 * 履歴の画面が使う欄（lib/history/article-views-schema.ts の ArticleViewSchema が残す欄）。本文（content）と
 * 詳しい要約は読まない。画面は本文の文字数（contentLength の列）しか使わず、本文ごと返すと 100 件の応答が
 * 本文の分だけ大きくなる
 */
const listArticleFields = {
  id: true,
  title: true,
  translatedTitle: true,
  url: true,
  summary: true,
  publishedAt: true,
  contentLength: true,
} as const;

// GET: ユーザーの閲覧履歴を取得
async function getHandler(
  request: Request,
  context: WithUserValidationContext
) {
  try {
    const { searchParams } = new URL(request.url);
    const { page, limit, skip } = parsePageParams(searchParams);
    const includeRelations = searchParams.get('includeRelations') === 'true';
    const lightweight = searchParams.get('lightweight') === 'true';

    // 90日前の日付を計算
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

    const articleSelect = lightweight
      ? {
          select: {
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
                type: true,
              },
            },
          },
        }
      : includeRelations
        ? {
            select: {
              ...listArticleFields,
              source: {
                select: { id: true, name: true },
              },
              tags: {
                select: { id: true, name: true },
              },
            },
          }
        : {
            select: {
              ...listArticleFields,
              source: {
                select: {
                  id: true,
                  name: true,
                  type: true,
                  url: true,
                },
              },
            },
          };

    // 90日以内の履歴だけ。非表示にした記事は出さない（記事の取得 GET /api/articles/[id] は 404 にしている）。
    // 無効なソースの記事は、本人の履歴では残す（lib/database/enabled-source-filter.ts のユーザーの決定）
    const where = {
      userId: context.validatedUser.id,
      viewedAt: { gte: ninetyDaysAgo },
      article: { isHidden: false },
    };

    // 件数と一覧は、同じ接続で順に読む。$transaction で包むと BEGIN と COMMIT の往復が増える（READ COMMITTED
    // なので、包んでも同じ時点の結果になるとは限らない）。Promise.all で並べると、使える接続が 1 本しか
    // 無いときに新しい接続を待つ（往復 1 回よりずっと長い。lib/database-config.ts）
    const total = await prisma.articleView.count({ where });
    const views = await prisma.articleView.findMany({
      where,
      include: {
        article: articleSelect,
      },
      orderBy: { viewedAt: 'desc' },
      skip,
      take: limit,
    });

    return NextResponse.json({
      views: views.map((v) => ({
        ...v.article,
        viewId: v.id,
        viewedAt: v.viewedAt,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error(
      { err: error as Error, route: '/api/article-views', method: 'GET' },
      'Handler error'
    );
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// DELETE: 閲覧履歴をクリア
async function deleteHandler(
  _request: Request,
  context: WithUserValidationContext
) {
  try {
    // viewedAtがnullでない記録のみ削除
    const result = await prisma.articleView.deleteMany({
      where: {
        userId: context.validatedUser.id,
        viewedAt: { not: null },
      },
    });

    return NextResponse.json({
      message: 'View history cleared',
      clearedCount: result.count,
    });
  } catch (error) {
    // Handle FK constraint violations (race condition with user deletion)
    const prismaErrorResponse = handlePrismaError(error);
    if (prismaErrorResponse) {
      return prismaErrorResponse;
    }

    logger.error(
      { err: error as Error, route: '/api/article-views', method: 'DELETE' },
      'Handler error'
    );
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

const createViewSchema = z.object({
  articleId: z
    .string({
      error: (issue) =>
        issue.input === undefined ? 'Article ID is required' : undefined,
    })
    .trim()
    .min(1, 'Article ID is required'),
});

// POST: 記事閲覧を記録
async function postHandler(
  request: Request,
  context: WithUserValidationContext
) {
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsed = createViewSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid request body' },
        { status: 400 }
      );
    }

    const { articleId } = parsed.data;

    // 記事の存在確認。非表示の記事は無いものとして扱う（履歴の一覧にも出さない）
    const article = await prisma.article.findUnique({
      where: { id: articleId },
      select: { id: true, isHidden: true },
    });

    if (!article || article.isHidden) {
      return NextResponse.json({ error: 'Article not found' }, { status: 404 });
    }

    // upsert: findFirst + update/create + P2002 catch を統合
    const now = new Date();
    const view = await prisma.articleView.upsert({
      where: {
        userId_articleId: {
          userId: context.validatedUser.id,
          articleId,
        },
      },
      create: {
        userId: context.validatedUser.id,
        articleId,
        viewedAt: now,
        isRead: true,
        readAt: now,
      },
      update: {
        viewedAt: now,
        isRead: true,
        readAt: now,
      },
    });

    return NextResponse.json({
      message: 'Article view recorded',
      viewId: view.id,
    });
  } catch (error) {
    // Handle FK constraint violations (race condition with user deletion)
    const prismaErrorResponse = handlePrismaError(error);
    if (prismaErrorResponse) {
      return prismaErrorResponse;
    }

    logger.error(
      { err: error as Error, route: '/api/article-views', method: 'POST' },
      'Handler error'
    );
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export const GET = withRateLimit(
  'read:article-views',
  withUserValidation(getHandler)
);

export const POST = withCSRFProtection(
  withRateLimit('write:article-views', withUserValidation(postHandler))
);

export const DELETE = withCSRFProtection(
  withRateLimit('write:article-views', withUserValidation(deleteHandler))
);
