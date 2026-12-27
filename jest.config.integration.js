// 統合テスト用のJest設定
const nextJest = require('next/jest');

const createJestConfig = nextJest({
  dir: './',
});

const customJestConfig = {
  setupFiles: ['<rootDir>/jest.polyfills.js'],
  setupFilesAfterEnv: ['<rootDir>/jest.setup.integration.js'],
  testEnvironment: 'node',
  // 結合テストは同じテスト用の DB に記事を作って消し、DB 全体の件数の前後差を確かめるもの
  // （dashboard-stats-timezone）や、全体の上位タグに入ることを前提にするもの（trend-analysis-timezone）がある。
  // ファイルを並列に流すと、ほかのファイルの書き込みが混ざって結果が揺れるので、1 つずつ流す
  maxWorkers: 1,
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  reporters: ['default'],
  moduleNameMapper: {
    // @ai-sdk/provider-utils（5.0.85 以降）は zod/v4/locales/en.js を import する。zod の exports はこの道を
    // require でも ESM の .js に向けるので、CJS で読む Jest では失敗する。同じ中身の CJS 版（.cjs）に向ける
    '^zod/v4/locales/(.+)\\.js$': '<rootDir>/node_modules/zod/v4/locales/$1.cjs',
    // 統合テストでは実際のPrismaとRedisを使用するため、モックをマッピングしない
    '^@/(.*)$': '<rootDir>/$1',
  },
  moduleDirectories: ['node_modules', '<rootDir>'],
  testMatch: [
    '**/__tests__/integration/**/*.test.ts',
  ],
  testPathIgnorePatterns: [
    '<rootDir>/.next/',
    '<rootDir>/node_modules/',
  ],
  collectCoverageFrom: [
    'scripts/**/*.{ts,tsx}',
    'lib/**/*.{ts,tsx}',
    '!**/*.d.ts',
    '!**/*.config.{js,ts}',
    '!**/node_modules/**',
    '!**/__tests__/**',
    '!**/*.type-test.ts', // 型チェック専用（実行しない）
  ],
};

// Export async config to override Next.js default transformIgnorePatterns
const nextJestConfig = createJestConfig(customJestConfig);
const esmAllowList = [
  '@prisma',
  'geist',
  'node-fetch',
  'p-limit',
  'yocto-queue',
  'jsdom',
  'parse5',
  'uuid',
  // AI SDK v7 系は ESM のみ配信のため Jest の変換対象に含める
  'ai',
  '@ai-sdk',
  // @ai-sdk/provider-utils が依存（ESM のみ）
  '@workflow',
  // sanitize-html@2.17.7 が htmlparser2@12 系（ESM のみ）をネスト依存させるため Jest の変換対象に含める
  'sanitize-html',
  'htmlparser2',
  'entities',
  'domelementtype',
  'domutils',
  'domhandler',
  'dom-serializer',
  // vendor/domutils-compat が読む domutils 4 と、cheerio の下の css-what 8（どちらも ESM のみ）
  'domutils-v4',
  'css-what',
  // @faker-js/faker@10 系は ESM のみ配信のため Jest の変換対象に含める
  '@faker-js/faker',
];
const esmPattern = esmAllowList.join('|');

module.exports = async () => {
  const config = await nextJestConfig();
  return {
    ...config,
    transformIgnorePatterns: [
      `/node_modules/(?!(?:${esmPattern})/)`,
      '^.+\\.module\\.(css|sass|scss)$',
    ],
  };
};
