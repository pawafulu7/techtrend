import { diffSummaryConfig } from '@/lib/ai/extraction/prompts/diff-summary-prompt';
import type { DiffSummaryInput } from '@/lib/ai/extraction/prompts/diff-summary-prompt';
import { logger } from '@/lib/logger';

jest.mock('@/lib/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

/**
 * コード側で算出した分類結果が、LLM 応答によって覆されないことを検証する。
 *
 * プロンプトで「type を再判定しないこと」と指示するだけでは保証にならない。
 * parseResponse が入力を受け取り、topic / type / unchanged を機械的に確定させる。
 */

function makeInput(): DiffSummaryInput {
  return {
    category: 'ai',
    categoryName: 'AI',
    currentPeriod: '2026-W02',
    baselinePeriod: '2026-W01',
    currentTopics: [
      { topic: 'RAG', count: 8, articleIds: ['a1'], headlines: ['h1'] },
      { topic: 'Python', count: 6, articleIds: ['a2'], headlines: ['h2'] },
    ],
    baselineTopics: [
      { topic: 'jQuery', count: 10, articleIds: ['a3'], headlines: ['h3'] },
      { topic: 'Python', count: 5, articleIds: ['a4'], headlines: ['h4'] },
    ],
  };
}

function llmResponse(changes: unknown[]): string {
  return JSON.stringify({
    changes,
    unchanged: ['LLMが勝手に書いた値'],
    summary: 'あ'.repeat(60),
    keyTakeaways: ['要点'],
  });
}

// 実際のスキーマを通る説明（30 文字以上、禁止語なし）
const validDescription = '0→8件。検索拡張生成が実用段階に到達し、社内文書の検索で採用が進む';

describe('parseDiffSummaryResponse による分類強制', () => {
  const parse = (text: string) =>
    diffSummaryConfig.parseResponse(text, makeInput());

  it('LLM が type を書き換えてもコード側の分類が優先される', () => {
    const out = parse(
      llmResponse([
        {
          type: 'trending', // 本来 new
          topic: 'RAG',
          description: validDescription,
          significance: 'high',
        },
        {
          type: 'trending', // 本来 deprecated
          topic: 'jQuery',
          description: '10→0件(-100%)。React や Vue への移行が完了し、新規の採用が消滅',
          significance: 'low',
        },
      ])
    );

    expect(out.changes.find((c) => c.topic === 'RAG')?.type).toBe('new');
    expect(out.changes.find((c) => c.topic === 'jQuery')?.type).toBe(
      'deprecated'
    );
  });

  it('LLM が分類外のトピックを追加しても採用されない', () => {
    const out = parse(
      llmResponse([
        {
          type: 'new',
          topic: 'RAG',
          description: validDescription,
          significance: 'high',
        },
        {
          type: 'new',
          topic: '存在しないトピック',
          description: validDescription,
          significance: 'high',
        },
      ])
    );

    expect(out.changes.map((c) => c.topic)).toEqual(['RAG']);
  });

  it('description を書かなかった分類済みトピックは changes に入らない', () => {
    const out = parse(
      llmResponse([
        {
          type: 'new',
          topic: 'RAG',
          description: validDescription,
          significance: 'high',
        },
      ])
    );
    expect(out.changes.map((c) => c.topic)).toEqual(['RAG']);
  });

  it('updated は更新候補の中からのみ許可される', () => {
    const out = parse(
      llmResponse([
        {
          type: 'updated',
          topic: 'Python', // 5→6件なので更新候補
          description: '5→6件(+20%)。非同期処理の標準化でAPI開発の生産性が向上した',
          significance: 'medium',
        },
        {
          type: 'updated',
          topic: 'RAG', // 分類済み(new)なので updated にはできない
          description: validDescription,
          significance: 'high',
        },
      ])
    );

    expect(out.changes.find((c) => c.topic === 'Python')?.type).toBe('updated');
    expect(out.changes.find((c) => c.topic === 'RAG')?.type).toBe('new');
  });

  it('updated にしなかった更新候補は unchanged に回る', () => {
    const out = parse(
      llmResponse([
        {
          type: 'new',
          topic: 'RAG',
          description: validDescription,
          significance: 'high',
        },
      ])
    );

    expect(out.unchanged).toContain('Python');
    expect(out.unchanged).not.toContain('LLMが勝手に書いた値');
  });

  it('LLM が書いた description と significance は保持される', () => {
    const out = parse(
      llmResponse([
        {
          type: 'new',
          topic: 'RAG',
          description: validDescription,
          significance: 'high',
        },
      ])
    );

    const rag = out.changes.find((c) => c.topic === 'RAG');
    expect(rag?.description).toBe(validDescription);
    expect(rag?.significance).toBe('high');
  });
});

describe('parseDiffSummaryResponse による欠落の検出（issue #655）', () => {
  const warn = logger.warn as jest.Mock;

  beforeEach(() => {
    warn.mockClear();
  });

  const parse = (text: string, input: DiffSummaryInput = makeInput()) =>
    diffSummaryConfig.parseResponse(text, input);

  // 分類済み 1 件（RAG: new）と更新候補 1 件（Python: 5→6件）だけを持つ入力
  function makeInputWithOneClassified(): DiffSummaryInput {
    return {
      ...makeInput(),
      currentTopics: [
        { topic: 'RAG', count: 8, articleIds: ['a1'], headlines: ['h1'] },
        { topic: 'Python', count: 6, articleIds: ['a2'], headlines: ['h2'] },
      ],
      baselineTopics: [
        { topic: 'Python', count: 5, articleIds: ['a4'], headlines: ['h4'] },
      ],
    };
  }

  it('分類済みトピックの一部を落とした応答は採用し、落としたトピックを warn に残す', () => {
    const out = parse(
      llmResponse([
        {
          type: 'new',
          topic: 'RAG',
          description: validDescription,
          significance: 'high',
        },
      ])
    );

    expect(out.changes.map((c) => c.topic)).toEqual(['RAG']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'ai',
        droppedCount: 1,
        classifiedCount: 2,
        droppedTopics: ['jQuery'],
      }),
      'LLM omitted classified topics from diff summary'
    );
  });

  it('分類済みトピックを全部落とした応答は例外になる', () => {
    expect(() => parse(llmResponse([]))).toThrow(
      'LLM response omitted all 2 classified topics'
    );
  });

  it('分類済みを落として更新候補だけ返した応答は例外になる', () => {
    expect(() =>
      parse(
        llmResponse([
          {
            type: 'updated',
            topic: 'Python',
            description: '5→6件(+20%)。非同期処理の標準化でAPI開発の生産性が向上した',
            significance: 'medium',
          },
        ]),
        makeInputWithOneClassified()
      )
    ).toThrow('LLM response omitted all 1 classified topics');
  });

  it('分類済みトピックを全部書いた応答では warn を出さない', () => {
    parse(
      llmResponse([
        {
          type: 'new',
          topic: 'RAG',
          description: validDescription,
          significance: 'high',
        },
        {
          type: 'deprecated',
          topic: 'jQuery',
          description: '10→0件(-100%)。React や Vue への移行が完了し、新規の採用が消滅',
          significance: 'low',
        },
      ])
    );

    expect(warn).not.toHaveBeenCalled();
  });

  it('分類済みトピックが無い入力では、changes が空でも例外にしない', () => {
    const input: DiffSummaryInput = {
      ...makeInput(),
      currentTopics: [
        { topic: 'Python', count: 6, articleIds: ['a2'], headlines: ['h2'] },
      ],
      baselineTopics: [
        { topic: 'Python', count: 5, articleIds: ['a4'], headlines: ['h4'] },
      ],
    };

    const out = parse(llmResponse([]), input);

    expect(out.changes).toEqual([]);
    expect(out.unchanged).toEqual(['Python']);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('parseDiffSummaryResponse による使えない項目の除外', () => {
  const warn = logger.warn as jest.Mock;
  const topics = ['RAG', 'MCP', 'Rust', 'Bun'];

  // 分類済み 4 件（すべて new）と更新候補 1 件（Python）
  const input: DiffSummaryInput = {
    ...makeInput(),
    currentTopics: [
      ...topics.map((topic) => ({
        topic,
        count: 8,
        articleIds: [`${topic}-1`, `${topic}-2`, `${topic}-3`],
        headlines: ['h'],
      })),
      { topic: 'Python', count: 6, articleIds: ['py-1'], headlines: ['h'] },
    ],
    baselineTopics: [
      { topic: 'Python', count: 5, articleIds: ['py-0'], headlines: ['h'] },
    ],
  };
  const change = (topic: string, description = validDescription, type = 'new') => ({
    type,
    topic,
    description,
    significance: 'high',
  });
  const banned = '0→8件。検索拡張生成への注目が集まり、導入の検討が進む状況にある';
  const parse = (changes: unknown[]) =>
    diffSummaryConfig.parseResponse(llmResponse(changes), input);

  beforeEach(() => warn.mockClear());

  it.each([
    ['禁止語を含む', banned],
    ['短すぎる', '0→8件。採用が進む'],
  ])('description が%s項目だけを落とし、残りは採用する', (_name, description) => {
    const out = parse([
      change('RAG', description),
      ...topics.slice(1).map((t) => change(t)),
    ]);

    expect(out.changes.map((c) => c.topic)).toEqual(['MCP', 'Rust', 'Bun']);
    expect(out.unchanged).not.toContain('RAG');
    expect(diffSummaryConfig.schema.safeParse(out).success).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ invalidCount: 1, adoptedCount: 3, invalidTopics: ['RAG'] }),
      'Dropped invalid changes from diff summary'
    );
  });

  it('ちょうど半分までは採用し、半分を超えて使えなければ例外にして再試行に乗せる', () => {
    const withInvalid = (n: number) => topics.map((t, i) => change(t, i < n ? banned : undefined));

    expect(parse(withInvalid(2)).changes.map((c) => c.topic)).toEqual(['Rust', 'Bun']);
    expect(() => parse(withInvalid(3))).toThrow(
      'LLM response had 3 invalid changes (1 valid)'
    );
  });

  it('分類済みが使えないものばかりなら、更新候補が使えても例外にする', () => {
    const python = change('Python', '5→6件(+20%)。非同期処理の標準化でAPI開発の生産性が向上した', 'updated');

    expect(() => parse([change('RAG', banned), python])).toThrow(
      'LLM response had 1 invalid changes (1 valid)'
    );
  });

  it('significance が決まった値でない項目も落とす', () => {
    const out = parse([
      { ...change('RAG'), significance: 'critical' },
      ...topics.slice(1).map((t) => change(t)),
    ]);

    expect(out.changes.map((c) => c.topic)).toEqual(['MCP', 'Rust', 'Bun']);
  });

  it('トピック名を読めない項目が混ざっても、残りは採用する', () => {
    const out = parse([null, { ...change('RAG'), topic: 1 }, ...topics.map((t) => change(t))]);

    expect(out.changes.map((c) => c.topic)).toEqual(topics);
  });

  it('使えない更新候補は、changes にも unchanged にも入れない', () => {
    const out = parse([
      ...topics.map((t) => change(t)),
      change('Python', banned, 'updated'),
    ]);

    expect(out.changes.map((c) => c.topic)).toEqual(topics);
    expect(out.unchanged).toEqual([]);
  });

  it('関連記事は応答ではなく入力から 2 件まで付け、プロンプトには記事の ID を載せない', () => {
    const out = parse([
      { ...change('RAG'), relatedArticleIds: ['made-up'] },
      ...topics.slice(1).map((t) => change(t)),
      change('Python', '5→6件(+20%)。非同期処理の標準化でAPI開発の生産性が向上した', 'updated'),
    ]);

    expect(out.changes.find((c) => c.topic === 'RAG')?.relatedArticleIds).toEqual([
      'RAG-1',
      'RAG-2',
    ]);
    expect(out.changes.find((c) => c.topic === 'Python')?.relatedArticleIds).toEqual(['py-1']);

    const prompt = diffSummaryConfig.buildPrompt(input);
    expect(prompt).toContain('RAG');
    expect(prompt).not.toMatch(/RAG-1|py-1|articleIds|relatedArticleIds/);
  });
});
