import {
  hasExactWord,
  hasWord,
  hasWordEndingWith,
} from '@/lib/fetchers/keyword-match';

describe('hasWord（大文字小文字を区別しない語の照合）', () => {
  it.each([
    ['rust 1.80 released', 'rust', true],
    ['zero trust networking', 'rust', false],
    ['building with node.js', 'js', true],
    ['js is everywhere', 'js', true],
    ['parsing json fast', 'js', false],
    ['react server components', 'react', true],
    ['a chain reaction', 'react', false],
    ['new aws region', 'aws', true],
    ['new privacy laws', 'aws', false],
    ['ios 19 is out', 'ios', true],
    ['testing scenarios', 'ios', false],
    ['AI & ML', 'ai', true],
    ['Maintainers', 'ai', false],
    // 後ろに版の数字が続いても同じ語として当てる
    ['react19 の新機能', 'react', true],
    ['vue3 入門', 'vue', true],
    ['ios17 released', 'ios', true],
    // 複数形の s は、大文字で書いた略語にだけ許す（小文字の語では reacts・rusts のような別の語に当たる）
    ['llms in production', 'LLM', true],
    ['the community reacts to the new license', 'react', false],
    ['how iron rusts', 'rust', false],
  ])('%s に %s は %s', (text, word, expected) => {
    expect(hasWord(text, word)).toBe(expected);
  });

  it('正規表現の記号を含む語も文字どおりに照合する', () => {
    expect(hasWord('learning c++ today', 'c++')).toBe(true);
    expect(hasWord('learning cxx today', 'c++')).toBe(false);
  });
});

describe('hasExactWord（大文字小文字を区別する語の照合）', () => {
  it.each([
    ['Go 1.24 is released', 'Go', true],
    ['Writing a compiler in Go', 'Go', true],
    ["Let's go to the moon", 'Go', false],
    ['Google releases new papers', 'Go', false],
    ['A Deterministic Subexponential-Time Algorithm', 'Go', false],
    ['AI-powered code review', 'AI', true],
    ['Why I said no', 'AI', false],
    ['HTML forms in 2026', 'ML', false],
    ['Go1.22 is out', 'Go', true],
    ['Gopher conference', 'Go', false],
    ['AIs that write code', 'AI', true],
    // 語の一部の AI は当てない（GenAI は呼び出し側で語として照合する）
    ['GenAI in production', 'AI', false],
  ])('%s に %s は %s', (text, word, expected) => {
    expect(hasExactWord(text, word)).toBe(expected);
  });
});

describe('hasWordEndingWith（末尾が指定の文字の語の照合）', () => {
  it.each([
    ['nextjs 15 released', true],
    ['Yjs internals', true],
    ['LittleJS: a tiny game engine', true],
    // json は js で終わらない
    ['parsing json fast', false],
    ['GeoJSON tools', false],
    // js そのものは hasWord で照合する（この関数は js の前に文字のある語だけ）
    ['js is everywhere', false],
  ])('%s に js で終わる語は %s', (text, expected) => {
    expect(hasWordEndingWith(text, 'js')).toBe(expected);
  });
});
