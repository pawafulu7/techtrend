/**
 * `/api/articles` の sources（ソースの ID か名前のカンマ区切り）の読み方。
 * 検索の条件（query-builder.ts の withSourceFilter）とキャッシュのキー（handlers/get.ts）が同じ読み方を
 * するよう、ここにまとめる。読み方が食い違うと、結果の違う要求が同じキーに入る（`sources=all,` は名前が
 * all のソースを探して 0 件になるのに、キーは sources を付けない要求と同じになり、その 0 件が全員の
 * ホームに出ていた）
 */
export type SourcesParam =
  { kind: 'all' } | { kind: 'none' } | { kind: 'list'; identifiers: string[] };

/**
 * 値がちょうど all・none のときだけ特別に扱う（大文字小文字と前後の空白は問わない）。
 * それ以外は ID か名前の並び（小文字にする）で、空の要素だけのとき（`,`）は絞り込まない
 */
export function parseSourcesParam(sources: string): SourcesParam {
  const normalized = sources.trim().toLowerCase();
  if (normalized === 'none') return { kind: 'none' };
  if (normalized === 'all') return { kind: 'all' };
  const identifiers = normalized
    .split(',')
    .map((identifier) => identifier.trim())
    .filter(Boolean);
  return identifiers.length > 0
    ? { kind: 'list', identifiers }
    : { kind: 'all' };
}

/**
 * キャッシュのキーに入れる、ソースの絞り込みの値。条件と同じく、sources があれば sourceId は見ない。
 * ID や名前の並びには `ids:`、sourceId には `id:` を付けて、all・none や互いと重ならないようにする
 */
export function sourceFilterCacheKey(
  sources: string | undefined,
  sourceId: string | undefined
): string {
  if (sources) {
    const parsed = parseSourcesParam(sources);
    if (parsed.kind !== 'list') return parsed.kind;
    return `ids:${[...new Set(parsed.identifiers)].sort().join(',')}`;
  }
  // sourceId は条件で送られたまま照合するので、キーも送られたままにする（小文字にすると、大文字で
  // 送った要求の 0 件の結果が、正しい要求と同じキーに入る）
  return sourceId ? `id:${sourceId}` : 'all';
}
