/**
 * Diff Summary Batch Script
 *
 * Generates weekly diff summaries for all categories.
 * Intended to run weekly via GitHub Actions (Monday 02:00 JST).
 *
 * Usage:
 *   npx tsx scripts/scheduled/generate-diff-summaries.ts [options]
 *
 * Options:
 *   --week YYYY-Www        Target ISO week (default: current week)
 *   --category <slug>      Generate for specific category only
 *   --dry-run              Show what would be generated without calling LLM
 *   --concurrency <n>      Number of parallel API calls (default: 3)
 */

import { prisma } from '@/lib/prisma';
import {
  DiffSummaryService,
  getISOWeek,
  getPreviousISOWeek,
} from '@/lib/ai/diff-summary';
import {
  SOURCE_CATEGORIES,
  SourceCategoryId,
} from '@/lib/sources/source-categories';
import { summarizeError } from '@/lib/utils/sanitize-error';

interface ParsedArgs {
  week: string;
  category?: SourceCategoryId;
  dryRun: boolean;
  concurrency: number;
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  let week = getISOWeek(new Date());
  let category: SourceCategoryId | undefined;
  let dryRun = false;
  let concurrency = 3;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--week' && args[i + 1]) {
      const weekArg = args[i + 1];
      const weekMatch = weekArg.match(/^(\d{4})-W(\d{2})$/);
      if (weekMatch) {
        const weekNum = parseInt(weekMatch[2], 10);
        if (weekNum >= 1 && weekNum <= 53) {
          week = weekArg;
        } else {
          console.warn(
            `Warning: Invalid week number "${weekNum}". Must be 01-53. Using default.`
          );
        }
      } else {
        console.warn(
          `Warning: Invalid --week format "${weekArg}". Use YYYY-Www. Using default.`
        );
      }
      i++;
    } else if (args[i] === '--category' && args[i + 1]) {
      const cat = args[i + 1] as SourceCategoryId;
      if (SOURCE_CATEGORIES[cat]) {
        category = cat;
      } else {
        console.warn(`Warning: Unknown category "${args[i + 1]}". Processing all.`);
      }
      i++;
    } else if (args[i] === '--dry-run') {
      dryRun = true;
    } else if (args[i] === '--concurrency' && args[i + 1]) {
      const n = parseInt(args[i + 1], 10);
      if (n > 0 && n <= 10) {
        concurrency = n;
      } else {
        console.warn(
          `Warning: Invalid --concurrency value "${args[i + 1]}". Must be 1-10. Using default (3).`
        );
      }
      i++;
    }
  }

  return { week, category, dryRun, concurrency };
}

async function main() {
  const { week, category, dryRun, concurrency } = parseArgs();
  const baseline = getPreviousISOWeek(week);

  console.log('=== Diff Summary Generation ===');
  console.log(`Current Period: ${week}`);
  console.log(`Baseline Period: ${baseline}`);
  console.log(`Category: ${category || 'ALL'}`);
  console.log(`Dry Run: ${dryRun}`);
  console.log(`Concurrency: ${concurrency}`);
  console.log(`Started at: ${new Date().toISOString()}`);
  console.log('');

  if (dryRun) {
    console.log('[DRY RUN] Would generate diff summaries for:');
    const categories = category
      ? [category]
      : (Object.keys(SOURCE_CATEGORIES) as SourceCategoryId[]);
    for (const cat of categories) {
      const info = SOURCE_CATEGORIES[cat];
      console.log(`  - ${cat}: ${info.name} (${info.sourceIds.length} sources)`);
    }
    console.log('');
    console.log('[DRY RUN] No API calls made.');
    return;
  }

  try {
    // Create service with specified concurrency (not using singleton to honor --concurrency)
    const service = new DiffSummaryService({ concurrency });

    if (category) {
      // Single category
      console.log(`Generating for category: ${category}`);
      const result = await service.generateForCategory(category, week, baseline);

      if (result.success) {
        console.log(`✓ ${category}: Success`);
        if (result.data) {
          console.log(`  Changes: ${result.data.changes.length}`);
          console.log(`  Unchanged: ${result.data.unchanged.length}`);
        }
      } else {
        // result.error はサービスの catch した例外の message（接続先が入りうる）なので出さない
        console.error(`✗ ${category}: failed`);
        process.exitCode = 1;
      }
    } else {
      // All categories
      console.log('Generating for all categories...\n');
      const results = await service.generateForAllCategories(week, baseline);

      console.log('\n=== Results ===');
      console.log(`Total: ${results.total}`);
      console.log(`Successful: ${results.successful}`);
      // データが無くて飛ばしたカテゴリー（Successful に含まれる）
      console.log(
        `Skipped (no data): ${results.results.filter((result) => result.skipped).length}`
      );
      console.log(`Failed: ${results.failed}`);
      console.log('');

      for (const result of results.results) {
        if (result.success) {
          const changeCount = result.data?.changes.length ?? 0;
          console.log(`✓ ${result.categorySlug}: ${changeCount} changes`);
        } else {
          console.log(`✗ ${result.categorySlug}: failed`);
        }
      }

      // LLM を呼んだカテゴリーが 1 つも作れなかった回は、モデルの提供終了・API キーの不備などを
      // 知らせるため失敗にする。データが無くて飛ばしたカテゴリーは成功に数えない
      const attempted = results.results.filter((result) => !result.skipped);
      if (attempted.length > 0 && attempted.every((result) => !result.success)) {
        console.error(`\nAll ${attempted.length} attempted categories failed.`);
        process.exitCode = 1;
      } else if (results.failed > 0) {
        console.error(`\nWarning: ${results.failed} categories failed.`);
        // Don't exit with error code for partial failures
      }
    }

    console.log(`\nCompleted at: ${new Date().toISOString()}`);
  } catch (error) {
    console.error('Fatal error:', summarizeError(error, { stack: true }));
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main()
  // DB の接続が残ると、アイドルの接続が切れるまで（約 60 秒）プロセスが終わらないので、明示的に抜ける
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((error) => {
    console.error('Fatal error:', summarizeError(error, { stack: true }));
    process.exit(1);
  });
