/**
 * Hacker News の記事に、以前の題の部分一致で付いた誤ったタグ（記事とタグのつながり）を外す。
 *
 * 2026-11 まで、収集は題を小文字にして部分一致でタグを付けていた（go が Google・algorithm に、ai が said・again に、
 * ml が HTML に、aws が laws に当たる）。収集の照合は語の単位に直した（lib/fetchers/keyword-match.ts）が、既に
 * 付いたタグは残る（再収集は既存の URL を飛ばし、要約はタグを足すだけで外さない）。
 *
 * 外すのは、照合を直す前に集めた記事（COLLECTION_FIXED_AT より前）の、次の 3 つをすべて満たすつながりだけ
 * （記事とタグそのものは消さない）:
 *   1. 以前の題の部分一致では付く（TAG_RULES の oldTitleRule）
 *   2. 今の題の照合では付かない（hackerNewsTitleTags）
 *   3. 題・要約・詳しい要約・本文のどこにも、その話題の語が出ない（要約の処理が正しく付けたタグを残すため）
 *
 * 使い方:
 *   npx tsx scripts/maintenance/remove-hn-substring-tags.ts --dry-run [--export=<file>]
 *   npx tsx scripts/maintenance/remove-hn-substring-tags.ts --max=<n> --expect-checksum=<n>
 *
 *   --dry-run              数えるだけで、何も消さない
 *   --export=<file>        外すつながりを入れ直す SQL を書き出す（消す前の控え。手元で --dry-run と一緒に使う）
 *   --max=<n>              消すときは必須。外すつながりが n を超えたら、何も消さずに失敗で終わる
 *                          （数えたときから対象が大きく増えていないことを確かめるため）
 *   --expect-checksum=<n>  消すときは必須。外すつながりの照合値（links_checksum）が n と違ったら、何も消さずに
 *                          失敗で終わる。控えを書き出したときの links_checksum を渡して、控えと同じつながりだけを消す
 *
 * 外した結果タグが 1 つも無くなる記事（articles_tagless）は、タグ付けの定期実行（scripts/scheduled/generate-tags.ts）
 * が拾って、タグを付け直す。1 回 25 件・1 日 2 回なので、数百件あると片付くまでに 1 週間ほどかかり、その間は
 * タグの無い記事として出る。
 *
 * 消す実行が失敗で終わったら、--dry-run を流し直して対象を数える（確定の結果を受け取る前に接続が切れると、
 * 消えているのに removed=0 と出ることがある。links=0 なら消えている）。
 *
 * 戻すときは、--export で書き出した SQL を、管理者の SQL の実行画面（docs/operations/deployment.md）で流す
 * （無くなった記事・タグのぶんは飛ばす）。
 *
 * 本番では GitHub Actions の Maintenance - Run Script で流す。画面に出るのは最後の `名前=数値` の行だけ
 */

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Prisma } from '@/lib/prisma-exports';
import { cacheInvalidator } from '@/lib/cache/cache-invalidator';
import { getPrismaClient } from '@/lib/cli/utils/database';
import { hackerNewsTitleTags } from '@/lib/fetchers/hacker-news';
import {
  hasExactWord,
  hasWord,
  hasWordEndingWith,
} from '@/lib/fetchers/keyword-match';
import { summarizeError } from '@/lib/utils/sanitize-error';

const HACKER_NEWS_SOURCE_NAME = 'Hacker News';

/**
 * 収集の照合を語の単位に直した変更（#857）が main に入った時刻。これより後に集めた記事には、題の部分一致で
 * 付いたタグは無い（対象のタグが付いていれば、要約・タグ付けの処理が付けたもの）ので、対象にしない
 */
export const COLLECTION_FIXED_AT = new Date('2026-11-29T13:46:45Z');

/** 要約・本文を読む記事と、消すつながりの、1 回のまとまりの数 */
const CHUNK_SIZE = 500;

/**
 * 消す処理のトランザクションの待ち時間。Prisma の既定（maxWait 2 秒、timeout 5 秒）では、
 * つながりが多いときに途中で切れる
 */
const DELETE_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 60_000 };

interface TagRule {
  /** 結果の行の名前（英小文字と _） */
  key: string;
  /** 以前の収集が、小文字にした題に使っていた部分一致 */
  oldTitleRule: (lowerTitle: string) => boolean;
  /** 題・要約・詳しい要約・本文に、この話題の語が出るか */
  mentionedIn: (text: string) => boolean;
}

const includesAny = (text: string, words: string[]) =>
  words.some((word) => text.includes(word));

/**
 * 対象のタグと、その見分け方。oldTitleRule は 2026-11 までの lib/fetchers/hacker-news.ts の条件。
 * mentionedIn は今の題の照合と同じ語に、要約（日本語）に出る言い方と、その話題の記事によく出る語を足したもの
 * （正しいタグを外さないための条件なので、広めに取る）
 */
