/**
 * 題やカテゴリ名から技術のタグを付けるときの語の照合。
 *
 * 部分一致で照合すると、「go」が Google・algorithm に、「ai」が said・email に、「ml」が HTML に、
 * 「ios」が scenarios に、「rust」が trust に当たり、関係の無いタグが付く。付いたタグは要約の処理で
 * 足されるだけで消されないので、記事に残り続ける（開発 DB の Hacker News の Go タグの多くがこれだった）。
 *
 * 語の前は英数字でない位置、語の後は英字でない位置だけを当てる（「Node.js」の js、「AI-powered」の AI は当たる）。
 * 後ろに数字が続く形は同じ語として当てる（React19・Vue3・Go1.22）。複数形の s は、大文字で書いた略語
 * （AI・ML・LLM）にだけ許す（AIs・LLMs）。小文字の語に許すと、react が「reacts（反応する）」に、
 * rust が「rusts（錆びる）」に当たる
 */

const patternCache = new Map<string, RegExp>();

function wordPattern(word: string, caseSensitive: boolean): RegExp {
  const key = `${caseSensitive ? 's' : 'i'}:${word}`;
  let pattern = patternCache.get(key);
  if (!pattern) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const plural = /^[A-Z][A-Z0-9]*$/.test(word) ? 's?' : '';
    pattern = new RegExp(
      `(?:^|[^A-Za-z0-9])${escaped}${plural}(?:[^A-Za-z]|$)`,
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

const suffixPatternCache = new Map<string, RegExp>();

/**
 * 末尾が suffix の語（suffix そのものは除く）を含むか（大文字小文字を区別しない）。nextjs・Yjs・littlejs の
 * ように、ライブラリの名前に js を続けて書いた語に使う（json は js で終わらないので当たらない）
 */
export function hasWordEndingWith(text: string, suffix: string): boolean {
  let pattern = suffixPatternCache.get(suffix);
  if (!pattern) {
    const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(
      `(?:^|[^A-Za-z0-9])[A-Za-z0-9]+${escaped}(?:[^A-Za-z]|$)`,
      'i'
    );
    suffixPatternCache.set(suffix, pattern);
  }
  return pattern.test(text);
}
