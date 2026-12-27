import {
  saveChangelogVersions,
  savedTranslations,
  type SavedVersion,
} from '@/scripts/scheduled/utils/changelog-store';
import type { ParsedVersion } from '@/lib/changelog/parser';

const ja = (content: string) => ({ titleJa: `${content}の題`, contentJa: `${content}の訳` });

const parsed = (version: string, sortOrder: number, contents: string[]): ParsedVersion => ({
  version,
  sortOrder,
  entries: contents.map((content, orderIndex) => ({ content, category: 'BUGFIX', orderIndex })),
});

const saved = (version: string, sortOrder: number, contents: string[]): SavedVersion => ({
  id: `id-${version}`,
  version,
  sortOrder,
  entries: contents.map((content, orderIndex) => ({
    content,
    ...ja(content),
    category: 'BUGFIX',
    orderIndex,
  })),
});

function createDb() {
  return {
    changelogVersion: { create: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    changelogEntry: { deleteMany: jest.fn(), createMany: jest.fn() },
    $transaction: jest.fn(),
  };
}

const translationsOf = (...contents: string[]) => new Map(contents.map((c) => [c, ja(c)]));

describe('saveChangelogVersions', () => {
  it('保存済みと同じ版には何も書かず、新しい版だけを作る', async () => {
    const db = createDb();

    const result = await saveChangelogVersions(
      db as never,
      'p1',
      [parsed('2.0.0', 200, ['new']), parsed('1.0.0', 100, ['a', 'b'])],
      [saved('1.0.0', 100, ['a', 'b'])],
      translationsOf('a', 'b', 'new')
    );

    expect(result).toEqual({ created: 1, updated: 0, unchanged: 1 });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.changelogVersion.create).toHaveBeenCalledTimes(1);
    expect(db.changelogVersion.create).toHaveBeenCalledWith({
      data: {
        projectId: 'p1',
        version: '2.0.0',
        sortOrder: 200,
        entries: {
          createMany: {
            data: [{ content: 'new', ...ja('new'), category: 'BUGFIX', orderIndex: 0 }],
          },
        },
      },
    });
  });

  it.each([
    ['項目が増えた', parsed('1.0.0', 100, ['a', 'b', 'c'])],
    ['項目が減った', parsed('1.0.0', 100, ['a'])],
    ['項目の順が変わった', parsed('1.0.0', 100, ['b', 'a'])],
    ['並び順の値が変わった', parsed('1.0.0', 101, ['a', 'b'])],
  ])('%s版は、項目を作り直す', async (_name, version) => {
    const db = createDb();

    const result = await saveChangelogVersions(
      db as never,
      'p1',
      [version],
      [saved('1.0.0', 100, ['a', 'b'])],
      translationsOf('a', 'b', 'c')
    );

    expect(result).toEqual({ created: 0, updated: 1, unchanged: 0 });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.changelogEntry.deleteMany).toHaveBeenCalledWith({ where: { versionId: 'id-1.0.0' } });
    expect(db.changelogEntry.createMany).toHaveBeenCalledWith({
      data: version.entries.map(({ content }, orderIndex) => ({
        content,
        ...ja(content),
        category: 'BUGFIX',
        orderIndex,
        versionId: 'id-1.0.0',
      })),
    });
  });

  it('後から訳の付いた項目がある版は書き、訳の無い項目は空で保存する', async () => {
    const db = createDb();
    const before = saved('1.0.0', 100, ['a', 'b']);
    before.entries[0] = { ...before.entries[0], titleJa: null, contentJa: null };
    before.entries[1] = { ...before.entries[1], titleJa: null, contentJa: null };

    await saveChangelogVersions(db as never, 'p1', [parsed('1.0.0', 100, ['a', 'b'])], [before], translationsOf('a'));

    expect(db.changelogEntry.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ content: 'a', ...ja('a') }),
      expect.objectContaining({ content: 'b', titleJa: null, contentJa: null }),
    ]);
  });

  it('重なって走った別の実行が先に同じ版を作っていたら、残りの版を続けて保存する', async () => {
    const db = createDb();
    db.changelogVersion.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    );

    const result = await saveChangelogVersions(
      db as never,
      'p1',
      [parsed('2.1.0', 210, ['a']), parsed('2.0.0', 200, ['b'])],
      [],
      translationsOf('a', 'b')
    );

    expect(result).toEqual({ created: 1, updated: 0, unchanged: 1 });
  });

  it('それ以外の書き込みの失敗は、そのまま投げる', async () => {
    const db = createDb();
    db.changelogVersion.create.mockRejectedValueOnce(new Error('connection reset'));

    await expect(
      saveChangelogVersions(db as never, 'p1', [parsed('2.0.0', 200, ['a'])], [], new Map())
    ).rejects.toThrow('connection reset');
  });

  it('変更履歴から消えた版は残し、同じ版の見出しが 2 つあれば後の方を使う', async () => {
    const db = createDb();

    const result = await saveChangelogVersions(
      db as never,
      'p1',
      [parsed('1.0.0', 100, ['old']), parsed('1.0.0', 100, ['a'])],
      [saved('1.0.0', 100, ['a']), saved('0.9.0', 90, ['gone'])],
      translationsOf('a', 'old')
    );

    expect(result).toEqual({ created: 0, updated: 0, unchanged: 1 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe('savedTranslations', () => {
  it('題名と本文の両方の訳がある項目だけを引き継ぐ', () => {
    const version = saved('1.0.0', 100, ['a', 'b']);
    version.entries[1] = { ...version.entries[1], titleJa: null };

    expect([...savedTranslations([version])]).toEqual([['a', ja('a')]]);
  });
});
