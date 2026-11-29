'use client';

import ReactMarkdown, { type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';

/**
 * GFM と改行の remark プラグインを有効にした Markdown 表示。
 * 直接 import せず、lazy-markdown.tsx の LazyMarkdown から読む（Issue #718）
 *
 * 描くのは AI の回答（記事の Q&A・エージェント検索）だけで、回答には記事の本文が入る。本文に仕込まれた
 * 指示で回答に外部の画像が入ると、開いた人のブラウザがその URL を読みに行き、閲覧したことが外へ伝わる
 * （CSP の img-src は記事のサムネイルのために https をすべて許している）。回答に画像は要らないので描かない
 */
export default function MarkdownRenderer({
  remarkPlugins,
  disallowedElements,
  ...props
}: Options) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkBreaks, ...(remarkPlugins ?? [])]}
      {...props}
      disallowedElements={['img', ...(disallowedElements ?? [])]}
    />
  );
}
