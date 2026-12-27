/** run-to-exit.test.ts が別のプロセスとして起動する */
import { runToExit } from '../../../../../scripts/scheduled/utils/run-to-exit';

// DB の接続が残っている状態の代わり
setInterval(() => {}, 1000);

void runToExit(async () => {
  switch (process.argv[2]) {
    case 'log':
      for (let i = 0; i < 20_000; i++) console.log(String(i).padEnd(200, '.'));
      break;
    case 'exit-code':
      process.exitCode = 3;
      break;
    case 'throw':
      throw new Error('failed: postgresql://user:secret-pass@db.example.com/app');
  }
});
