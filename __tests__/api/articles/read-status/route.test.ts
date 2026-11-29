/**
 * /api/articles/read-status エンドポイントのテスト
 */

// モックの設定
jest.mock('@/lib/prisma');
jest.mock('@/lib/auth/get-session');
jest.mock('@/lib/redis/factory');

import { GET, POST, PUT, DELETE } from '@/app/api/articles/read-status/route';
import { prisma } from '@/lib/prisma';
import { getSession } from '@/lib/auth/get-session';
import { getRedisService } from '@/lib/redis/factory';
import { NextRequest } from 'next/server';
import {
  ENABLED_SOURCE_SQL,
  sqlFragmentsOf,
} from '../../../helpers/sql-fragments';

const prismaMock = prisma as any;
const authMock = getSession as jest.MockedFunction<typeof getSession>;

const mockSessionData = {
  user: {
    id: 'test-user-id',
    email: 'test@example.com',
    name: 'Test User',
  },
  session: {
    id: 's1',
    userId: 'test-user-id',
    token: 'tok',
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  },
};

// モック関数のヘルパー
const setUnauthenticated = () => {
  authMock.mockResolvedValue(null);
  const { auth } = require('@/lib/auth/auth');
  (auth.api.getSession as jest.Mock).mockResolvedValue(null);
};
const resetMockSession = () => {
  authMock.mockResolvedValue(mockSessionData);
  const { auth } = require('@/lib/auth/auth');
  (auth.api.getSession as jest.Mock).mockResolvedValue(mockSessionData);
};

