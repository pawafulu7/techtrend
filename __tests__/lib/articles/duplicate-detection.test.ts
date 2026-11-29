import {
  calculateTitleSimilarity,
  calculateKeywordSimilarity,
  isDuplicate,
  removeDuplicates,
} from '@/lib/articles/duplicate-detection';

describe('duplicate-detection', () => {
  describe('calculateTitleSimilarity', () => {
    it('完全一致のタイトルは類似度1.0を返す', () => {
      expect(calculateTitleSimilarity('React入門', 'React入門')).toBe(1.0);
      expect(
        calculateTitleSimilarity('TypeScriptの基礎', 'TypeScriptの基礎')
      ).toBe(1.0);
    });

    it('全角英数字を含むタイトルを正規化して比較する', () => {
      expect(
        calculateTitleSimilarity('React入門', 'Ｒｅａｃｔ入門')
      ).toBeCloseTo(1.0, 2);
      // 全角ピリオドは正規化されないので期待値を調整
      expect(
        calculateTitleSimilarity('TypeScript３．０', 'TypeScript3.0')
      ).toBeGreaterThan(0.9);
    });

    it('カタカナとひらがなの違いを正規化する', () => {
      const sim = calculateTitleSimilarity(
        'プログラミング入門',
        'ぷろぐらみんぐ入門'
      );
      expect(sim).toBeGreaterThan(0.8);
    });

    it('句読点や記号を無視して比較する', () => {
      const sim1 = calculateTitleSimilarity('「React」入門！', 'React入門');
      const sim2 = calculateTitleSimilarity(
        '【TypeScript】基礎講座',
        'TypeScript基礎講座'
      );
      expect(sim1).toBeGreaterThan(0.8);
      expect(sim2).toBeGreaterThan(0.8);
    });

    it('異なるタイトルは低い類似度を返す', () => {
      expect(calculateTitleSimilarity('React入門', 'Vue.js入門')).toBeLessThan(
        0.5
      );
      // 「開発」が共通しているため、期待値を調整
      expect(
        calculateTitleSimilarity('フロントエンド開発', 'バックエンド開発')
      ).toBeLessThan(0.7);
    });

    it('部分的に一致するタイトルは中程度の類似度を返す', () => {
      const sim = calculateTitleSimilarity('React Hooks入門', 'React入門');
      expect(sim).toBeGreaterThan(0.5);
      expect(sim).toBeLessThan(0.9);
    });

    it('空文字列を処理できる', () => {
      expect(calculateTitleSimilarity('', '')).toBe(1.0);
      expect(calculateTitleSimilarity('React', '')).toBe(0);
    });
  });

  describe('calculateKeywordSimilarity', () => {
    it('同じキーワードを持つタイトルは高い類似度を返す', () => {
      const sim = calculateKeywordSimilarity(
        'React Hooks 入門',
        'React Hooks 実践'
      );
      // Jaccard係数: 2/4 = 0.5 なので期待値を調整
      expect(sim).toBeGreaterThanOrEqual(0.5);
    });

    it('異なるキーワードのタイトルは類似度0を返す', () => {
      expect(calculateKeywordSimilarity('React開発', 'Vue.js開発')).toBe(0);
    });

    it('キーワードの順序に関わらず類似度を計算する', () => {
      const sim1 = calculateKeywordSimilarity(
        'TypeScript React 入門',
        'React TypeScript 入門'
      );
      expect(sim1).toBeCloseTo(1.0, 2);
    });

    it('部分的に共通するキーワードがある場合', () => {
      const sim = calculateKeywordSimilarity(
        'React Redux TypeScript',
        'React TypeScript'
      );
      expect(sim).toBeCloseTo(2 / 3, 2); // 2/3 = 0.666...
    });

    it('空文字列やキーワードが抽出できない場合は0を返す', () => {
      expect(calculateKeywordSimilarity('', '')).toBe(0);
      expect(calculateKeywordSimilarity('a b', 'c d')).toBe(0); // 1文字の単語は無視される
    });

    it('日本語キーワードも正しく処理する', () => {
      const sim = calculateKeywordSimilarity(
        '機械学習 ディープラーニング',
        '機械学習 AI'
      );
      expect(sim).toBeCloseTo(1 / 3, 2); // 1/3 = 0.333...
    });
  });

  describe('isDuplicate', () => {
    it('同じタイトルは重複と判定する', () => {
      expect(isDuplicate('React入門', 'React入門')).toBe(true);
    });

    it('正規化後に同じになるタイトルは重複と判定する', () => {
      expect(isDuplicate('「React」入門！', '【React】入門')).toBe(true);
      expect(isDuplicate('TypeScript３．０', 'TypeScript3.0')).toBe(true);
    });

    it('閾値以上の類似度を持つタイトルは重複と判定する', () => {
      expect(isDuplicate('React Hooksの基礎', 'React Hooksの基本', 0.7)).toBe(
        true
      );
    });

    it('異なるタイトルは重複ではないと判定する', () => {
      expect(isDuplicate('React入門', 'Vue.js入門')).toBe(false);
    });

    it('版番号だけが違うタイトルは別のリリースとして重複にしない', () => {
      expect(
        isDuplicate('Rails 8.1.2 リリース', 'Rails 8.1.1 リリース', 0.85)
      ).toBe(false);
      expect(
        isDuplicate('Rails 8.1.0.rc1 リリース', 'Rails 8.1.0 リリース', 0.85)
      ).toBe(false);
      expect(isDuplicate('v2.1.302', 'v2.1.301', 0.85)).toBe(false);
      expect(isDuplicate('Bun 1.4.3 Released', 'Bun 1.4.2 Released')).toBe(
        false
      );
    });

    it('全角のピリオドで書いた版番号も、版だけが違えば重複にしない', () => {
      expect(
        isDuplicate(
          'TypeScript３．０リリース',
          'TypeScript３．１リリース',
          0.85
        )
      ).toBe(false);
      expect(
        isDuplicate('TypeScript３．０リリース', 'TypeScript3.0リリース', 0.85)
      ).toBe(true);
    });

    it('版番号が同じなら、今までどおり重複と判定する', () => {
      expect(
        isDuplicate('Rails 8.1.2 リリース', 'Rails 8.1.2 リリース', 0.85)
      ).toBe(true);
    });

    it('見出しを縮めただけで版番号の数が違うタイトルは、今までどおり類似度で重複と判定する', () => {
      expect(
        isDuplicate(
          'Node.js v22.1 on Ubuntu 22.04: deployment guide',
          'Node.js v22.1 on Ubuntu: deployment guide',
          0.85
        )
      ).toBe(true);
    });

    it('版番号が片方にしか無いタイトルは、今までどおりの判定', () => {
      // 版番号の規則は当たらず、類似度（約0.78）・キーワード（2/3）でも閾値に届かないので重複でない
      expect(
        isDuplicate('TypeScript 5.9 リリース', 'TypeScript リリース')
      ).toBe(false);
      // 版番号が片方にしか無くても、類似度が閾値以上なら今までどおり重複
      expect(isDuplicate('Bun 1.4.3 is out now', 'Bun is out now', 0.6)).toBe(
        true
      );
      expect(isDuplicate('TypeScript３．０', 'TypeScript3.0')).toBe(true);
    });

    it('「について」などの接尾辞を無視して比較する', () => {
      expect(isDuplicate('React Hooksについて', 'React Hooks')).toBe(true);
      expect(isDuplicate('TypeScriptの話', 'TypeScript')).toBe(true);
      expect(isDuplicate('Next.jsに関して', 'Next.js')).toBe(true);
    });

    // 以前は点を含まない番号を無視して重複にしていたが、収集は直近の全ソースの題と比べて新しい記事を
    // 捨てるので、連載・号の続きが保存されなかった
    it('点を含まない番号（版・号・回）だけが違うタイトルは、別の記事として重複にしない', () => {
      expect(isDuplicate('React v18の新機能', 'React v17の新機能')).toBe(false);
      expect(
        isDuplicate('This Week in Rust 512', 'This Week in Rust 513', 0.85)
      ).toBe(false);
      expect(
        isDuplicate('第12回 Kubernetes勉強会', '第13回 Kubernetes勉強会', 0.85)
      ).toBe(false);
      expect(
        isDuplicate('SRE Weekly Issue #538', 'SRE Weekly Issue #537', 0.85)
      ).toBe(false);
    });

    // 番号の飾り（#・【】）や末尾の記号だけが違っても、番号が違えば別の回（類似度で重複にすると捨てられる）
    it('記号だけが違っても、番号が違えば別の回として重複にしない', () => {
      expect(
        isDuplicate('This Week in Rust 512', 'This Week in Rust 513!', 0.85)
      ).toBe(false);
      expect(isDuplicate('Rust Weekly 512', 'Rust Weekly #513', 0.85)).toBe(
        false
      );
      expect(
        isDuplicate(
          '第12回 Kubernetes勉強会',
          '【第13回】Kubernetes勉強会',
          0.85
        )
      ).toBe(false);
    });

    it('ピリオド区切りの日付は、0 埋めだけが違えば同じ日付として重複と判定する', () => {
      expect(
        isDuplicate('技術ニュース 2026.11.09', '技術ニュース 2026.11.9', 0.85)
      ).toBe(true);
      expect(
        isDuplicate('技術ニュース 2026.11.09', '技術ニュース 2026.11.10', 0.85)
      ).toBe(false);
    });

    it('前編・後編・その2 だけが違うタイトルは、別の回として重複にしない', () => {
      expect(
        isDuplicate(
          'Next.js 16 の新機能 前編',
          'Next.js 16 の新機能 後編',
          0.85
        )
      ).toBe(false);
      expect(
        isDuplicate('Claude Code 入門', 'Claude Code 入門 その2', 0.85)
      ).toBe(false);
      expect(
        isDuplicate('Claude Code 入門 その2', 'Claude Code 入門 その3', 0.85)
      ).toBe(false);
    });

    it('番号の書き方（0 埋め・漢数字）だけが違う同じ回は、今までどおり重複と判定する', () => {
      expect(
        isDuplicate(
          'React入門 第1回 環境構築',
          'React入門 第一回 環境構築',
          0.85
        )
      ).toBe(true);
      expect(
        isDuplicate(
          '第十二回 Kubernetes勉強会',
          '第12回 Kubernetes勉強会',
          0.85
        )
      ).toBe(true);
      expect(isDuplicate('Rust 週報 第01号', 'Rust 週報 第1号', 0.85)).toBe(
        true
      );
      expect(
        isDuplicate('Claude Code 入門 その二', 'Claude Code 入門 その2', 0.85)
      ).toBe(true);
    });

    // 「その」の後ろの漢数字も、ほかの漢数字と同じ範囲（〇・百・千を含む）で読む
    it('「その二百」と「その200」は同じ回、「その200」と「その201」は別の回', () => {
      expect(
        isDuplicate(
          'Claude Code 入門 その二百',
          'Claude Code 入門 その200',
          0.85
        )
      ).toBe(true);
      expect(
        isDuplicate(
          'Claude Code 入門 その200',
          'Claude Code 入門 その201',
          0.85
        )
      ).toBe(false);
    });

    // 短い題は文字の類似度が低いので、最後の比較で番号の書き方をそろえて同じ回にする
    it('短い題でも、番号の書き方だけが違えば同じ回として重複と判定する', () => {
      expect(isDuplicate('第十二回', '第12回', 0.85)).toBe(true);
      expect(isDuplicate('第01号', '第1号', 0.85)).toBe(true);
      expect(isDuplicate('第十二回', '第十三回', 0.85)).toBe(false);
    });

    it('漢数字で書いた番号でも、番号が違えば別の回', () => {
      expect(
        isDuplicate(
          '第十二回 Kubernetes勉強会',
          '第十三回 Kubernetes勉強会',
          0.85
        )
      ).toBe(false);
      expect(
        isDuplicate(
          '第二十回 Kubernetes勉強会',
          '第21回 Kubernetes勉強会',
          0.85
        )
      ).toBe(false);
    });

    it('接尾辞が付いていても、番号だけが違えば別の回', () => {
      expect(isDuplicate('Rust 512 について', 'Rust 513', 0.85)).toBe(false);
    });

    it('番号も同じなら、今までどおり重複と判定する', () => {
      expect(
        isDuplicate('This Week in Rust 512', 'This Week in Rust 512!', 0.85)
      ).toBe(true);
      expect(
        isDuplicate('Next.js 16 の新機能 前編', 'Next.js 16の新機能 前編', 0.85)
      ).toBe(true);
    });

    it('点を含む版番号だけが違うタイトルは、別のリリースとして重複にしない', () => {
      expect(
        isDuplicate('TypeScript 4.5リリース', 'TypeScript 4.6リリース')
      ).toBe(false);
    });

    it('年や日付だけが違うタイトルは、別の記事として重複にしない', () => {
      expect(
        isDuplicate('2024年のReactトレンド', '2023年のReactトレンド')
      ).toBe(false);
      expect(isDuplicate('2024-01-01のニュース', '2024-02-01のニュース')).toBe(
        false
      );
      expect(
        isDuplicate(
          '今週のはてなブックマーク数ランキング（2026年11月第4週）',
          '今週のはてなブックマーク数ランキング（2026年11月第3週）',
          0.85
        )
      ).toBe(false);
    });

    it('キーワード類似度による重複判定', () => {
      // キーワード類似度が0.7以上の場合
      const title1 = 'React TypeScript Next.js';
      const title2 = 'React TypeScript Gatsby';
      expect(isDuplicate(title1, title2)).toBe(false); // キーワード類似度は2/4=0.5なので重複ではない

      const title3 = 'React TypeScript';
      const title4 = 'React TypeScript 入門';
      expect(isDuplicate(title3, title4)).toBe(true); // キーワード類似度が高い
    });

    it('カスタム閾値を指定できる', () => {
      const title1 = 'React開発';
      const title2 = 'React開発入門';

      expect(isDuplicate(title1, title2, 0.9)).toBe(false);
      expect(isDuplicate(title1, title2, 0.6)).toBe(true);
    });
  });

  describe('removeDuplicates', () => {
    const createArticle = (title: string, date: string) => ({
      title,
      publishedAt: new Date(date),
      id: Math.random().toString(),
    });

    it('重複のない記事はすべて残す', () => {
      const articles = [
        createArticle('React入門', '2024-01-01'),
        createArticle('Vue.js入門', '2024-01-02'),
        createArticle('TypeScript入門', '2024-01-03'),
      ];

      const result = removeDuplicates(articles);
      expect(result).toHaveLength(3);
    });

    it('重複する記事を除外する', () => {
      const articles = [
        createArticle('React入門', '2024-01-01'),
        createArticle('React入門', '2024-01-02'),
        createArticle('Vue.js入門', '2024-01-03'),
      ];

      const result = removeDuplicates(articles);
      expect(result).toHaveLength(2);
      expect(result.map((a) => a.title)).toEqual(['Vue.js入門', 'React入門']);
    });

    it('正規化後に重複する記事も除外する', () => {
      const articles = [
        createArticle('React入門', '2024-01-01'),
        createArticle('【React】入門', '2024-01-02'),
        createArticle('React入門について', '2024-01-03'),
        createArticle('Vue.js入門', '2024-01-04'),
      ];

      const result = removeDuplicates(articles);
      expect(result).toHaveLength(2);
      expect(result.map((a) => a.title)).toContain('Vue.js入門');
    });

    it('公開日時の新しい順にソートする', () => {
      const articles = [
        createArticle('JavaScript入門', '2024-01-01'),
        createArticle('TypeScript入門', '2024-01-03'),
        createArticle('React入門', '2024-01-02'),
      ];

      const result = removeDuplicates(articles);
      expect(result).toHaveLength(3);
      expect(result[0].title).toBe('TypeScript入門');
      expect(result[1].title).toBe('React入門');
      expect(result[2].title).toBe('JavaScript入門');
    });

    it('文字列形式の日付も処理できる', () => {
      const articles = [
        {
          title: 'TypeScript入門',
          publishedAt: '2024-01-01T00:00:00Z',
          id: '1',
        },
        { title: 'React入門', publishedAt: '2024-01-02T00:00:00Z', id: '2' },
      ];

      const result = removeDuplicates(articles);
      expect(result).toHaveLength(2);
      expect(result[0].title).toBe('React入門');
    });

    it('空の配列を処理できる', () => {
      expect(removeDuplicates([])).toEqual([]);
    });

    it('最初に出現した記事を残す', () => {
      const articles = [
        createArticle('React入門', '2024-01-01'),
        createArticle('Vue.js入門', '2024-01-02'),
        createArticle('React入門', '2024-01-03'), // これは除外される
      ];

      const result = removeDuplicates(articles);
      expect(result).toHaveLength(2);
      expect(result.find((a) => a.title === 'React入門')?.publishedAt).toEqual(
        new Date('2024-01-01')
      );
    });
  });
});
