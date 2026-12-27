import { runKeyedPool } from '@/scripts/scheduled/utils/keyed-pool';

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 始まった順を記録し、名前を指定して 1 件ずつ終わらせる */
function controllable() {
  const started: string[] = [];
  const pending = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  const run = (item: string) => {
    started.push(item);
    return new Promise<void>((resolve, reject) => pending.set(item, { resolve, reject }));
  };
  const settle = async (item: string, error?: Error) => {
    const p = pending.get(item)!;
    pending.delete(item);
    if (error) p.reject(error);
    else p.resolve();
    await tick();
  };
  return { started, run, settle, running: () => [...pending.keys()] };
}

// 'a1' のキーは 'a'
const keyOf = (item: string) => item[0];

describe('runKeyedPool', () => {
  it('並べた順に始め、同時に処理する数の上限を守る', async () => {
    const { started, run, settle } = controllable();
    const done = runKeyedPool(['a1', 'b1', 'c1'], { concurrency: 2, keyOf, canStart: () => true }, run);

    expect(started).toEqual(['a1', 'b1']);
    await settle('b1');
    expect(started).toEqual(['a1', 'b1', 'c1']);
    await settle('a1');
    await settle('c1');
    await done;
  });

  it('同じキーの項目は同時に処理せず、飛ばした項目は空いてから処理する', async () => {
    const { started, run, settle, running } = controllable();
    const done = runKeyedPool(
      ['a1', 'a2', 'b1', 'a3'],
      { concurrency: 3, keyOf, canStart: () => true },
      run
    );

    expect(started).toEqual(['a1', 'b1']);
    await settle('b1');
    // 残りは a だけ。a1 が終わるまで始まらない
    expect(running()).toEqual(['a1']);
    await settle('a1');
    expect(running()).toEqual(['a2']);
    await settle('a2');
    await settle('a3');
    await done;
    expect(started).toEqual(['a1', 'b1', 'a2', 'a3']);
  });

  it('canStart が false になったら残りは始めず、処理中のものは待つ', async () => {
    const { started, run, settle } = controllable();
    let open = true;
    const done = runKeyedPool(['a1', 'b1', 'c1'], { concurrency: 2, keyOf, canStart: () => open }, run);

    open = false;
    await settle('a1');
    expect(started).toEqual(['a1', 'b1']);
    await settle('b1');
    await done;
    expect(started).toEqual(['a1', 'b1']);
  });

  it('例外が出たら新しく始めず、処理中のものが終わってから投げ直す', async () => {
    const { started, run, settle } = controllable();
    let rejected = false;
    const done = runKeyedPool(
      ['a1', 'b1', 'c1'],
      { concurrency: 2, keyOf, canStart: () => true },
      run
    ).catch((error) => {
      rejected = true;
      throw error;
    });
    const assertion = expect(done).rejects.toThrow('boom');

    await settle('a1', new Error('boom'));
    expect(rejected).toBe(false);
    await settle('b1');
    await assertion;
    expect(started).toEqual(['a1', 'b1']);
  });
});
