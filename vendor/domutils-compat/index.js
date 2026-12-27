export * from 'domutils-v4';

// domutils 4 が無くした関数。cheerio-select 2.1.0 と css-select 5.2.2 が使う（domhandler の isTag と同じ判定）
export function isTag(node) {
  return node.type === 'tag' || node.type === 'script' || node.type === 'style';
}
