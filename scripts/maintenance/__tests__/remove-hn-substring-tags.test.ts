import { getPrismaClient } from '@/lib/cli/utils/database';
import { cacheInvalidator } from '@/lib/cache/cache-invalidator';
import {
  main,
  parseArgs,
  restoreSql,
  TAG_RULES,
  tagsToRemove,
  titleSubstringOnlyTags,
} from '../remove-hn-substring-tags';

jest.mock('@/lib/cli/utils/database');
jest.mock('@/lib/cache/cache-invalidator', () => ({
  cacheInvalidator: { onBulkImport: jest.fn() },
}));

describe('parseArgs', () => {
  it('数えるだけの実行は --max が無くてもよい', () => {
    expect(parseArgs(['--dry-run'])).toEqual({ dryRun: true });
    expect(parseArgs(['--dry-run', '--export=/tmp/links.sql'])).toEqual({
      dryRun: true,
      exportPath: '/tmp/links.sql',
    });
  });

  it('消すときは --max が要る', () => {
    expect(parseArgs(['--max=1700'])).toEqual({ dryRun: false, max: 1700 });
    expect(() => parseArgs([])).toThrow('--max');
  });

  it.each([['--max='], ['--max=0'], ['--max=1.5'], ['--max=10oops']])(
    '%s は受け付けない',
    (arg) => {
      expect(() => parseArgs([arg])).toThrow('--max には1以上の整数');
    }
  );

  it('知らない引数と空の --export は受け付けない', () => {
    expect(() => parseArgs(['--dry-run', '--force'])).toThrow('不明な引数');
    expect(() => parseArgs(['--dry-run', '--export='])).toThrow('--export');
  });
});

describe('titleSubstringOnlyTags（題だけで見た候補）', () => {
  it.each([
    ['After 20 years I turned off Google Adsense for my websites', 'Go'],
    ['Advanced Quantization Algorithm for LLMs', 'Go'],
    ['Towards trust in Emacs', 'Rust'],
    ['Anti-cybercrime laws are being weaponized', 'Cloud'],
    [
      "Don't forget these tags to make HTML work like you expect",
      'Machine Learning',
    ],
    ['Texas wins court order to suspend domain name', 'AI'],
    ['A chain reaction in the supply chain', 'React'],
    ['Parsing JSON at gigabytes per second', 'JavaScript'],
    ['Cryptography for beginners', 'Blockchain'],
  ])('%s の %s は候補になる（以前の部分一致だけで付く）', (title, tag) => {
    expect(titleSubstringOnlyTags(title, [tag])).toEqual([tag]);
  });

  it.each([
    ['Writing a compiler in Go', 'Go'],
    ['Rust 1.80 released', 'Rust'],
    ['AWS outage postmortem', 'Cloud'],
    ['AI agents in production', 'AI'],
    ['Claude.ai unavailable', 'AI'],
  ])('%s の %s は候補にならない（今の題の照合でも付く）', (title, tag) => {
    expect(titleSubstringOnlyTags(title, [tag])).toEqual([]);
  });

  it('題の部分一致では説明できないタグ（要約が付けたもの）は候補にしない', () => {
    expect(titleSubstringOnlyTags('Kubernetes release notes', ['Go'])).toEqual(
      []
    );
  });

  it('対象でないタグは候補にしない', () => {
    expect(
      titleSubstringOnlyTags('Google security database', [
        'Security',
        'Database',
        'Go',
      ])
    ).toEqual(['Go']);
  });
});

describe('tagsToRemove（要約・本文にも語が出ないものだけ外す）', () => {
  it('要約にその話題の語が出るタグは残す', () => {
    expect(tagsToRemove(['Go'], 'Go言語で書かれたコンパイラの解説。')).toEqual(
      []
    );
    expect(tagsToRemove(['Rust'], 'Rust で実装した検索エンジン。')).toEqual([]);
    expect(tagsToRemove(['Cloud'], 'クラウドの料金を見直した事例。')).toEqual(
      []
    );
  });

  it('AI は、AI という語が無くても AI の話の語が出れば残す', () => {
    expect(
      tagsToRemove(['AI'], 'Claude Code の設計を平文で記述する手法。')
    ).toEqual([]);
    expect(tagsToRemove(['AI'], '大規模言語モデルの量子化。')).toEqual([]);
  });

  it('要約にも本文にも語が出ないタグは外す', () => {
    expect(
      tagsToRemove(['Go', 'AI'], 'Google の広告を 20 年ぶりに外した話。')
    ).toEqual(['Go', 'AI']);
    expect(tagsToRemove(['Rust'], 'Emacs の信頼の仕組み（trust）。')).toEqual([
      'Rust',
    ]);
  });
});