export const TAG_RULES: Record<string, TagRule> = {
  Go: {
    key: 'go',
    oldTitleRule: (l) => l.includes('go'),
    mentionedIn: (t) =>
      hasExactWord(t, 'Go') ||
      includesAny(t.toLowerCase(), ['golang', 'goroutine']) ||
      t.includes('ゴルーチン'),
  },
  AI: {
    key: 'ai',
    oldTitleRule: (l) =>
      l.includes('ai') || l.includes('artificial intelligence'),
    // AI という語が無くても AI の話の記事（Claude・LLM・GPT など）は残す
    mentionedIn: (t) => {
      const l = t.toLowerCase();
      return (
        [
          'AI',
          'openai',
          'genai',
          'LLM',
          'gpt',
          'claude',
          'anthropic',
          'gemini',
          'copilot',
          'transformer',
        ].some((word) => hasWord(l, word)) ||
        includesAny(l, ['artificial intelligence', 'chatgpt', 'a.i.']) ||
        includesAny(t, [
          '人工知能',
          '言語モデル',
          '機械学習',
          '深層学習',
          'ディープラーニング',
          'ニューラルネット',
          '拡散モデル',
          'コーディングエージェント',
        ])
      );
    },
  },
  'Machine Learning': {
    key: 'machine_learning',
    oldTitleRule: (l) => l.includes('machine learning') || l.includes('ml'),
    mentionedIn: (t) => {
      const l = t.toLowerCase();
      return (
        l.includes('machine learning') ||
        hasWord(l, 'ml') ||
        t.includes('機械学習')
      );
    },
  },
  Rust: {
    key: 'rust',
    oldTitleRule: (l) => l.includes('rust'),
    mentionedIn: (t) => hasWord(t.toLowerCase(), 'rust'),
  },
  Cloud: {
    key: 'cloud',
    oldTitleRule: (l) => includesAny(l, ['cloud', 'aws', 'gcp', 'azure']),
    mentionedIn: (t) => {
      const l = t.toLowerCase();
      return (
        includesAny(l, ['cloud', 'azure']) ||
        hasWord(l, 'aws') ||
        hasWord(l, 'gcp') ||
        t.includes('クラウド')
      );
    },
  },
  Blockchain: {
    key: 'blockchain',
    oldTitleRule: (l) => l.includes('blockchain') || l.includes('crypto'),
    mentionedIn: (t) => {
      const l = t.toLowerCase();
      return (
        includesAny(l, [
          'blockchain',
          'cryptocurrenc',
          'bitcoin',
          'ethereum',
        ]) ||
        hasWord(l, 'crypto') ||
        includesAny(t, [
          'ブロックチェーン',
          '暗号資産',
          '暗号通貨',
          '仮想通貨',
          'ビットコイン',
          'イーサリアム',
        ])
      );
    },
  },
  React: {
    key: 'react',
    oldTitleRule: (l) => l.includes('react'),
    mentionedIn: (t) => {
      const l = t.toLowerCase();
      return hasWord(l, 'react') || hasWord(l, 'reactjs');
    },
  },
  JavaScript: {
    key: 'javascript',
    oldTitleRule: (l) => l.includes('javascript') || l.includes('js'),
    mentionedIn: (t) => {
      const l = t.toLowerCase();
      return (
        l.includes('javascript') ||
        hasWord(l, 'js') ||
        hasWordEndingWith(l, 'js') ||
        // jsPDF・jsDelivr のように、js で始まる名前
        /\bjs[A-Z]/.test(t)
      );
    },
  },
};

/**
 * 題だけで見た候補: 記事に付いているタグのうち、以前の題の部分一致では付き、今の題の照合では付かないもの
 */
export function titleSubstringOnlyTags(
  title: string,
  tagNames: readonly string[]
): string[] {
  const lowerTitle = title.toLowerCase();
  const current = new Set(hackerNewsTitleTags(title));
  return tagNames.filter(
    (name) =>
      // constructor などの名前のタグを、Object.prototype の持ち物と取り違えない
      Object.hasOwn(TAG_RULES, name) &&
      TAG_RULES[name].oldTitleRule(lowerTitle) &&
      !current.has(name)
  );
}

/** 候補のうち、題・要約・詳しい要約・本文のどこにもその話題の語が出ないもの（外すタグ） */
export function tagsToRemove(
  candidates: readonly string[],
  text: string
): string[] {
  return candidates.filter(
    (name) =>
      Object.hasOwn(TAG_RULES, name) && !TAG_RULES[name].mentionedIn(text)
  );
}

interface Options {
  dryRun: boolean;
  max?: number;
  expectChecksum?: number;
  exportPath?: string;
}

