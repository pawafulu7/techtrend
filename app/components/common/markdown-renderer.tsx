'use client';

import ReactMarkdown, { type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';

/**
 * 画像は読み込まず、代わりの文字（alt）だけを出す。要素ごと外すと、画像を包んだリンク
 * （README のバッジの `[![npm](…)](…)`）が中身の無いリンクになる
 */
function ImageAsAltText({ alt }: { alt?: string }) {
  return alt ? <>{alt}</> : null;
}

/**
 * GFM と改行の remark プラグインを有効にした Markdown 表示。
 * 直接 import せず、lazy-markdown.tsx の LazyMarkdown から読む（Issue #718）
 *
 * 描くのは AI の回答（記事の Q&A・エージェント検索）だけで、回答には記事の本文が入る。本文に仕込まれた
 * 指示で回答に外部の画像が入ると、開いた人のブラウザがその URL を読みに行き、閲覧したことが外へ伝わる
 * （CSP の img-src は記事のサムネイルのために https をすべて許している）。回答に画像は要らないので読み込まない。
 * 画像の部品は呼び出し側の components より後ろで指定し、上書きさせない（allowedElements に img を
 * 入れても、読み込まずに文字で出す）
 */
export default function MarkdownRenderer({
  remarkPlugins,
  components,
  ...props
}: Options) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkBreaks, ...(remarkPlugins ?? [])]}
      {...props}
      components={{ ...components, img: ImageAsAltText }}
    />
  );
}