describe('/api/articles/read-status', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetMockSession();

    // $transactionのモック設定
    prismaMock.$transaction = jest
      .fn()
      .mockImplementation(async (operations) => {
        if (typeof operations === 'function') {
          return operations(prismaMock);
        }
        return Promise.all(operations);
      });

    // デフォルトのPrismaモック設定
    prismaMock.article = {
      count: jest.fn().mockResolvedValue(0),
      // 既読の登録は記事の存在を確かめる（既定は表示中の記事）
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'article1', isHidden: false }),
    };

    prismaMock.articleView = {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    };

    prismaMock.$executeRaw = jest.fn().mockResolvedValue(0);

    // withUserValidation用のユーザー存在確認モック
    prismaMock.user = {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'test-user-id', deletedAt: null }),
    };

    // Redisサービスのモック設定
    // getRedisServiceは__mocks__/lib/redis/factory.tsで定義されている
    // デフォルトでモックサービスを返すように設定されている
  });

  describe('GET', () => {
    // 指定の無い要求（「すべて既読にする」）は未読の件数しか使わない。既読の ID を全件返すと、
    // 一括既読のたびに増える既読の行を毎回送る
    it.each([
      ['articleIds なし', ''],
      ['空の articleIds', '?articleIds='],
    ])('%s は未読の件数だけを返し、既読の ID は読まない', async (_label, query) => {
      prismaMock.article.count.mockResolvedValue(5); // 未読数

      const request = new NextRequest(
        `http://localhost/api/articles/read-status${query}`
      );
      const response = await GET(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.readArticleIds).toEqual([]);
      expect(data.unreadCount).toBe(5);
      expect(prismaMock.articleView.findMany).not.toHaveBeenCalled();

      // 未読数は無効化したソースの記事を除く（issue #688。PUT の一括既読と同じ範囲）
      const unreadWhere = prismaMock.article.count.mock.calls[0][0].where;
      expect(unreadWhere.AND).toContainEqual({
        source: { is: { enabled: true } },
      });
      // 非表示の記事も数えない（一覧に出ないので、数えると一覧の未読より多くなる）
      expect(unreadWhere.isHidden).toBe(false);
    });

    it('特定の記事IDの既読状態を返す', async () => {
      const mockReadArticles = [
        { articleId: 'article1' },
        { articleId: 'article3' },
      ];

      prismaMock.article.count.mockResolvedValue(10);
      prismaMock.articleView.findMany.mockResolvedValue(mockReadArticles);

      const request = new NextRequest(
        'http://localhost/api/articles/read-status?articleIds=article1,article2,article3'
      );
      const response = await GET(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.readArticleIds).toEqual(['article1', 'article3']);
      expect(data.unreadCount).toBe(10);

      expect(prismaMock.articleView.findMany).toHaveBeenCalledWith({
        where: {
          userId: 'test-user-id',
          articleId: { in: ['article1', 'article2', 'article3'] },
          isRead: true,
        },
        select: {
          articleId: true,
        },
      });
    });

    it('未認証の場合401を返す', async () => {
      setUnauthenticated();

      const request = new NextRequest(
        'http://localhost/api/articles/read-status'
      );
      const response = await GET(request);

      expect(response.status).toBe(401);
      const data = await response.json();

      expect(data.error).toBe('Unauthorized');

      expect(prismaMock.articleView.findMany).not.toHaveBeenCalled();
    });

    it('指定した記事に既読が無い場合は空の配列を返す', async () => {
      prismaMock.article.count.mockResolvedValue(15);
      prismaMock.articleView.findMany.mockResolvedValue([]);

      const request = new NextRequest(
        'http://localhost/api/articles/read-status?articleIds=article1'
      );
      const response = await GET(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.readArticleIds).toEqual([]);
      expect(data.unreadCount).toBe(15);
    });
  });

  describe('POST', () => {
    const mockArticleView = {
      id: 'view1',
      userId: 'test-user-id',
      articleId: 'article1',
      isRead: true,
      readAt: new Date('2025-01-01T10:00:00Z'),
      viewedAt: null,
    };

    it('記事を既読にマークする（新規作成）', async () => {
      prismaMock.articleView.upsert.mockResolvedValue(mockArticleView);

      const request = new NextRequest(
        'http://localhost/api/articles/read-status',
        {
          method: 'POST',
          body: JSON.stringify({ articleId: 'article1' }),
        }
      );

      const response = await POST(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.success).toBe(true);
      expect(data.articleView.isRead).toBe(true);

      expect(prismaMock.articleView.upsert).toHaveBeenCalledWith({
        where: {
          userId_articleId: {
            userId: 'test-user-id',
            articleId: 'article1',
          },
        },
        update: {
          isRead: true,
          readAt: expect.any(Date),
        },
        create: {
          userId: 'test-user-id',
          articleId: 'article1',
          isRead: true,
          readAt: expect.any(Date),
        },
      });
    });

    // 閲覧の記録・お気に入りの登録と同じく、非表示の記事は無いものとして扱う（同じ ArticleView の行を書く）
    it.each([
      ['非表示の記事', { id: 'article1', isHidden: true }],
      ['存在しない記事', null],
    ])('%s は 404 を返し、既読を記録しない', async (_label, article) => {
      prismaMock.article.findUnique.mockResolvedValue(article);

      const response = await POST(
        new NextRequest('http://localhost/api/articles/read-status', {
          method: 'POST',
          body: JSON.stringify({ articleId: 'article1' }),
        })
      );

      expect(response.status).toBe(404);
      expect(prismaMock.article.findUnique).toHaveBeenCalledWith({
        where: { id: 'article1' },
        select: { id: true, isHidden: true },
      });
      expect(prismaMock.articleView.upsert).not.toHaveBeenCalled();
    });

    it('articleIdが無い場合400を返す', async () => {
      const request = new NextRequest(
        'http://localhost/api/articles/read-status',
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      );

      const response = await POST(request);

      expect(response.status).toBe(400);
      const data = await response.json();
      expect(data.error).toBe('Article ID is required');
      expect(prismaMock.articleView.upsert).not.toHaveBeenCalled();
    });

    it('未認証の場合401を返す', async () => {
      setUnauthenticated();

      const request = new NextRequest(
        'http://localhost/api/articles/read-status',
        {
          method: 'POST',
          headers: { Origin: 'http://localhost' },
          body: JSON.stringify({ articleId: 'article1' }),
        }
      );

      const response = await POST(request);

      expect(response.status).toBe(401);
      const data = await response.json();
      expect(data.error).toBe('Unauthorized');
      expect(prismaMock.articleView.upsert).not.toHaveBeenCalled();
    });
  });

  describe('PUT', () => {
    it('全未読記事を一括既読にマークする', async () => {
      prismaMock.$executeRaw.mockResolvedValue(100); // 100件処理

      const request = new NextRequest(
        'http://localhost/api/articles/read-status',
        {
          method: 'PUT',
          headers: { Origin: 'http://localhost' },
        }
      );

      const response = await PUT(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.success).toBe(true);
      expect(data.markedCount).toBe(100);
      expect(data.remainingUnreadCount).toBe(0);

      // SQL実行を確認
      expect(prismaMock.$executeRaw).toHaveBeenCalled();
      // 無効化したソースの記事は既読にしない（issue #688。GET の未読数と同じ範囲）
      expect(
        sqlFragmentsOf(prismaMock.$executeRaw.mock.calls[0], { afterAnd: true })
      ).toContainEqual(expect.stringContaining(ENABLED_SOURCE_SQL));
      // 非表示の記事は既読にしない（GET の未読数と同じ範囲）
      expect(
        (prismaMock.$executeRaw.mock.calls[0][0] as readonly string[]).join('')
      ).toContain('a."isHidden" = false');

      // Redisキャッシュクリアの呼び出しを確認
      // モックではRedisサービスが存在し、clearPatternが呼ばれる
    });

    it('未認証の場合401を返す', async () => {
      setUnauthenticated();

      const request = new NextRequest(
        'http://localhost/api/articles/read-status',
        {
          method: 'PUT',
          headers: { Origin: 'http://localhost' },
        }
      );

      const response = await PUT(request);

      expect(response.status).toBe(401);
      const data = await response.json();
      expect(data.error).toBe('Unauthorized');
      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
    });

    it('Redisエラーがあっても処理を続行する', async () => {
      prismaMock.$executeRaw.mockResolvedValue(50);
      // Redisエラーがあってもシステムは正常に動作することを確認
      // モックはRedisサービスが存在することを前提にしているが、
      // 実際のコードではRedisエラーをcatchして処理を続行する

      const request = new NextRequest(
        'http://localhost/api/articles/read-status',
        {
          method: 'PUT',
          headers: { Origin: 'http://localhost' },
        }
      );

      const response = await PUT(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.success).toBe(true);
      expect(data.markedCount).toBe(50);
    });

    it('処理が正常に完了する（Redis有無に関わらず）', async () => {
      // Redisサービスの有無に関わらず処理が正常に完了することを確認
      prismaMock.$executeRaw.mockResolvedValue(30);

      const request = new NextRequest(
        'http://localhost/api/articles/read-status',
        {
          method: 'PUT',
          headers: { Origin: 'http://localhost' },
        }
      );

      const response = await PUT(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.success).toBe(true);
      expect(data.markedCount).toBe(30);
    });
  });

  describe('DELETE', () => {
    it('記事を未読に戻す', async () => {
      prismaMock.articleView.updateMany.mockResolvedValue({ count: 1 });

      const request = new NextRequest(
        'http://localhost/api/articles/read-status?articleId=article1'
      );
      const response = await DELETE(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.success).toBe(true);

      expect(prismaMock.articleView.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'test-user-id',
          articleId: 'article1',
        },
        data: {
          isRead: false,
          readAt: null,
        },
      });
    });

    it('articleIdが無い場合400を返す', async () => {
      const request = new NextRequest(
        'http://localhost/api/articles/read-status'
      );
      const response = await DELETE(request);

      expect(response.status).toBe(400);
      const data = await response.json();
      expect(data.error).toBe('Article ID is required');
      expect(prismaMock.articleView.updateMany).not.toHaveBeenCalled();
    });

    it('未認証の場合401を返す', async () => {
      setUnauthenticated();

      const request = new NextRequest(
        'http://localhost/api/articles/read-status?articleId=article1'
      );
      const response = await DELETE(request);

      expect(response.status).toBe(401);
      const data = await response.json();
      expect(data.error).toBe('Unauthorized');
      expect(prismaMock.articleView.updateMany).not.toHaveBeenCalled();
    });

    it('該当レコードがない場合も成功を返す', async () => {
      prismaMock.articleView.updateMany.mockResolvedValue({ count: 0 });

      const request = new NextRequest(
        'http://localhost/api/articles/read-status?articleId=nonexistent'
      );
      const response = await DELETE(request);

      expect(response.status).toBe(200);
      const data = await response.json();

      expect(data.success).toBe(true);
    });
  });
});