export function parseArgs(args: string[]): Options {
  const options: Options = { dryRun: false };
  for (const arg of args) {
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg.startsWith('--max=')) {
      const raw = arg.slice('--max='.length);
      const max = Number(raw);
      // 1e3・0x10 のような書き方は、打ち間違いと区別できないので受け付けない
      if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(max)) {
        throw new Error('--max には1以上の整数を指定してください');
      }
      options.max = max;
    } else if (arg.startsWith('--expect-checksum=')) {
      const raw = arg.slice('--expect-checksum='.length);
      const expectChecksum = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(expectChecksum)) {
        throw new Error(
          '--expect-checksum には links_checksum の値（0以上の整数）を指定してください'
        );
      }
      options.expectChecksum = expectChecksum;
    } else if (arg.startsWith('--export=')) {
      const exportPath = arg.slice('--export='.length);
      if (exportPath === '') {
        throw new Error('--export には書き出し先のファイルを指定してください');
      }
      options.exportPath = exportPath;
    } else {
      throw new Error(`不明な引数です: ${arg}`);
    }
  }
  if (!options.dryRun && options.max === undefined) {
    throw new Error(
      '消すときは --max=<外すつながりの上限> を指定してください（数えるだけなら --dry-run）'
    );
  }
  if (!options.dryRun && options.expectChecksum === undefined) {
    throw new Error(
      '消すときは --expect-checksum=<控えを書き出したときの links_checksum> を指定してください'
    );
  }
  return options;
}

interface Link {
  articleId: string;
  tagId: string;
  tagName: string;
}

/**
 * 外すつながりを入れ直す SQL（消す前の控え）。同じつながりが既にあれば何もしない。記事かタグが無くなって
 * いるつながりは飛ばす（外部キーの違反で、同じ文のほかの行まで入らなくなるのを避ける）
 */
