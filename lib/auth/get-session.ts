import { cache } from 'react';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth/auth';

/**
 * 今の要求のセッション。1 回の画面の描画の中では、何度呼んでも DB を引くのは 1 回だけになる
 * （React の cache。ホームは、画面と、画面が呼ぶ記事一覧の API のハンドラの両方がここを通る）。
 * API の Route Handler は描画の外なので cache は効かず、呼ぶたびに読む
 */
export const getSession = cache(async () =>
  auth.api.getSession({
    headers: await headers(),
  })
);
