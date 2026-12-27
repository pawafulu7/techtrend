import { prisma } from '@/lib/prisma';
import type { Prisma } from '@/lib/prisma-exports';
import { summarizeError } from '@/lib/utils/sanitize-error';

/**
 * タグの統合のトランザクションの待ち時間と制限時間。
 * Prisma の既定（maxWait 2 秒、timeout 5 秒）では、記事数の多いタグの統合や、
 * FOR UPDATE でのロック待ちで時間切れになり、統合が毎回取り消されるため。
 */
const MERGE_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 120_000 };

/**
 * fromTag の記事と TagCategoryMapping を toTag へ移し、fromTag を消す。
 * @returns 移した記事の件数（toTag に既に付いていた記事は数えない）
 */
async function mergeTagInto(
  tx: Prisma.TransactionClient,
  fromTagId: string,
  toTagId: string
): Promise<number> {
  // 1. 記事のリンクを付け替える（toTag が既に付いている記事は除く）
  const moved = await tx.$executeRaw`
    UPDATE "_ArticleToTag"
    SET "B" = ${toTagId}
    WHERE "B" = ${fromTagId}
    AND "A" NOT IN (
      SELECT "A" FROM "_ArticleToTag" WHERE "B" = ${toTagId}
    )
  `;

  // 2. 残ったリンク（toTag が既に付いていた記事）を消す
  await tx.$executeRaw`
    DELETE FROM "_ArticleToTag" WHERE "B" = ${fromTagId}
  `;

  // 3. TagCategoryMapping を toTag へ移す
  await tx.$executeRaw`
    INSERT INTO "TagCategoryMapping" (id, "tagId", "categoryId", "createdAt")
    SELECT gen_random_uuid()::text, ${toTagId}::text, "categoryId", NOW()
    FROM "TagCategoryMapping"
    WHERE "tagId" = ${fromTagId}::text
    AND "categoryId" NOT IN (
      SELECT "categoryId" FROM "TagCategoryMapping" WHERE "tagId" = ${toTagId}::text
    )
    ON CONFLICT DO NOTHING
  `;

  // 4. fromTag を消す（自分の TagCategoryMapping は CASCADE で消える）
  await tx.$executeRaw`
    DELETE FROM "Tag" WHERE id = ${fromTagId}
  `;

  return moved;
}

