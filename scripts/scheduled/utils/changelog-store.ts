/**
 * 変更履歴（ChangelogVersion / ChangelogEntry）の保存。collect-changelog.ts が毎日呼ぶ。
 *
 * 変更履歴は毎日全文を取り直すが、変わるのは新しい版と、書き足された直近の版だけ。全部の版を消して
 * 作り直すと、変わっていない数百の版にも 1 版ずつ書き込みが走る（数百版 × 数往復で約 7 分かかっていた）ので、
 * 保存済みの内容をまとめて読み、違う版だけを書く。
 */
import type { PrismaClient } from '@/lib/prisma-exports';
import type { ParsedVersion } from '@/lib/changelog/parser';

export interface TranslatedEntry {
  titleJa: string;
  contentJa: string;
}

const savedEntrySelect = {
  content: true,
  titleJa: true,
  contentJa: true,
  category: true,
  orderIndex: true,
} as const satisfies Record<keyof EntryData, true>;

interface EntryData {
  content: string;
  titleJa: string | null;
  contentJa: string | null;
  category: ParsedVersion['entries'][number]['category'];
  orderIndex: number;
}

export interface SavedVersion {
  id: string;
  version: string;
  sortOrder: number;
  /** orderIndex の順 */
  entries: EntryData[];
}

type ChangelogDb = Pick<
  PrismaClient,
  'changelogVersion' | 'changelogEntry' | '$transaction'
>;

/** 保存済みの版と項目を全部読む */
export async function loadSavedVersions(
  db: Pick<ChangelogDb, 'changelogVersion'>,
  projectId: string
): Promise<SavedVersion[]> {
  return db.changelogVersion.findMany({
    where: { projectId },
    select: {
      id: true,
      version: true,
      sortOrder: true,
      entries: { select: savedEntrySelect, orderBy: { orderIndex: 'asc' } },
    },
    // 同じ文の項目に違う訳が残っていても、どの訳を引き継ぐかが実行ごとに変わらないように
    orderBy: [{ sortOrder: 'asc' }, { version: 'asc' }],
  });
}

/** 保存済みの訳（項目の原文 → 訳）。題名と本文の両方があるものだけ */
export function savedTranslations(
  saved: SavedVersion[]
): Map<string, TranslatedEntry> {
  const translations = new Map<string, TranslatedEntry>();
  for (const { entries } of saved) {
    for (const { content, titleJa, contentJa } of entries) {
      if (titleJa && contentJa) translations.set(content, { titleJa, contentJa });
    }
  }
  return translations;
}

function sameEntries(a: EntryData[], b: EntryData[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) =>
      (Object.keys(savedEntrySelect) as (keyof EntryData)[]).every(
        (key) => entry[key] === b[i][key]
      )
    )
  );
}

export interface SaveChangelogResult {
  created: number;
  updated: number;
  unchanged: number;
}

/**
 * 取り直した変更履歴を保存する。保存済みと同じ版には書き込まない。
 * 変更履歴から消えた版は残す。translations に無い項目は訳を空にして保存する
 */
export async function saveChangelogVersions(
  db: ChangelogDb,
  projectId: string,
  parsedVersions: ParsedVersion[],
  saved: SavedVersion[],
  translations: Map<string, TranslatedEntry>
): Promise<SaveChangelogResult> {
  const savedByVersion = new Map(saved.map((v) => [v.version, v]));
  const result: SaveChangelogResult = { created: 0, updated: 0, unchanged: 0 };

  // 同じ版の見出しが 2 つあれば、後の方を使う
  const versions = new Map(parsedVersions.map((v) => [v.version, v]));
  for (const { version, sortOrder, entries: parsedEntries } of versions.values()) {
    const entries: EntryData[] = parsedEntries.map((entry, orderIndex) => {
      const translated = translations.get(entry.content);
      return {
        content: entry.content,
        titleJa: translated?.titleJa || null,
        contentJa: translated?.contentJa || null,
        category: entry.category,
        orderIndex,
      };
    });

    const current = savedByVersion.get(version);
    if (!current) {
      try {
        await db.changelogVersion.create({
          data: {
            projectId,
            version,
            sortOrder,
            entries: { createMany: { data: entries } },
          },
        });
        result.created++;
      } catch (error) {
        // 重なって走った別の実行が、読んだ後に同じ版を保存した。残りの版は続ける（違いは次の実行で直る）
        if ((error as { code?: unknown } | null)?.code !== 'P2002') throw error;
        result.unchanged++;
      }
      continue;
    }

    if (current.sortOrder === sortOrder && sameEntries(current.entries, entries)) {
      result.unchanged++;
      continue;
    }

    await db.$transaction([
      db.changelogVersion.update({
        where: { id: current.id },
        data: { sortOrder },
      }),
      db.changelogEntry.deleteMany({ where: { versionId: current.id } }),
      db.changelogEntry.createMany({
        data: entries.map((entry) => ({ ...entry, versionId: current.id })),
      }),
    ]);
    result.updated++;
  }

  return result;
}
