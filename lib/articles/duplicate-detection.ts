/**
 * 記事の重複検出ユーティリティ
 */

// 日本語の正規化（全角/半角、カタカナ/ひらがなの統一）
function normalizeJapanese(text: string): string {
  // 全角英数字を半角に変換
  let normalized = text.replace(/[Ａ-Ｚａ-ｚ０-９]/g, (s) =>
    String.fromCharCode(s.charCodeAt(0) - 0xfee0)
  );

  // カタカナをひらがなに変換（比較用）
  normalized = normalized.replace(/[\u30A1-\u30FA]/g, (match) =>
    String.fromCharCode(match.charCodeAt(0) - 0x60)
  );

  // 句読点や記号を統一
  normalized = normalized
    .replace(/[「」『』【】〔〕《》〈〉]/g, '')
    .replace(/[・、。！？]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  return normalized;
}

// レーベンシュタイン距離を計算
function levenshteinDistance(str1: string, str2: string): number {
  const m = str1.length;
  const n = str2.length;
  const dp: number[][] = Array(m + 1)
    .fill(null)
    .map(() => Array(n + 1).fill(0));

  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (str1[i - 1] === str2[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = Math.min(
          dp[i - 1][j] + 1, // 削除
          dp[i][j - 1] + 1, // 挿入
          dp[i - 1][j - 1] + 1 // 置換
        );
      }
    }
  }

  return dp[m][n];
}

// タイトルの類似度を計算（0-1の範囲）
export function calculateTitleSimilarity(
  title1: string,
  title2: string
): number {
  const norm1 = normalizeJapanese(title1);
  const norm2 = normalizeJapanese(title2);

  // 完全一致
  if (norm1 === norm2) return 1.0;

  // レーベンシュタイン距離ベースの類似度
  const distance = levenshteinDistance(norm1, norm2);
  const maxLength = Math.max(norm1.length, norm2.length);
  const similarity = 1 - distance / maxLength;

  return Math.max(0, similarity);
}

// 共通キーワードの抽出
function extractKeywords(title: string): Set<string> {
  const normalized = normalizeJapanese(title);
  // 2文字以上の単語を抽出
  const words = normalized.split(/\s+/).filter((word) => word.length >= 2);
  return new Set(words);
}

// キーワードベースの類似度
export function calculateKeywordSimilarity(
  title1: string,
  title2: string
): number {
  const keywords1 = extractKeywords(title1);
  const keywords2 = extractKeywords(title2);

  if (keywords1.size === 0 || keywords2.size === 0) return 0;

  const intersection = new Set([...keywords1].filter((x) => keywords2.has(x)));
  const union = new Set([...keywords1, ...keywords2]);

  return intersection.size / union.size; // Jaccard係数
}

// 版番号（点を含む数字の並びと、続くプレリリースの識別子）。例: v8.1.2・8.1.0.rc1・2.0.0-beta.1
const VERSION_PATTERN =
  /v?(\d+(?:\.\d+)+(?:[.-]?(?:alpha|beta|rc|pre)[.-]?\d*)?)/gi;

/**
 * 版番号だけが違うタイトルか（例: 「Rails 8.1.2 リリース」と「Rails 8.1.1 リリース」）。
 * 版を置き換えた形が一致し、版の並びが違うときに true。見出しを縮めただけの同じ記事
 * （「Node.js v22.1 on Ubuntu 22.04: …」と「Node.js v22.1 on Ubuntu: …」）は形が一致しないので false
 */
function isVersionOnlyDifference(title1: string, title2: string): boolean {
  // normalizeJapanese は全角数字を半角にするが全角ピリオドは残すので、版番号の中の「．」も半角にする
  const norm1 = normalizeJapanese(title1).replace(/．/g, '.');
  const norm2 = normalizeJapanese(title2).replace(/．/g, '.');
  // 区切りごとの 0 埋めはそろえる（2026.11.09 と 2026.11.9 は同じ日付。版番号として違うとはみなさない）
  const unpad = (version: string) => version.replace(/(^|\.)0+(?=\d)/g, '$1');
  const versions1 = [...norm1.matchAll(VERSION_PATTERN)].map((m) =>
    unpad(m[1])
  );
  const versions2 = [...norm2.matchAll(VERSION_PATTERN)].map((m) =>
    unpad(m[1])
  );
  if (versions1.length === 0 || versions2.length === 0) return false;
  return (
    norm1.replace(VERSION_PATTERN, 'VERSION') ===
      norm2.replace(VERSION_PATTERN, 'VERSION') &&
    versions1.join(',') !== versions2.join(',')
  );
}

// 「〜について」「〜の話」などの接尾辞（付いていても同じ記事として比べる）
const TOPIC_SUFFIX = /(について|の話|のこと|に関して)$/;

// 何番目かを表す部分。数字（号・回・連番・年・日付）・漢数字（第十二回）と、前編・後編・その2 などの目印。
// normalizeJapanese の後に使う（全角の数字は半角に、カタカナはひらがなになっている）。
// 漢数字は「一覧」「九州」などの語にも入るが、除いた残りが完全に一致するときだけ使うので、別の題とは取り違えない
const SEQUENCE_TOKEN =
  /\d+|[〇一二三四五六七八九十百千]+|前編|中編|後編|前半|後半|上巻|中巻|下巻|その(?:\d+|[〇一二三四五六七八九十百千]+)/g;

