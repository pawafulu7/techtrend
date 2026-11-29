/**
 * page の上限。とても大きい page では skip が 2^63 を超えて Prisma が例外を投げ（500 になる）、
 * 2^32 を超えると OFFSET が 2^32 で割った余りになって別のページが返る。1 ページ 20 件で 20 万件ぶんあり、
 * 画面の無限スクロールはここまで届かない
 */
export const MAX_PAGE = 10_000;

/**
 * 一覧の API が受け取る page・limit を正の整数にそろえる。
 * 数字でない値と 0 以下は既定の値にし、page と limit は上限で切る。page が 0 以下だと skip が負になって
 * Prisma が例外を投げ（500 になる）、limit に上限が無いと全件を本文ごと一度に返せてしまうため
 */
export function parsePageParams(
  searchParams: URLSearchParams,
  {
    defaultLimit = 20,
    maxLimit = 100,
    maxPage = MAX_PAGE,
  }: { defaultLimit?: number; maxLimit?: number; maxPage?: number } = {}
): { page: number; limit: number; skip: number } {
  const rawPage = Number.parseInt(searchParams.get('page') ?? '', 10);
  const rawLimit = Number.parseInt(searchParams.get('limit') ?? '', 10);
  const page =
    Number.isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, maxPage) : 1;
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, maxLimit)
      : defaultLimit;
  return { page, limit, skip: (page - 1) * limit };
}
