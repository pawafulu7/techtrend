-- お気に入りの一覧（利用者ごとに新しい順。非表示の記事を除く）を引くための索引。
-- 一覧の条件に記事の非表示（Article.isHidden）が入ったので、この索引が無いと、並べ替えて 20 件に絞る前に
-- 利用者のお気に入りの全件を Article と結合する。索引があれば、新しい順に辿って 20 件が揃ったところで止まる。
-- Favorite は小さい表だが、書き込みを止めないよう CONCURRENTLY で作る（この migration には
-- DO ブロックなどを入れない。入れると全体が 1 つのトランザクションで送られて失敗する）。
-- IF NOT EXISTS は付けない。CONCURRENTLY が途中で失敗して無効な索引が残ったとき、流し直しで素通りさせず、
-- 失敗で気づけるように（復旧: DROP INDEX CONCURRENTLY IF EXISTS "Favorite_userId_createdAt_idx"; の後に
-- npx prisma migrate resolve --rolled-back 20261129093000_add_favorite_user_created_at_index を流し、migrate deploy で再適用）
CREATE INDEX CONCURRENTLY "Favorite_userId_createdAt_idx" ON "Favorite"("userId", "createdAt");
