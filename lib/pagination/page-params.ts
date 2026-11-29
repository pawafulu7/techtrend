/**
 * 一覧の API が受け取る page・limit を正の整数にそろえる。
 * 数字でない値と 0 以下は既定の値にし、page と limit は上限で切る。page が 0 以下だと skip が負になって
 * Prisma が例外を投げ（500 になる）、とても大きい page では skip が Infinity や整数の範囲を超え、
 * limit に上限が無いと全件を本文ごと一度に返せてしまうため
 */
export function parsePageParams(
  searchParams: URLSearchParams,
  {
    defaultLimit = 20,
    maxLimit = 100,
    maxPage = 10_000,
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