const KANJI_DIGITS: Record<string, number> = {
  〇: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const KANJI_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

/**
 * 漢数字を算用数字の文字列に直す。十・百・千を含む書き方（十二・二十・千二百）は位を足し、含まない書き方
 * （二〇二六）は位取りとして読む
 */
function kanjiToNumber(kanji: string): string {
  const chars = [...kanji];
  if (!chars.some((char) => char in KANJI_UNITS)) {
    return String(Number(chars.map((char) => KANJI_DIGITS[char]).join('')));
  }
  let total = 0;
  let digit: number | null = null;
  for (const char of chars) {
    if (char in KANJI_UNITS) {
      total += (digit ?? 1) * KANJI_UNITS[char];
      digit = null;
    } else {
      digit = KANJI_DIGITS[char];
    }
  }
  return String(total + (digit ?? 0));
}

/** 番号を比べる形にそろえる。0 埋め（第01号）と漢数字（第一回・その二）は算用数字の番号にする */
function normalizeSequenceNumber(token: string): string {
  if (/^\d+$/.test(token)) return token.replace(/^0+(?=\d)/, '');
  if (/^[〇一二三四五六七八九十百千]+$/.test(token))
    return kanjiToNumber(token);
  return token;
}

/** 目印の 1 つを比べる形にそろえる（その二 は その2 に） */
function normalizeSequenceToken(token: string): string {
  return token.startsWith('その')
    ? `その${normalizeSequenceNumber(token.slice(2))}`
    : normalizeSequenceNumber(token);
}

/** 何番目かの目印の並び。書き方だけが違う同じ番号（第01号と第1号、第一回と第1回）は同じ目印として比べる */
function sequenceTokens(text: string): string {
  return (text.match(SEQUENCE_TOKEN) ?? [])
    .map(normalizeSequenceToken)
    .join(',');
}

/** 接尾辞を除き、番号の書き方（0 埋め・漢数字）をそろえた題。番号そのものは残す（最後の比較に使う） */
function canonicalTitle(title: string): string {
  return normalizeJapanese(title)
    .replace(TOPIC_SUFFIX, '')
    .replace(SEQUENCE_TOKEN, normalizeSequenceToken);
}

/**
 * 何番目かだけが違うタイトルか（例: 「This Week in Rust 512」と「513」、「〜 前編」と「〜 後編」、
 * 「〜 入門」と「〜 入門 その2」、「2026年の〜」と「2025年の〜」）。連載や号の別の回で、同じ記事ではない。
 * 数字と目印を除いた残り（接尾辞も除く）が一致し、数字と目印の並びが違うときに true。
 * 見出しを縮めただけの同じ記事（「Node.js v22.1 on Ubuntu 22.04: …」と「Node.js v22.1 on Ubuntu: …」）は、
 * 残りが一致しないので false（今までどおり類似度で判定する）
 */
function isSequenceOnlyDifference(title1: string, title2: string): boolean {
  const norm1 = normalizeJapanese(title1).replace(TOPIC_SUFFIX, '');
  const norm2 = normalizeJapanese(title2).replace(TOPIC_SUFFIX, '');
  if (sequenceTokens(norm1) === sequenceTokens(norm2)) return false;
  const rest = (text: string) =>
    text.replace(SEQUENCE_TOKEN, ' ').replace(/\s+/g, ' ').trim();
  if (rest(norm1) === rest(norm2)) return true;
  // 番号の飾りや記号だけが違う続きの回（「512」と「#513!」、「第12回 〜」と「【第13回】〜」）も別の回にする。
  // 記号と空白はすべて除いて比べる（normalizeJapanese は【】を空白にせずに消すので、空白の有無も揃わない）。
  // ただし番号の数が同じときだけ。見出しを縮めて番号の塊ごと消した同じ記事（「〜 on Ubuntu 22.04: 〜」と
  // 「〜 on Ubuntu: 〜」）まで別の回にしないように
  const countTokens = (text: string) =>
    (text.match(SEQUENCE_TOKEN) ?? []).length;
  const letters = (text: string) =>
    text.replace(SEQUENCE_TOKEN, '').replace(/[^\p{L}\p{N}]/gu, '');
  return (
    countTokens(norm1) === countTokens(norm2) &&
    letters(norm1) === letters(norm2)
  );
}

// 総合的な重複判定
export function isDuplicate(
  title1: string,
  title2: string,
  threshold: number = 0.8
): boolean {
  // 版だけが違うタイトルは別のリリース、何番目かだけが違うタイトルは別の回
  // （文字の類似度が高くても重複にしない。収集は直近の全ソースの題と比べて捨てるので、連載の続きを落とさない）
  if (isVersionOnlyDifference(title1, title2)) return false;
  if (isSequenceOnlyDifference(title1, title2)) return false;

  // タイトルの類似度
  const titleSim = calculateTitleSimilarity(title1, title2);
  if (titleSim >= threshold) return true;

  // キーワードの類似度（より厳しい閾値）
  const keywordSim = calculateKeywordSimilarity(title1, title2);
  if (keywordSim >= 0.7) return true;

  // 「〜について」「〜の話」などの接尾辞を除き、番号の書き方をそろえて比較する（「第十二回」と「第12回」は
  // 短い題だと類似度が低いので、ここで同じ回にする）。以前は番号と日付も置き換えて比べていたが、
  // 何番目かだけが違う組は上で別の記事にしている
  return canonicalTitle(title1) === canonicalTitle(title2);
}

// 記事グループから重複を除外
export function removeDuplicates<
  T extends { title: string; publishedAt: Date | string },
>(articles: T[]): T[] {
  const result: T[] = [];

  for (const article of articles) {
    const isDup = result.some((existing) =>
      isDuplicate(existing.title, article.title)
    );

    if (!isDup) {
      result.push(article);
    }
  }

  // 公開日時でソート（新しい順）
  return result.sort((a, b) => {
    const dateA = new Date(a.publishedAt).getTime();
    const dateB = new Date(b.publishedAt).getTime();
    return dateB - dateA;
  });
}