describe('restoreSql', () => {
  it('外すつながりを入れ直す SQL を作る（引用符は二重にする）', () => {
    const sql = restoreSql([
      { articleId: 'a1', tagId: 't1', tagName: 'Go' },
      { articleId: "a'2", tagId: 't2', tagName: 'AI' },
    ]);
    expect(sql).toContain('INSERT INTO "_ArticleToTag" ("A", "B") VALUES');
    expect(sql).toContain("('a1', 't1')");
    expect(sql).toContain("('a''2', 't2')");
    expect(sql).toContain('ON CONFLICT DO NOTHING;');
  });
});

describe('main', () => {
  const go = { id: 'tag-go', name: 'Go' };
  const ai = { id: 'tag-ai', name: 'AI' };
  const articles = [
    // Go は題の Google だけで付く。要約にも Go が出ないので外す
    { id: 'a1', title: 'Google turns off a product', tags: [go] },
    // Go は題の Algorithm だけで付くが、要約に Go が出るので残す
    { id: 'a2', title: 'A new sorting Algorithm', tags: [go] },
    // 今の題の照合でも付くので候補にならない
    { id: 'a3', title: 'Writing a compiler in Go', tags: [go] },
    // AI は題の domain だけで付く。要約にも出ないので外す
    { id: 'a4', title: 'Court suspends a domain name', tags: [ai, go] },
  ];
  const texts = [
    {
      id: 'a1',
      summary: '製品の提供を終える。',
      detailedSummary: null,
      content: null,
    },
    {
      id: 'a2',
      summary: 'Go で実装した整列の手法。',
      detailedSummary: null,
      content: null,
    },
    {
      id: 'a4',
      summary: '裁判所がドメインを停止した。',
      detailedSummary: null,
      content: null,
    },
  ];
  const findMany = jest.fn();
  const executeRaw = jest.fn();
  const disconnect = jest.fn();
  let output: string[];
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    process.exitCode = undefined;
    output = [];
    logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation((line: string) => void output.push(line));
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    findMany.mockResolvedValueOnce(articles).mockResolvedValueOnce(texts);
    executeRaw.mockResolvedValue(2);
    (getPrismaClient as jest.Mock).mockReturnValue({
      article: { findMany },
      $executeRaw: executeRaw,
      $disconnect: disconnect,
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = undefined;
  });

  it('数えるだけの実行では何も消さず、件数を出す', async () => {
    await main(['--dry-run']);

    expect(executeRaw).not.toHaveBeenCalled();
    expect(cacheInvalidator.onBulkImport).not.toHaveBeenCalled();
    // 要約と本文は、題だけで見た候補の記事（a1・a2・a4）のぶんだけ読む
    expect(findMany.mock.calls[1][0].where).toEqual({
      id: { in: ['a1', 'a2', 'a4'] },
    });
    expect(output).toEqual(
      expect.arrayContaining([
        'dry_run=true',
        'scanned=4',
        'links_go=1',
        'links_ai=1',
        'links=2',
        'articles=2',
        'removed=0',
        'aborted=false',
      ])
    );
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('消すときは、つながりだけを消して、キャッシュを消す', async () => {
    await main(['--max=2']);

    expect(executeRaw).toHaveBeenCalledTimes(1);
    const sql = executeRaw.mock.calls[0][0];
    expect(sql.sql).toContain(
      'DELETE FROM "_ArticleToTag" WHERE ("A", "B") IN'
    );
    expect(sql.values).toEqual(['a1', 'tag-go', 'a4', 'tag-ai']);
    expect(cacheInvalidator.onBulkImport).toHaveBeenCalledTimes(1);
    expect(output).toEqual(
      expect.arrayContaining([
        'dry_run=false',
        'links=2',
        'removed=2',
        'aborted=false',
      ])
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('外すつながりが --max を超えたら、何も消さずに失敗で終わる', async () => {
    await main(['--max=1']);

    expect(executeRaw).not.toHaveBeenCalled();
    expect(cacheInvalidator.onBulkImport).not.toHaveBeenCalled();
    expect(output).toEqual(
      expect.arrayContaining(['links=2', 'removed=0', 'aborted=true'])
    );
    expect(process.exitCode).toBe(1);
  });

  it('対象のタグは 8 つ（計画で示したもの）', () => {
    expect(Object.keys(TAG_RULES).sort()).toEqual(
      [
        'AI',
        'Blockchain',
        'Cloud',
        'Go',
        'JavaScript',
        'Machine Learning',
        'React',
        'Rust',
      ].sort()
    );
  });
});