async function cleanTags() {
  console.error('🧹 タグのクリーンアップを開始します...\n');

  try {
    // 1. 空のタグを削除
    console.error('【空タグの削除】');
    const deleteResult = await prisma.$transaction(async (tx) => {
      const emptyTag = await tx.tag.findUnique({
        where: { name: '' },
        select: { id: true },
      });
      if (!emptyTag) return null;

      const count = await tx.$executeRaw`
        DELETE FROM "_ArticleToTag" WHERE "B" = ${emptyTag.id}
      `;

      await tx.tag.deleteMany({
        where: { id: emptyTag.id },
      });

      return count;
    });

    if (deleteResult !== null) {
      console.error(`✓ 空タグを削除しました (${deleteResult}件の関連を削除)`);
    } else {
      console.error('✓ 空タグは存在しません');
    }

    // 2. 大文字小文字を統一
    console.error('\n【タグの正規化】');
    const tagMappings = [
      { from: 'ai', to: 'AI' },
      { from: 'aws', to: 'AWS' },
      { from: 'javascript', to: 'JavaScript' },
      { from: 'typescript', to: 'TypeScript' },
      { from: 'react', to: 'React' },
      { from: 'vue', to: 'Vue.js' },
      { from: 'node', to: 'Node.js' },
      { from: 'nodejs', to: 'Node.js' },
      { from: 'docker', to: 'Docker' },
      { from: 'kubernetes', to: 'Kubernetes' },
      { from: 'k8s', to: 'Kubernetes' },
      { from: 'python', to: 'Python' },
      { from: 'github', to: 'GitHub' },
      { from: 'git', to: 'Git' },
    ];

    // from・to のキー（lower(name)）に当たるタグをまとめて、to の表記のタグ 1 つに寄せる。
    // 名前の完全一致で引くと、大文字小文字だけが違うタグ（#672）を見落とし、
    // lower(name) の一意制約がある DB では rename が衝突するため
    const mappingErrors: Array<{ from: string; to: string; error: unknown }> =
      [];

    for (const mapping of tagMappings) {
      try {
        const result = await prisma.$transaction(async (tx) => {
          // 行をロックする。統合の間に、消すタグへ別の要求が記事を繋ぐと、その
          // リンクがタグの削除で黙って消えるため（ロック中の接続は待たされ、
          // タグが消えていれば外部キーのエラーとして表に出る）
          const group = await tx.$queryRaw<
            Array<{ id: string; name: string; category: string | null }>
          >`
            SELECT id, name, category
            FROM "Tag"
            WHERE lower(name) IN (lower(${mapping.from}), lower(${mapping.to}))
            ORDER BY (name = ${mapping.to}) DESC,
                     (lower(name) = lower(${mapping.to})) DESC,
                     name COLLATE "C"
            FOR UPDATE
          `;
          if (group.length === 0) return null;

          // 先頭が統合先: to と完全一致 → to のキー → from のキーの順（ORDER BY のとおり）
          const target = group[0];
          let renamed = false;
          if (target.name !== mapping.to) {
            // 統合先は to のキーか、to のキーのタグが無いときの from のタグなので、
            // to に改名してもキーは衝突しない
            await tx.tag.update({
              where: { id: target.id },
              data: { name: mapping.to },
            });
            renamed = true;
          }

          let mergedArticles = 0;
          for (const source of group.slice(1)) {
            mergedArticles += await mergeTagInto(tx, source.id, target.id);
          }

          // 統合先に category が無ければ、消したタグの値を（並び順で最初のものを）引き継ぐ
          const inherited = group
            .slice(1)
            .find((tag) => tag.category)?.category;
          if (!target.category && inherited) {
            await tx.tag.update({
              where: { id: target.id },
              data: { category: inherited },
            });
          }

          return { renamed, merged: group.length - 1, mergedArticles };
        }, MERGE_TRANSACTION_OPTIONS);

        if (result && (result.renamed || result.merged > 0)) {
          console.error(
            `✓ "${mapping.from}" → "${mapping.to}": ${result.renamed ? '改名し、' : ''}${result.merged}件のタグを統合 (${result.mergedArticles}記事)`
          );
        }
      } catch (err) {
        console.error(
          `❌ "${mapping.from}" → "${mapping.to}" の処理に失敗:`,
          summarizeError(err)
        );
        mappingErrors.push({ from: mapping.from, to: mapping.to, error: err });
      }
    }

    if (mappingErrors.length > 0) {
      throw new Error(
        `タグ正規化で ${mappingErrors.length} 件のマッピングが失敗: ${mappingErrors.map((e) => `${e.from}->${e.to}`).join(', ')}`
      );
    }

    // 3. 統計情報を表示
    console.error('\n【クリーンアップ後の統計】');
    const totalTags = await prisma.tag.count();
    const totalArticles = await prisma.article.count();
    const articlesWithTags = await prisma.article.count({
      where: {
        tags: {
          some: {},
        },
      },
    });

    console.error(`- 総タグ数: ${totalTags}`);
    const taggedPercent =
      totalArticles > 0
        ? ((articlesWithTags / totalArticles) * 100).toFixed(1)
        : '0.0';
    console.error(
      `- タグ付き記事: ${articlesWithTags}/${totalArticles} (${taggedPercent}%)`
    );

    console.error('\n✅ タグのクリーンアップが完了しました');
  } catch (error) {
    console.error('❌ エラーが発生しました:', summarizeError(error, { stack: true }));
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

cleanTags()
  // DB の接続が残ると、アイドルの接続が切れるまで（約 60 秒）プロセスが終わらないので、明示的に抜ける
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((error) => {
    console.error(summarizeError(error, { stack: true }));
    process.exit(1);
  });
