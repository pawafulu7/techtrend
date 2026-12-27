/**
 * 記事を並べた順に、同時に数件ずつ処理する。同じサイトの記事は同時に処理しない。
 *
 * サイトごとの間隔は、run の中で待つことで空ける。run が終わるまで、そのサイトの次の記事は始まらない。
 */

export interface KeyedPoolOptions<T> {
  /** 同時に処理する数の上限 */
  concurrency: number;
  /** この値が同じものは同時に処理しない */
  keyOf: (item: T) => string;
  /** 次を始めてよいか。始める直前に毎回確かめ、false になったら残りは始めない */
  canStart: () => boolean;
}

/**
 * items を先頭から順に run へ渡す。処理中のものと keyOf が同じ項目は飛ばし、空いてから処理する。
 * run が例外を投げたら、処理中のものが終わるのを待ってから投げ直す。
 */
export async function runKeyedPool<T>(
  items: readonly T[],
  { concurrency, keyOf, canStart }: KeyedPoolOptions<T>,
  run: (item: T) => Promise<void>
): Promise<void> {
  const queue = items.map((item) => ({ item, key: keyOf(item) }));
  const busy = new Set<string>();
  let failed = false;

  const worker = async (): Promise<void> => {
    while (!failed && canStart()) {
      const index = queue.findIndex(({ key }) => !busy.has(key));
      // 残りがすべて処理中のサイトのものなら、この枠は終わる。残りは、そのサイトを処理している枠が続けて処理する
      if (index === -1) return;
      const [{ item, key }] = queue.splice(index, 1);
      busy.add(key);
      try {
        await run(item);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        busy.delete(key);
      }
    }
  };

  const results = await Promise.allSettled(Array.from({ length: concurrency }, worker));
  const rejected = results.find((r) => r.status === 'rejected');
  if (rejected) throw rejected.reason;
}
