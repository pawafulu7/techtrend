/**
 * Hacker News の記事に、以前の題の部分一致で付いた誤ったタグ（記事とタグのつながり）を外す。
 *
 * 2026-11 まで、収集は題を小文字にして部分一致でタグを付けていた（go が Google・algorithm に、ai が said・again に、
 * ml が HTML に、aws が laws に当たる）。収集の照合は語の単位に直した（lib/fetchers/keyword-match.ts）が、既に
 * 付いたタグは残る（再収集は既存の URL を飛ばし、要約はタグを足すだけで外さない）。
 *
 * 外すのは、次の 3 つをすべて満たすつながりだけ（記事とタグそのものは消さない）:
 *   1. 以前の題の部分一致では付く（TAG_RULES の oldTitleRule）
 *   2. 今の題の照合では付かない（hackerNewsTitleTags）
 *   3. 要約・詳しい要約・本文にも、その話題の語が出ない（要約の処理が正しく付けたタグを残すため）
 *
 * 使い方:
 *   npx tsx scripts/maintenance/remove-hn-substring-tags.ts --dry-run [--export=<file>]
 *   npx tsx scripts/maintenance/remove-hn-substring-tags.ts --max=<n>
 *
 *   --dry-run        数えるだけで、何も消さない
 *   --export=<file>  外すつながりを入れ直す SQL を書き出す（消す前の控え。手元で --dry-run と一緒に使う）
 *   --max=<n>        消すときは必須。外すつながりが n を超えたら、何も消さずに失敗で終わる
 *                    （数えたときから対象が大きく増えていないことを確かめるため）
 *
 * 本番では GitHub Actions の Maintenance - Run Script で流す。画面に出るのは最後の `名前=数値` の行だけ
 */

import { mkdirSync, writeFileSync } from 'node:fs';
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

/** 要約・本文を読む記事と、消すつながりの、1 回のまとまりの数 */
const CHUNK_SIZE = 500;

interface TagRule {
  /** 結果の行の名前（英小文字と _） */
  key: string;
  /** 以前の収集が、小文字にした題に使っていた部分一致 */
  oldTitleRule: (lowerTitle: string) => boolean;
  /** 要約・詳しい要約・本文に、この話題の語が出るか */
  mentionedIn: (text: string) => boolean;
}

const includesAny = (text: string, words: string[]) =>
  words.some((word) => text.includes(word));

/**
 * 対象のタグと、その見分け方。oldTitleRule は 2026-11 までの lib/fetchers/hacker-news.ts の条件。
 * mentionedIn は今の題の照合と同じ語に、要約（日本語）に出る言い方を足したもの
 */
export const TAG_RULES: Record<string, TagRule> = {
  Go: {
    key: 'go',
    oldTitleRule: (l) => l.includes('go'),
    mentionedIn: (t) =>
      hasExactWord(t, 'Go') || t.toLowerCase().includes('golang'),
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
        ].some((word) => hasWord(l, word)) ||
        includesAny(l, ['artificial intelligence', 'chatgpt']) ||
        includesAny(t, ['人工知能', '言語モデル', '機械学習'])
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
        includesAny(l, ['blockchain', 'cryptocurrenc']) ||
        hasWord(l, 'crypto') ||
        includesAny(t, ['ブロックチェーン', '暗号資産'])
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
        hasWordEndingWith(l, 'js')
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
  return tagNames.filter((name) => {
    const rule = TAG_RULES[name];
    return (
      rule !== undefined && rule.oldTitleRule(lowerTitle) && !current.has(name)
    );
  });
}

/** 候補のうち、要約・詳しい要約・本文にもその話題の語が出ないもの（外すタグ） */
export function tagsToRemove(
  candidates: readonly string[],
  text: string
): string[] {
  return candidates.filter((name) => !TAG_RULES[name].mentionedIn(text));
}

interface Options {
  dryRun: boolean;
  max?: number;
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
      if (raw === '' || !Number.isInteger(max) || max <= 0) {
        throw new Error('--max には1以上の整数を指定してください');
      }
      options.max = max;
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
  return options;
}

interface Link {
  articleId: string;
  tagId: string;
  tagName: string;
}

/** 外すつながりを入れ直す SQL（消す前の控え。同じつながりが既にあれば何もしない） */
export function restoreSql(links: readonly Link[]): string {
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const lines = [
    '-- remove-hn-substring-tags.ts が外すつながり（"A" は記事、"B" はタグ）。戻すときにこの SQL を流す',
  ];
  for (let i = 0; i < links.length; i += CHUNK_SIZE) {
    const values = links
      .slice(i, i + CHUNK_SIZE)
      .map((link) => `(${quote(link.articleId)}, ${quote(link.tagId)})`)
      .join(',\n  ');
    lines.push(
      `INSERT INTO "_ArticleToTag" ("A", "B") VALUES\n  ${values}\nON CONFLICT DO NOTHING;`
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function main(
  argv: string[] = process.argv.slice(2)
): Promise<void> {
  const options = parseArgs(argv);
  const prisma = getPrismaClient();
  // 最後まで進んだか（途中で止まったら aborted=true を出す。保守ジョブには `名前=数値` の行しか出ないので、
  // 「対象が0件だった」と「数える前に止まった」を見分けるため）
  let completed = false;
  let scanned = 0;
  let removed = 0;
  const links: Link[] = [];

  try {
    const articles = await prisma.article.findMany({
      where: { source: { name: HACKER_NEWS_SOURCE_NAME } },
      select: {
        id: true,
        title: true,
        tags: { select: { id: true, name: true } },
      },
    });
    scanned = articles.length;

    // 題だけで見た候補を先に絞り、要約と本文はその記事のぶんだけ読む（本文は大きい）
    const candidates = new Map<string, { id: string; name: string }[]>();
    for (const article of articles) {
      const names = new Set(
        titleSubstringOnlyTags(
          article.title,
          article.tags.map((tag) => tag.name)
        )
      );
      if (names.size > 0) {
        candidates.set(
          article.id,
          article.tags.filter((tag) => names.has(tag.name))
        );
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
        const tags = candidates.get(row.id) ?? [];
        const text = [row.summary, row.detailedSummary, row.content]
          .filter(Boolean)
          .join(' ');
        const remove = new Set(
          tagsToRemove(
            tags.map((tag) => tag.name),
            text
          )
        );
        for (const tag of tags) {
          if (remove.has(tag.name)) {
            links.push({ articleId: row.id, tagId: tag.id, tagName: tag.name });
          }
        }
      }
    }
    console.error(
      `記事 ${scanned} 件、外すつながり ${links.length} 件${options.dryRun ? '（ドライラン）' : ''}`
    );

    if (options.exportPath) {
      mkdirSync(dirname(options.exportPath), { recursive: true });
      writeFileSync(options.exportPath, restoreSql(links), { mode: 0o600 });
    }

    if (!options.dryRun) {
      if (options.max !== undefined && links.length > options.max) {
        console.error(
          `外すつながり（${links.length} 件）が --max（${options.max}）を超えています。何も消しません`
        );
        process.exitCode = 1;
        return;
      }
      for (let i = 0; i < links.length; i += CHUNK_SIZE) {
        const pairs = links
          .slice(i, i + CHUNK_SIZE)
          .map((link) => Prisma.sql`(${link.articleId}, ${link.tagId})`);
        // 記事の行は触らない（Prisma の disconnect は記事の updatedAt を書き換える）
        removed += await prisma.$executeRaw(
          Prisma.sql`DELETE FROM "_ArticleToTag" WHERE ("A", "B") IN (${Prisma.join(pairs)})`
        );
      }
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
