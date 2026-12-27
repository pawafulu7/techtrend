import { spawnSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../../..');

/** 接続が残ったままで、自然には終わらないプロセスを起動する */
function run(mode: 'log' | 'exit-code' | 'throw') {
  return spawnSync(
    path.join(ROOT, 'node_modules/.bin/tsx'),
    [path.join(__dirname, 'fixtures/run-to-exit-child.ts'), mode],
    { cwd: ROOT, encoding: 'utf8', timeout: 30_000, maxBuffer: 1e8 }
  );
}

describe('runToExit', () => {
  it('接続が残っていても、書いたログを全部流してから終わる', () => {
    const { status, stdout } = run('log');

    expect(status).toBe(0);
    expect(stdout.trimEnd().split('\n')).toHaveLength(20_000);
  });

  it('main が決めた終了コードを使う', () => {
    expect(run('exit-code').status).toBe(3);
  });

  it('例外は終了コード 1 にし、メッセージの中の接続情報を出さない', () => {
    const { status, stderr } = run('throw');

    expect(status).toBe(1);
    expect(stderr).toContain('Fatal error:');
    expect(stderr).not.toContain('secret-pass');
  });
});
