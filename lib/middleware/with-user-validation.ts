/**
 * User Validation Middleware
 *
 * Validates that the authenticated user exists in the database and is not deleted.
 * This prevents FK constraint violations when users are deleted but still have
 * valid JWT tokens.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import type { BetterAuthSession } from '@/lib/auth/auth';
import {
  resolveSessionFromRequest,
  type SessionContext,
} from './session-context';

type RouteHandler = (
  request: NextRequest,
  context?: any
) => Promise<Response> | Response;

export interface ValidatedUser {
  id: string;
  deletedAt: Date | null;
}

export interface WithUserValidationContext {
  session: {
    user: {
      id: string;
      email?: string | null;
      name?: string | null;
    };
    /**
     * auth.api.getSession が返すセッション。token は DB の Session.token と同じ生の値
     * （Cookie の値は "token.署名" の形で、これとは一致しない）
     */
    session?: Pick<BetterAuthSession['session'], 'token'>;
  };
  validatedUser: ValidatedUser;
}

/**
 * セッションに入っている利用者から、削除の印を読む。印の欄が無いときは undefined（呼び出し元が DB を引く）。
 *
 * Better Auth の getSession は、呼ぶたびに DB からセッションと利用者を読む（lib/auth/auth.ts は
 * session.cookieCache を使っていない）。利用者の行が無ければセッションごと null を返し、行があれば
 * additionalFields の deletedAt も付くので、直後に同じ行をもう一度引く必要が無い。
 * cookieCache を有効にすると、Cookie の中の古い利用者が返るので、この読み方はできなくなる
 */
function validatedUserFromSession(user: {
  id: string;
  deletedAt?: Date | null;
}): ValidatedUser | undefined {
  return user.deletedAt === undefined
    ? undefined
    : { id: user.id, deletedAt: user.deletedAt };
}

/**
 * Higher-order function to validate user existence before API execution
 *
 * Wraps a Next.js route handler with user validation logic. Automatically:
 * - Fetches session and validates user exists in DB
 * - Checks if user has been soft-deleted (deletedAt)
 * - Returns 401 with requiresLogout flag if user is deleted/missing
 * - Passes validated user info to handler context
 *
 * @param handler - Next.js route handler
 * @returns Wrapped route handler with user validation
 *
 * @example
 * ```typescript
 * export const POST = withUserValidation(async (request, context) => {
 *   // context.validatedUser is guaranteed to exist
 *   const { validatedUser, session } = context;
 *   await prisma.favorite.create({
 *     data: { userId: validatedUser.id, articleId }
 *   });
 *   return NextResponse.json({ success: true });
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Combine with rate limiting
 * export const POST = withRateLimit(
 *   'write:favorite',
 *   withUserValidation(postHandler)
 * );
 * ```
 */
export function withUserValidation(handler: RouteHandler): RouteHandler {
  return async (request: NextRequest, context?: SessionContext) => {
    // Get session - reuse from context if available (auth() call optimization)
    let session: Awaited<ReturnType<typeof resolveSessionFromRequest>>;
    try {
      session = await resolveSessionFromRequest(context, request.headers);
    } catch (error) {
      return createValidationErrorResponse(request, error);
    }

    // Check if user is authenticated
    if (!session?.user?.id) {
      return NextResponse.json(
        {
          error: 'Unauthorized',
          code: 'NOT_AUTHENTICATED',
          message: 'Authentication required',
        },
        { status: 401 }
      );
    }

    // Validate user exists in database and is not deleted
    let user: ValidatedUser | null;
    try {
      user =
        validatedUserFromSession(session.user) ??
        (await prisma.user.findUnique({
          where: { id: session.user.id },
          select: { id: true, deletedAt: true },
        }));
    } catch (error) {
      return createValidationErrorResponse(request, error);
    }

    // User not found or has been deleted
    if (!user || user.deletedAt) {
      logger.warn(
        {
          userId: session.user.id,
          userExists: !!user,
          deletedAt: user?.deletedAt,
          path: request.nextUrl.pathname,
          method: request.method,
        },
        'Deleted or missing user attempted API access'
      );

      return NextResponse.json(
        {
          error: 'Session invalid',
          code: 'USER_DELETED',
          message: 'Your session is no longer valid. Please sign in again.',
          requiresLogout: true,
        },
        { status: 401 }
      );
    }

    // Call handler with validated user context
    const enhancedContext: WithUserValidationContext = {
      ...context,
      session,
      validatedUser: user,
    };

    return handler(request, enhancedContext);
  };
}

/**
 * 認証・ユーザー照会そのものが失敗したとき（DB 障害など）の応答
 *
 * handler の外で起きる例外なので、handler 側の try/catch には届かない。
 * ここで捕まえないと Next.js 既定の 500（本文なし）になり、レスポンスを JSON として
 * 読むクライアント（例: PasswordChangeForm）がエラーを表示できない。
 */
function createValidationErrorResponse(
  request: NextRequest,
  error: unknown
): NextResponse {
  logger.error(
    {
      err: error,
      path: request.nextUrl.pathname,
      method: request.method,
    },
    'User validation failed'
  );
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

/**
 * Validate user without wrapping - for use in handlers that need more control
 *
 * @param session - Auth.js session
 * @returns ValidatedUser if valid, null otherwise
 */
export async function validateUser(
  session: { user?: { id?: string } } | null
): Promise<ValidatedUser | null> {
  if (!session?.user?.id) {
    return null;
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, deletedAt: true },
  });

  if (!user || user.deletedAt) {
    return null;
  }

  return user;
}

/**
 * Create a 401 response for deleted/invalid user
 */
export function createUserDeletedResponse(): NextResponse {
  return NextResponse.json(
    {
      error: 'Session invalid',
      code: 'USER_DELETED',
      message: 'Your session is no longer valid. Please sign in again.',
      requiresLogout: true,
    },
    { status: 401 }
  );
}
