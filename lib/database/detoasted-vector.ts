import { Prisma } from '@/lib/prisma-exports';

/**
 * ベクトルを、表の外（TOAST）から読み出した実体にする式。値は変わらない（長さは次元数で止まる）。
 *
 * 埋め込みは約 6KB あり、行には本体への参照だけが入る。参照のまま渡すと、距離や平均を計算するたびに本体を
 * 読み直す（記事の数 × 相手の数 × 式に出てくる回数）。OFFSET 0 を付けた副問い合わせか MATERIALIZED の CTE の
 * 中で使い、1 記事につき 1 回だけ読む（どちらも無いと、式が外側の計算に展開されて元に戻る）
 */
export function detoastedVector(column: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`subvector(${column}, 1, 16000)`;
}
