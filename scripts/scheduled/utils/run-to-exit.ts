import { summarizeError } from '@/lib/utils/sanitize-error';

/** 書き込み済みのログを流し終える。読む側が遅いパイプでは、process.exit がまだ送っていない分を捨てるため */
async function flushOutput(): Promise<void> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.write('', () => resolve()))
    )
  );
}

/**
 * main を実行し、終わったらプロセスを終える。例外は伏せ字にして出し、終了コード 1 にする
 * （main の中で process.exit を呼ぶと、ログの残りと finally の処理が捨てられるので、例外のまま投げる）。
 *
 * DB や Redis の接続が残ると、アイドルの接続が切れるまで（約 60 秒）プロセスが終わらない
 * （prisma.$disconnect() は、外から渡した接続プールを閉じない）ので、明示的に抜ける
 */
export async function runToExit(main: () => Promise<void>): Promise<void> {
  let code: typeof process.exitCode;
  try {
    await main();
    code = process.exitCode ?? 0;
  } catch (error) {
    console.error('Fatal error:', summarizeError(error, { stack: true }));
    code = 1;
  }
  await flushOutput();
  process.exit(code);
}
