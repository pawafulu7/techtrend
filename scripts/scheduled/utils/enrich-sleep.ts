/**
 * 記事ページから本文を取った後に待つ時間。毎時の収集（collect-feeds.ts）と、本文の取り直し
 * （retry-content-fetch.ts）で同じ間隔を使う。
 */
import { env } from '@/lib/config/env';
import { HATENA_BLOG_DEV_SOURCE_ID } from '@/lib/enrichers/hatena';

/**
 * ソース別の enrichment 後 sleep 値を決定
 * hatena_blog_dev は Hatena 独自ドメインでの 429 rate limit 回避のため長めに待つ
 */
export function resolveEnrichSleepMs(sourceId: string): number {
  if (sourceId === HATENA_BLOG_DEV_SOURCE_ID) {
    return env.HATENA_BLOG_DEV_ENRICH_SLEEP_MS;
  }
  return env.POST_SAVE_ENRICH_SLEEP_MS;
}
