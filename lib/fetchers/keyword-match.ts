/**
 * 題やカテゴリ名から技術のタグを付けるときの語の照合。
 *
 * 部分一致で照合すると、「go」が Google・algorithm に、「ai」が said・email に、「ml」が HTML に、
 * 「ios」が scenarios に、「rust」が trust に当たり、関係の無いタグが付く。付いたタグは要約の処理で
 * 足されるだけで消されないので、記事に残り続ける（開発 DB の Hacker News の Go タグの多くがこれだった）。
 *
 * 語の前は英数字でない位置、語の後は英字でない位置だけを当てる（「Node.js」の js、「AI-powered」の AI は当たる）。
 * 後ろに数字や複数形の s が続く形は同じ語として当てる（React19・Vue3・HTML5・Go1.22・LLMs）
 */

const patternCache = new Map<string, RegExp>();

function wordPattern(word: string, caseSensitive: boolean): RegExp {
  const key = `${caseSensitive ? 's' : 'i'}:${word}`;
  let pattern = patternCache.get(key);
  if (!pattern) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(
      `(?:^|[^A-Za-z0-9])${escaped}s?(?:[^A-Za-z]|$)`,
      caseSensitive ? '' : 'i'
    );
    patternCache.set(key, pattern);
  }
  return pattern;
}

/** 語として含むか（大文字小文字を区別しない） */
export function hasWord(text: string, word: string): boolean {
  return wordPattern(word, false).test(text);
}

/**
 * 語として含むか（大文字小文字を区別する）。Go・AI・ML のように、小文字では普通の英単語や
 * 別の語の一部になるものに使う（「Let's go」「said」）
 */
export function hasExactWord(text: string, word: string): boolean {
  return wordPattern(word, true).test(text);
}
