import { CategoryClassifier } from '@/lib/articles/category-classifier';

const tagsOf = (...names: string[]) => names.map((name) => ({ name }));

describe('CategoryClassifier.classifyByTags', () => {
  it('タグがカテゴリの語と一致すれば、そのカテゴリにする', () => {
    expect(CategoryClassifier.classifyByTags(tagsOf('Go'))).toBe('backend');
    expect(CategoryClassifier.classifyByTags(tagsOf('Kubernetes'))).toBe(
      'devops'
    );
  });

  it('語の一部が重なるだけでは数えない（JavaScript の java、カテゴリの語 Web3 の一部の web）', () => {
    // 以前は javascript の中の java で backend にも 1 点が入っていた
    expect(CategoryClassifier.classifyByTags(tagsOf('JavaScript'))).toBe(
      'frontend'
    );
    // 以前は逆向きにも照合し、Web タグが web3 の一部として web3 になっていた
    expect(CategoryClassifier.classifyByTags(tagsOf('Web'))).toBeNull();
  });

  it('タグ名がカテゴリの語を語として含むときは 1 点にする（React Native の react）', () => {
    // mobile は完全一致の 3 点、frontend は react を含む 1 点
    expect(CategoryClassifier.classifyByTags(tagsOf('React Native'))).toBe(
      'mobile'
    );
  });
});

describe('CategoryClassifier.classifyByContent', () => {
  it('短い語は語として照合し、別の語の一部では数えない', () => {
    // 以前は good の go で backend、build・guide の ui で design、again の ai で ai_ml に当たっていた
    expect(
      CategoryClassifier.classifyByContent(
        'A good guide to build things again',
        'We said it before and we will say it again.'
      )
    ).toBeNull();
    expect(
      CategoryClassifier.classifyByContent(
        'A Deterministic Subexponential-Time Algorithm',
        null
      )
    ).toBeNull();
  });

  it('語として含めば数える', () => {
    expect(
      CategoryClassifier.classifyByContent('Go 1.24 is released', null)
    ).toBe('backend');
    expect(
      CategoryClassifier.classifyByContent('AI-powered code review', null)
    ).toBe('ai_ml');
  });

  it('長い語と日本語の語は部分一致のまま（cybersecurity の security、文の中の日本語）', () => {
    expect(
      CategoryClassifier.classifyByContent(
        'SAP confirms a cybersecurity incident',
        null
      )
    ).toBe('security');
    expect(
      CategoryClassifier.classifyByContent(
        '社内の脆弱性診断を自動化した話',
        null
      )
    ).toBe('security');
  });
});