export function restoreSql(links: readonly Link[]): string {
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const lines = [
    '-- remove-hn-substring-tags.ts が外すつながり（a は記事、b はタグ）。戻すときにこの SQL を流す',
  ];
  for (let i = 0; i < links.length; i += CHUNK_SIZE) {
    const values = links
      .slice(i, i + CHUNK_SIZE)
      .map((link) => `(${quote(link.articleId)}, ${quote(link.tagId)})`)
      .join(',\n  ');
    lines.push(
      [
        'INSERT INTO "_ArticleToTag" ("A", "B")',
        'SELECT v.a, v.b FROM (VALUES',
        `  ${values}`,
        ') AS v(a, b)',
        'JOIN "Article" article ON article.id = v.a',
        'JOIN "Tag" tag ON tag.id = v.b',
        'ON CONFLICT DO NOTHING;',
      ].join('\n')
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * 外すつながりの組の全体から決まる照合値（並び順には依らない）。控えを書き出した実行と消す実行は、別々に
 * DB を読んで外すつながりを決めるので、同じ組になったことをこの値で確かめる（件数が同じで中身が違う場合も分かる）。
 * 保守用の workflow に出せるのは `名前=数値` の行だけなので、SHA-256 の先頭 48 ビットを整数にする
 */
export function linksChecksum(links: readonly Link[]): number {
  const pairs = links
    .map((link) => JSON.stringify([link.articleId, link.tagId]))
    .sort();
  return createHash('sha256')
    .update(pairs.join('\n'))
    .digest()
    .readUIntBE(0, 6);
}

export async function main(
  argv: string[] = process.argv.slice(2)
): Promise<void> {
  const options = parseArgs(argv);
  const prisma = getPrismaClient();
  // 最後まで進んだか（途中で止まったら aborted=true を出す。保守ジョブには `名前=数値` の行しか出ないので、
  // 「対象が0件だった」と「数える前に止まった」を見分けるため）
  let completed = false;
  // 外すつながりを数え終えたか（数える途中で止まったときの、途中までの照合値を出さないため）
  let counted = false;
  let scanned = 0;
  let removed = 0;
  // 外した結果、タグが 1 つも無くなる記事の数
  let tagless = 0;
  const links: Link[] = [];

  try {
    const articles = await prisma.article.findMany({
      where: {
        source: { name: HACKER_NEWS_SOURCE_NAME },
        createdAt: { lt: COLLECTION_FIXED_AT },
      },
      select: {
        id: true,
        title: true,
        tags: { select: { id: true, name: true } },
      },
    });
    scanned = articles.length;

    // 題だけで見た候補を先に絞り、要約と本文はその記事のぶんだけ読む（本文は大きい）
    const candidates = new Map<
      string,
      { title: string; tags: { id: string; name: string }[]; tagCount: number }
    >();
    for (const article of articles) {
      const names = new Set(
        titleSubstringOnlyTags(
          article.title,
          article.tags.map((tag) => tag.name)
        )
      );
      if (names.size > 0) {
        candidates.set(article.id, {
          title: article.title,
          tags: article.tags.filter((tag) => names.has(tag.name)),
          tagCount: article.tags.length,
        });
      }
    }

    const candidateIds = [...candidates.keys()];
    for (let i = 0; i < candidateIds.length; i += CHUNK_SIZE) {
      const texts = await prisma.article.findMany({
        where: { id: { in: candidateIds.slice(i, i + CHUNK_SIZE) } },
        select: {
          id: true,
          summary: true,
          detailedSummary: true,
          content: true,
        },
      });
      for (const row of texts) {
        const candidate = candidates.get(row.id);
        if (!candidate) continue;
        // 題も見る（題に Anthropic・ChatGPT などがあって、要約がまだ無い記事のタグを外さない）
        const text = [
          candidate.title,
          row.summary,
          row.detailedSummary,
          row.content,
        ]
          .filter(Boolean)
          .join(' ');
        const remove = new Set(
          tagsToRemove(
            candidate.tags.map((tag) => tag.name),
            text
          )
        );
        for (const tag of candidate.tags) {
          if (remove.has(tag.name)) {
            links.push({ articleId: row.id, tagId: tag.id, tagName: tag.name });
          }
        }
        if (remove.size > 0 && remove.size === candidate.tagCount) {
          tagless += 1;
        }
      }
    }
    counted = true;
    console.error(
      `記事 ${scanned} 件、外すつながり ${links.length} 件${options.dryRun ? '（ドライラン）' : ''}`
    );

    if (options.exportPath) {
      mkdirSync(dirname(options.exportPath), { recursive: true });
      writeFileSync(options.exportPath, restoreSql(links), { mode: 0o600 });
      // mode は新しく作るときにしか効かないので、上書きのときも持ち主だけが読めるようにする
      chmodSync(options.exportPath, 0o600);
    }

    if (!options.dryRun) {
      if (options.max !== undefined && links.length > options.max) {
        console.error(
          `外すつながり（${links.length} 件）が --max（${options.max}）を超えています。何も消しません`
        );
        process.exitCode = 1;
        return;
      }
      if (linksChecksum(links) !== options.expectChecksum) {
        console.error(
          '外すつながりが --expect-checksum のときと違います（控えを書き出した後に、対象が変わりました）。何も消しません'
        );
        process.exitCode = 1;
        return;
      }
      // 全部消えるか、何も消えないかのどちらかにする（途中のまとまりで失敗したら、前のまとまりのぶんも戻る）。
      // 件数は、確定した後にだけ removed に入れる（失敗なら 0 のままで、キャッシュも消さない）
      removed = await prisma.$transaction(async (tx) => {
        let count = 0;
        for (let i = 0; i < links.length; i += CHUNK_SIZE) {
          const pairs = links
            .slice(i, i + CHUNK_SIZE)
            .map((link) => Prisma.sql`(${link.articleId}, ${link.tagId})`);
          // 記事の行は触らない（Prisma の disconnect は記事の updatedAt を書き換える）
          count += await tx.$executeRaw(
            Prisma.sql`DELETE FROM "_ArticleToTag" WHERE ("A", "B") IN (${Prisma.join(pairs)})`
          );
        }
        return count;
      }, DELETE_TRANSACTION_OPTIONS);
    }
    completed = true;
  } finally {
    try {
      if (removed > 0) {
        // 記事の一覧・タグの一覧のキャッシュには外す前のタグが残るので、まとめて消す。
        // 書き込みは済んでいるので、失敗は警告に留める（TTL で切れる）
        try {
          await cacheInvalidator.onBulkImport();
        } catch (cacheError) {
          console.error(
            '警告: キャッシュの無効化に失敗しました（TTL で切れます）:',
            summarizeError(cacheError)
          );
        }
      }

      console.log(`dry_run=${options.dryRun}`);
      console.log(`scanned=${scanned}`);
      for (const [name, rule] of Object.entries(TAG_RULES)) {
        const count = links.filter((link) => link.tagName === name).length;
        console.log(`links_${rule.key}=${count}`);
      }
      console.log(`links=${links.length}`);
      console.log(
        `articles=${new Set(links.map((link) => link.articleId)).size}`
      );
      console.log(`articles_tagless=${tagless}`);
      console.log(`links_checksum=${counted ? linksChecksum(links) : null}`);
      console.log(`removed=${removed}`);
      console.log(`aborted=${!completed}`);
    } finally {
      await prisma.$disconnect();
    }
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(process.exitCode || 0))
    .catch((error) => {
      console.error('実行エラー:', summarizeError(error, { stack: true }));
      process.exit(1);
    });
}
