-- 本文の無い記事を、フィードから外れた後に取り直すジョブ（scripts/scheduled/retry-content-fetch.ts）の状態。
-- 毎時の収集は、フィードに載っている間しか本文を取り直さないので、一時的な失敗（429・ボット対策・時間切れ）の
-- 記事も、フィードから外れると本文の無いまま残っていた。ジョブは取り直した回数と時刻から次の間隔を決め、
-- 上限の回数で諦める。
-- 既定値が定数の NOT NULL 列と NULL 可の列の追加なので、表の書き直しは起きない。
-- Article は手元用ロールに表単位で SELECT を付けているので、列を足しても GRANT は要らない

-- AlterTable
ALTER TABLE "Article" ADD COLUMN     "contentFetchRetries" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "contentFetchRetriedAt" TIMESTAMPTZ(6);
