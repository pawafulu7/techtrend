import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPrismaClient } from '@/lib/cli/utils/database';
import { cacheInvalidator } from '@/lib/cache/cache-invalidator';
import {
  COLLECTION_FIXED_AT,
  linksChecksum,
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

  it('消すときは --max と --expect-checksum が要る', () => {
    expect(parseArgs(['--max=1700', '--expect-checksum=5'])).toEqual({
      dryRun: false,
      max: 1700,
      expectChecksum: 5,
    });
    expect(() => parseArgs([])).toThrow('--max');
    expect(() => parseArgs(['--expect-checksum=5'])).toThrow('--max');
    expect(() => parseArgs(['--max=1700'])).toThrow('--expect-checksum');
  });

  it.each([
    ['--max='],
    ['--max=0'],
    ['--max=1.5'],
    ['--max=10oops'],
    // 数として読めても、打ち間違いと区別できない書き方
    ['--max=1e3'],
    ['--max=0x10'],
    ['--max=+5'],
    ['--max=5.0'],
    ['--max= 5'],
  ])('%s は受け付けない', (arg) => {
    expect(() => parseArgs([arg])).toThrow('--max には1以上の整数');
  });

  it('--expect-checksum は 0 以上の整数だけを受け付ける', () => {
    expect(parseArgs(['--max=10', '--expect-checksum=123456789012'])).toEqual({
      dryRun: false,
      max: 10,
      expectChecksum: 123456789012,
    });
    for (const arg of [
      '--expect-checksum=',
      '--expect-checksum=-1',
      '--expect-checksum=1.5',
      '--expect-checksum=12ab',
      '--expect-checksum=99999999999999999999',
    ]) {
      expect(() => parseArgs(['--max=10', arg])).toThrow('--expect-checksum');
    }
  });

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

  it('constructor などの名前のタグがあっても止まらず、候補にしない', () => {
    expect(
      titleSubstringOnlyTags('Google something', [
        'constructor',
        '__proto__',
        'toString',
        'Go',
      ])
    ).toEqual(['Go']);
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

  it.each([
    ['Go', 'ゴルーチンの追跡。'],
    ['Go', 'Tracing goroutines with eBPF'],
    ['AI', '軽量な拡散モデルの枠組み。'],
    ['AI', 'A.I. and social media'],
    ['Machine Learning', '機械学習の入門。'],
    ['Blockchain', '暗号通貨マイナーを配布する攻撃。'],
    ['Blockchain', 'ブロックチェーンの仕組み。'],
    ['Blockchain', 'Ethereum の検証。'],
    ['JavaScript', 'jsPDF の 70 分の 1 の大きさ。'],
  ])('%s は「%s」に話題の語が出るので残す', (tag, text) => {
    expect(tagsToRemove([tag], text)).toEqual([]);
  });

  it('対象でない名前や constructor などを渡されても止まらず、外すものに入れない', () => {
    expect(tagsToRemove(['Python', 'constructor', '__proto__'], 'x')).toEqual(
      []
    );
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
    expect(sql).toContain('INSERT INTO "_ArticleToTag" ("A", "B")');
    expect(sql).toContain("('a1', 't1')");
    expect(sql).toContain("('a''2', 't2')");
    expect(sql).toContain('ON CONFLICT DO NOTHING;');
  });

  it('無くなった記事・タグのつながりは飛ばす形にする（記事とタグの表に結合する）', () => {
    const sql = restoreSql([{ articleId: 'a1', tagId: 't1', tagName: 'Go' }]);
    expect(sql).toContain('JOIN "Article" article ON article.id = v.a');
    expect(sql).toContain('JOIN "Tag" tag ON tag.id = v.b');
  });

  it('500 件ごとに文を分ける', () => {
    const links = Array.from({ length: 501 }, (_, i) => ({
      articleId: `a${i}`,
      tagId: 't1',
      tagName: 'Go',
    }));
    expect(restoreSql(links).match(/INSERT INTO/g)).toHaveLength(2);
  });
});

describe('linksChecksum', () => {
  const a = { articleId: 'a1', tagId: 't1', tagName: 'Go' };
  const b = { articleId: 'a2', tagId: 't2', tagName: 'AI' };

  it('同じ組なら、並び順が違っても同じ値になる', () => {
    expect(linksChecksum([a, b])).toBe(linksChecksum([b, a]));
    expect(Number.isSafeInteger(linksChecksum([a, b]))).toBe(true);
  });

  it('件数が同じでも、組が違えば値が変わる', () => {
    expect(linksChecksum([a, b])).not.toBe(
      linksChecksum([a, { ...b, articleId: 'a3' }])
    );
    // 記事が同じで、タグだけが違う組
    expect(linksChecksum([a])).not.toBe(linksChecksum([{ ...a, tagId: 't2' }]));
    // 記事とタグの区切りがずれた組を、同じ組と取り違えない
    expect(
      linksChecksum([{ articleId: 'a1', tagId: 't1', tagName: 'Go' }])
    ).not.toBe(
      linksChecksum([{ articleId: 'a', tagId: '1t1', tagName: 'Go' }])
    );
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
  const texts: {
    id: string;
    summary: string | null;
    detailedSummary: string | null;
    content: string | null;
  }[] = [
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
  const transaction = jest.fn();
  const disconnect = jest.fn();
  let output: string[];
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  // 外すつながり（a1 の Go と a4 の AI）の照合値
  const expectedChecksum = linksChecksum([
    { articleId: 'a1', tagId: 'tag-go', tagName: 'Go' },
    { articleId: 'a4', tagId: 'tag-ai', tagName: 'AI' },
  ]);

  /** 記事とタグの問い合わせには rows を、要約と本文の問い合わせには id で絞った textRows を返す */
  function mockArticles(rows: typeof articles, textRows: typeof texts): void {
    findMany.mockImplementation(
      async (args: { where: { source?: unknown; id?: { in: string[] } } }) => {
        if (args.where.source) return rows;
        const ids = new Set(args.where.id?.in ?? []);
        return textRows.filter((row) => ids.has(row.id));
      }
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    process.exitCode = undefined;
    output = [];
    logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation((line: string) => void output.push(line));
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockArticles(articles, texts);
    executeRaw.mockReset();
    executeRaw.mockResolvedValue(2);
    transaction.mockImplementation(
      async (run: (tx: { $executeRaw: jest.Mock }) => Promise<number>) =>
        run({ $executeRaw: executeRaw })
    );
    // 消す文はトランザクションの中でだけ流せる（クライアントに直接の $executeRaw は置かない）
    (getPrismaClient as jest.Mock).mockReturnValue({
      article: { findMany },
      $transaction: transaction,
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

    expect(transaction).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(cacheInvalidator.onBulkImport).not.toHaveBeenCalled();
    // 照合を直す前に集めた Hacker News の記事だけを読む
    expect(findMany.mock.calls[0][0].where).toEqual({
      source: { name: 'Hacker News' },
      createdAt: { lt: COLLECTION_FIXED_AT },
    });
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
        // a1 は Go だけなので、外すとタグが無くなる。a4 には Go が残る
        'articles_tagless=1',
        `links_checksum=${expectedChecksum}`,
        'removed=0',
        'aborted=false',
      ])
    );
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('候補が無ければ、要約と本文を読まず、何も消さない', async () => {
    mockArticles(
      [{ id: 'a3', title: 'Writing a compiler in Go', tags: [go] }],
      []
    );

    await main(['--max=10', `--expect-checksum=${linksChecksum([])}`]);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(executeRaw).not.toHaveBeenCalled();
    expect(cacheInvalidator.onBulkImport).not.toHaveBeenCalled();
    expect(output).toEqual(
      expect.arrayContaining([
        'links=0',
        'articles_tagless=0',
        'removed=0',
        'aborted=false',
      ])
    );
  });

  it('題・詳しい要約・本文のどれかに話題の語が出れば残す', async () => {
    const product = 'Google turns off a product';
    mockArticles(
      [
        { id: 'd1', title: product, tags: [go] },
        { id: 'd2', title: product, tags: [go] },
        // AI は題の chain だけで付く。要約はまだ無いが、題に Anthropic がある
        { id: 'd3', title: 'Anthropic is a supply chain risk', tags: [ai] },
        { id: 'd4', title: product, tags: [go] },
        { id: 'd5', title: product, tags: [go] },
      ],
      [
        // 詳しい要約にだけ出る
        {
          id: 'd1',
          summary: '製品の提供を終える。',
          detailedSummary: 'Go のランタイムの話。',
          content: null,
        },
        // 本文にだけ出る
        {
          id: 'd2',
          summary: null,
          detailedSummary: null,
          content: 'It is written in Go.',
        },
        { id: 'd3', summary: null, detailedSummary: null, content: null },
        // どこにも出ない
        {
          id: 'd4',
          summary: '製品の提供を終える。',
          detailedSummary: '利用者への影響。',
          content: 'No mention here.',
        },
        // 要約の終わりと詳しい要約の始まりをつなげると Go に見えるが、別々の文章なので当たらない
        {
          id: 'd5',
          summary: 'the letter G',
          detailedSummary: 'o is next',
          content: null,
        },
      ]
    );

    await main(['--dry-run']);

    expect(output).toEqual(
      expect.arrayContaining([
        'links_go=2',
        'links_ai=0',
        `links_checksum=${linksChecksum([
          { articleId: 'd4', tagId: 'tag-go', tagName: 'Go' },
          { articleId: 'd5', tagId: 'tag-go', tagName: 'Go' },
        ])}`,
      ])
    );
  });

  it('数える途中で止まったら、途中までの照合値を出さない', async () => {
    findMany.mockImplementation(
      async (args: { where: { source?: unknown } }) => {
        if (args.where.source) return articles;
        throw new Error('connection lost');
      }
    );

    await expect(main(['--dry-run'])).rejects.toThrow('connection lost');

    expect(output).toEqual(
      expect.arrayContaining(['links_checksum=null', 'aborted=true'])
    );
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('キャッシュの無効化に失敗しても、消した結果は成功のまま', async () => {
    (cacheInvalidator.onBulkImport as jest.Mock).mockRejectedValueOnce(
      new Error('redis down')
    );

    await main(['--max=2', `--expect-checksum=${expectedChecksum}`]);

    expect(output).toEqual(
      expect.arrayContaining(['removed=2', 'aborted=false'])
    );
    expect(process.exitCode).toBeUndefined();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  describe('--expect-checksum（控えと同じつながりだけを消す）', () => {
    it('照合値が合えば消す', async () => {
      await main(['--max=2', `--expect-checksum=${expectedChecksum}`]);

      expect(executeRaw).toHaveBeenCalledTimes(1);
      expect(output).toEqual(
        expect.arrayContaining(['removed=2', 'aborted=false'])
      );
      expect(process.exitCode).toBeUndefined();
    });

    it('照合値が違えば、件数が上限の内でも、何も消さずに失敗で終わる', async () => {
      await main(['--max=2', `--expect-checksum=${expectedChecksum + 1}`]);

      expect(transaction).not.toHaveBeenCalled();
      expect(executeRaw).not.toHaveBeenCalled();
      expect(cacheInvalidator.onBulkImport).not.toHaveBeenCalled();
      expect(output).toEqual(
        expect.arrayContaining([
          'links=2',
          `links_checksum=${expectedChecksum}`,
          'removed=0',
          'aborted=true',
        ])
      );
      expect(process.exitCode).toBe(1);
    });
  });

  describe('--export（消す前の控え）', () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'remove-hn-tags-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('外すつながりを入れ直す SQL を、持ち主だけが読める権限で書き出す', async () => {
      const file = join(dir, 'nested', 'links.sql');

      await main(['--dry-run', `--export=${file}`]);

      const sql = readFileSync(file, 'utf8');
      expect(sql).toContain("('a1', 'tag-go')");
      expect(sql).toContain("('a4', 'tag-ai')");
      expect(sql).not.toContain("'a2'");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    });

    it('既にあるファイルに上書きするときも、持ち主だけが読める権限にする', async () => {
      const file = join(dir, 'links.sql');
      writeFileSync(file, 'old', { mode: 0o644 });

      await main(['--dry-run', `--export=${file}`]);

      expect(readFileSync(file, 'utf8')).toContain("('a1', 'tag-go')");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    });

    it('上限を超えて止まるときも、控えは書き出す', async () => {
      const file = join(dir, 'links.sql');

      await main([
        '--max=1',
        `--expect-checksum=${expectedChecksum}`,
        `--export=${file}`,
      ]);

      expect(readFileSync(file, 'utf8')).toContain("('a1', 'tag-go')");
      expect(executeRaw).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  it('消すときは、つながりだけを消して、キャッシュを消す', async () => {
    await main(['--max=2', `--expect-checksum=${expectedChecksum}`]);

    expect(transaction).toHaveBeenCalledTimes(1);
    // Prisma の既定の 5 秒より長く待つ（つながりが多いと途中で切れるため）
    expect(transaction.mock.calls[0][1].timeout).toBeGreaterThan(5000);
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
    await main(['--max=1', `--expect-checksum=${expectedChecksum}`]);

    expect(transaction).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(cacheInvalidator.onBulkImport).not.toHaveBeenCalled();
    expect(output).toEqual(
      expect.arrayContaining(['links=2', 'removed=0', 'aborted=true'])
    );
    expect(process.exitCode).toBe(1);
  });

  describe('500 件を超えるつながり（複数のまとまりに分けて消す）', () => {
    const manyArticles = Array.from({ length: 501 }, (_, i) => ({
      id: `m${i}`,
      title: 'Google turns off a product',
      tags: [go],
    }));
    const manyTexts = manyArticles.map(({ id }) => ({
      id,
      summary: '製品の提供を終える。',
      detailedSummary: null,
      content: null,
    }));
    const manyChecksum = linksChecksum(
      manyArticles.map(({ id }) => ({
        articleId: id,
        tagId: 'tag-go',
        tagName: 'Go',
      }))
    );

    it('すべてのまとまりを 1 つのトランザクションの中で消す', async () => {
      mockArticles(manyArticles, manyTexts);
      executeRaw.mockResolvedValueOnce(500).mockResolvedValueOnce(1);

      await main(['--max=501', `--expect-checksum=${manyChecksum}`]);

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(executeRaw).toHaveBeenCalledTimes(2);
      // 記事とタグの組が 500 件ぶん（値は 2 つずつ）
      expect(executeRaw.mock.calls[0][0].values).toHaveLength(1000);
      expect(executeRaw.mock.calls[1][0].values).toEqual(['m500', 'tag-go']);
      expect(cacheInvalidator.onBulkImport).toHaveBeenCalledTimes(1);
      expect(output).toEqual(
        expect.arrayContaining(['links=501', 'removed=501', 'aborted=false'])
      );
    });

    it('途中のまとまりで失敗したら、消した件数を 0 として、キャッシュを消さずに失敗で終わる', async () => {
      // 前のまとまりを戻すのは DB の役目（トランザクション）。ここでは、戻った状態と結果の行が合うことを見る
      mockArticles(manyArticles, manyTexts);
      executeRaw
        .mockResolvedValueOnce(500)
        .mockRejectedValueOnce(new Error('connection lost'));

      await expect(
        main(['--max=501', `--expect-checksum=${manyChecksum}`])
      ).rejects.toThrow('connection lost');

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(executeRaw).toHaveBeenCalledTimes(2);
      expect(cacheInvalidator.onBulkImport).not.toHaveBeenCalled();
      expect(output).toEqual(
        expect.arrayContaining(['links=501', 'removed=0', 'aborted=true'])
      );
      expect(disconnect).toHaveBeenCalledTimes(1);
    });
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
