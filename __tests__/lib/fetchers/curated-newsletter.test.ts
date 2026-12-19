/**
 * CuratedNewsletterFetcher（分野のニュースレターの号から、編集者が選んだ記事を取り出す）のテスト
 *
 * fixture は実際の号の HTML の形を写し、文を置き換えたもの（__tests__/fixtures/feeds/newsletters/）。
 * fetch はテストごとに差し替え、フィードと Cooperpress の転送 URL だけに答える。
 */

import fs from 'fs';
import path from 'path';
import { CuratedNewsletterFetcher } from '@/lib/fetchers/curated-newsletter';
import { SourceFormatError } from '@/lib/fetchers/errors';
import { resolveRedirectLinks } from '@/lib/fetchers/curated-newsletter/resolve-links';
import { filterArticleUrl } from '@/lib/fetchers/curated-newsletter/link-filter';
import { extractCooperpressIssue } from '@/lib/fetchers/curated-newsletter/extract-cooperpress';
import logger from '@/lib/logger';
import type { Source } from '@/lib/prisma-exports';

const FIXTURES = path.join(__dirname, '../../fixtures/feeds/newsletters');
const COOPERPRESS_ISSUE = fs.readFileSync(path.join(FIXTURES, 'cooperpress-issue.html'), 'utf8');
const COOPERPRESS_YEAR_IN_REVIEW = fs.readFileSync(path.join(FIXTURES, 'cooperpress-year-in-review-issue.html'), 'utf8');
const SRE_ISSUE = fs.readFileSync(path.join(FIXTURES, 'sre-weekly-issue.html'), 'utf8');
const DEW_ISSUE = fs.readFileSync(path.join(FIXTURES, 'data-engineering-weekly-issue.html'), 'utf8');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-10-18T00:00:00Z');

function source(id: string, name: string): Source {
  return { id, name, url: 'https://example.com', type: 'RSS', enabled: true } as unknown as Source;
}

interface FeedPost {
  title: string;
  link: string;
  daysAgo: number;
  html: string;
}

/** base（既定は NOW）から daysAgo 日前に出た号のフィード */
function feedXml(posts: FeedPost[], base: number = NOW): string {
  const items = posts
    .map(
      (p) => `<item><title>${p.title}</title><link>${p.link}</link>
<pubDate>${new Date(base - p.daysAgo * DAY).toUTCString()}</pubDate>
<content:encoded><![CDATA[${p.html}]]></content:encoded></item>`
    )
    .join('\n');
  return `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Feed</title>${items}</channel></rss>`;
}

function textResponse(body: string, status = 200) {
  return { status, ok: status >= 200 && status < 300, headers: new Headers(), body: null, text: async () => body };
}

function redirectResponse(location: string, status = 301) {
  return { status, ok: false, headers: new Headers({ location }), body: null, text: async () => '' };
}

/** Cooperpress の転送 URL の番号 → 記事の URL（1005 は LinkedIn に転送される） */
function articleUrlFor(href: string): string {
  const id = href.match(/\/link\/(\d+)\/rss/)?.[1];
  return id === '1005'
    ? 'https://www.linkedin.com/pulse/some-post'
    : `https://articles.example/post-${id}?utm_source=javascriptweekly&id=keep#section`;
}

/** フィードは feedBody を返し、Cooperpress の転送 URL には Location で答える fetch */
function installFetch(feedBody: string, onLink?: (href: string, init: RequestInit) => unknown) {
  const fetchMock = jest.fn(async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith('https://cprss.s3.amazonaws.com/') || url.endsWith('/feed') || url.endsWith('/feed/')) {
      return textResponse(feedBody);
    }
    if (/\/link\/\d+\/rss$/.test(url)) {
      return (onLink?.(url, init) ?? redirectResponse(articleUrlFor(url))) as Response;
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  global.fetch = fetchMock as unknown as typeof global.fetch;
  return fetchMock;
}

/** 決まった種から作る乱数（実行ごとに違う並びを、再現できる形で作る） */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const jsWeekly = () =>
  new CuratedNewsletterFetcher(source('javascript_weekly', 'JavaScript Weekly'), { now: () => NOW });

describe('CuratedNewsletterFetcher: Cooperpress', () => {
  let originalFetch: typeof global.fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('記事の欄の記事だけを取り出し、転送を解決して追跡パラメータと # を落とす', async () => {
    installFetch(feedXml([{ title: 'Issue 806', link: 'https://javascriptweekly.com/issues/806', daysAgo: 5, html: COOPERPRESS_ISSUE }]));

    const { articles, errors } = await jsWeekly().fetch();

    expect(errors).toEqual([]);
    expect(articles.map((a) => [a.title, a.url]).sort()).toEqual(
      [
        ['Lead Article One', 'https://articles.example/post-1001?id=keep'],
        ['Article Section Feature', 'https://articles.example/post-1008?id=keep'],
        ['Compact Feature Without Host Hint', 'https://articles.example/post-1009?id=keep'],
        ['Short Article One', 'https://articles.example/post-1010?id=keep'],
        ['Short Article Two', 'https://articles.example/post-1012?id=keep'],
      ].sort()
    );
    for (const article of articles) {
      expect(article.content).toBeUndefined();
      expect(article.sourceId).toBe('javascript_weekly');
      expect(article.tagNames).toEqual(['JavaScript']);
      expect(article.publishedAt.getTime()).toBe(Date.parse(new Date(NOW - 5 * DAY).toUTCString()));
    }
  });

  it('転送ホストには HEAD で問い合わせ、記事ページには問い合わせない', async () => {
    const fetchMock = installFetch(feedXml([{ title: 'Issue 806', link: 'https://javascriptweekly.com/issues/806', daysAgo: 1, html: COOPERPRESS_ISSUE }]));

    await jsWeekly().fetch();

    const linkCalls = fetchMock.mock.calls.filter(([url]) => /\/link\//.test(String(url)));
    expect(linkCalls).toHaveLength(6);
    for (const [, init] of linkCalls) {
      expect(init).toEqual(expect.objectContaining({ method: 'HEAD', redirect: 'manual' }));
    }
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('https://articles.example/'))).toBe(false);
  });

  it('HEAD が 405 のときは同じ URL に GET で問い合わせる', async () => {
    installFetch(
      feedXml([{ title: 'Issue 806', link: 'https://javascriptweekly.com/issues/806', daysAgo: 1, html: COOPERPRESS_ISSUE }]),
      (href, init) => (href.includes('/1001/') && init.method === 'HEAD' ? textResponse('', 405) : undefined)
    );

    const { articles } = await jsWeekly().fetch();

    expect(articles.map((a) => a.url)).toContain('https://articles.example/post-1001?id=keep');
  });

  it('転送しないリンクと、転送ホストでないリンクは、問い合わせずに・失敗として飛ばす', async () => {
    const html = COOPERPRESS_ISSUE.replace(
      'https://javascriptweekly.com/link/1008/rss',
      'https://evil.example/link/1008/rss'
    );
    const fetchMock = installFetch(
      feedXml([{ title: 'Issue 806', link: 'https://javascriptweekly.com/issues/806', daysAgo: 1, html }]),
      (href) => (href.includes('/1009/') ? textResponse('<html></html>', 200) : undefined)
    );

    const { articles, errors } = await jsWeekly().fetch();

    const titles = articles.map((a) => a.title);
    expect(titles).not.toContain('Article Section Feature');
    expect(titles).not.toContain('Compact Feature Without Host Hint');
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('https://evil.example/'))).toBe(false);
    expect(errors.map((e) => e.message)).toEqual(['JavaScript Weekly: 転送の解決に失敗 2 本、締め切りで未処理 0 本']);
  });

  it('最新の2号を読む。休みで2週以上空いても、30日以内なら最新号を読む', async () => {
    const issue = (n: number, daysAgo: number) => ({
      title: `Issue ${n}`,
      link: `https://javascriptweekly.com/issues/${n}`,
      daysAgo,
      html: COOPERPRESS_ISSUE.replace(/\/link\/(\d+)\/rss/g, `/link/${n}$1/rss`),
    });
    installFetch(feedXml([issue(9, 16), issue(8, 23), issue(7, 30.5)]));

    const { articles } = await jsWeekly().fetch();

    const days = [...new Set(articles.map((a) => Math.round((NOW - a.publishedAt.getTime()) / DAY)))].sort();
    expect(days).toEqual([16, 23]);
    expect(articles).toHaveLength(12);
  });

  it('30日より古い号しか無いときは、何も返さず失敗にもしない（休み）', async () => {
    installFetch(feedXml([{ title: 'Issue 1', link: 'https://javascriptweekly.com/issues/1', daysAgo: 31, html: COOPERPRESS_ISSUE }]));

    const { articles, errors } = await jsWeekly().fetch();

    expect(articles).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('号はあるのに記事を1本も取り出せないときは SourceFormatError', async () => {
    installFetch(feedXml([{ title: 'Issue 900', link: 'https://javascriptweekly.com/issues/900', daysAgo: 1, html: '<div><p>New template</p></div>' }]));

    const { articles, errors } = await jsWeekly().fetch();

    expect(articles).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SourceFormatError);
  });

  it('協賛の枠だけが残り、記事を1本も取り出せないときも SourceFormatError', async () => {
    const sponsorOnly = COOPERPRESS_ISSUE.match(/<table[^>]*><tr><td[^>]*>\s*<p><span[^>]*><a href="https:\/\/javascriptweekly\.com\/link\/1004\/rss"[\s\S]*?<\/table>/)?.[0];
    expect(sponsorOnly).toContain('sponsor');
    installFetch(feedXml([{ title: 'Issue 901', link: 'https://javascriptweekly.com/issues/901', daysAgo: 1, html: `<table><tr><td>${sponsorOnly}</td></tr></table>` }]));

    const { articles, errors } = await jsWeekly().fetch();

    expect(articles).toEqual([]);
    expect(errors.some((e) => e instanceof SourceFormatError)).toBe(true);
  });

  // 編集後記の文は 2026 年の年末号の実物（Node Weekly・Postgres Weekly と Frontend Focus）
  it.each([
    "🎄 This is the final issue of 2026, so we're looking back at what happened this year.",
    "🎄 With 2026 coming to a close, this week's issue looks back at how the year shook out.",
  ])(
    '年の振り返りの号（編集後記「%s」）は記事の欄が無いので、記事を取り出さず失敗にもしない。前の号の記事は返す',
    async (note) => {
      const review = COOPERPRESS_YEAR_IN_REVIEW.replace(
        /🎄 This is the final issue of 2026[^<]*/,
        note
      );
      expect(review).toContain(note);
      installFetch(
        feedXml([
          {
            title: 'The year in review',
            link: 'https://javascriptweekly.com/issues/905',
            daysAgo: 1,
            html: review,
          },
          {
            title: 'Issue 904',
            link: 'https://javascriptweekly.com/issues/904',
            daysAgo: 8,
            html: COOPERPRESS_ISSUE,
          },
        ])
      );

      const { articles, errors } = await jsWeekly().fetch();

      expect(errors).toEqual([]);
      expect(articles.map((a) => a.title).sort()).toEqual(
        [
          'Lead Article One',
          'Article Section Feature',
          'Compact Feature Without Host Hint',
          'Short Article One',
          'Short Article Two',
        ].sort()
      );
    }
  );

  it('振り返りの語が記事の紹介文（リンクのある表）にあるだけなら、記事0本の号は SourceFormatError のまま', async () => {
    // 編集後記を消し、同じ文を紹介文の段落に移す。紹介文の語では振り返りの号とみなさない
    const blurbOnly = COOPERPRESS_YEAR_IN_REVIEW.replace(
      /<p>🎄 This is the final issue of 2026[^<]*<\/p>/,
      '<p>Notes</p>'
    ).replace(
      '<p>Several threads ran throughout the year',
      "<p>This is the final issue of 2026, so we're looking back at the year. Several threads ran throughout the year"
    );
    expect(blurbOnly).not.toContain('🎄');
    expect(blurbOnly).toContain('final issue of 2026');
    installFetch(
      feedXml([
        {
          title: 'Issue 906',
          link: 'https://javascriptweekly.com/issues/906',
          daysAgo: 1,
          html: blurbOnly,
        },
      ])
    );

    const { articles, errors } = await jsWeekly().fetch();

    expect(articles).toEqual([]);
    expect(errors.some((e) => e instanceof SourceFormatError)).toBe(true);
  });

  it('年内最後の号の告知（final issue of 2026）だけで振り返りの文が無ければ、記事0本の号は SourceFormatError のまま', async () => {
    // 記事の欄のある年内最後の号の形が変わったときに、失敗を見逃さないため
    const finalOnly = COOPERPRESS_YEAR_IN_REVIEW.replace(
      /🎄 This is the final issue of 2026[^<]*/,
      "🎄 This is the final issue of 2026. We'll be back on January 7."
    );
    expect(finalOnly).toContain('final issue of 2026. We');
    installFetch(feedXml([{ title: 'Issue 907', link: 'https://javascriptweekly.com/issues/907', daysAgo: 1, html: finalOnly }]));

    const { articles, errors } = await jsWeekly().fetch();

    expect(articles).toEqual([]);
    expect(errors.some((e) => e instanceof SourceFormatError)).toBe(true);
  });

  it('振り返りの文の下に見出しの記事の形で並ぶ過去の人気記事は取り出さず、次の欄の見出しからは今までどおり取り出す', async () => {
    // React Status #502 の形: 「🗓️ React's Top Links of 2026」の見出しと振り返りの文の下に、1年の人気記事が見出しの記事の形で並ぶ
    const topLinks = COOPERPRESS_ISSUE.replace(
      '<td>JavaScript Weekly</td>',
      "<td>JavaScript Weekly</td></tr></table><table><tr><td><p>🗓️ Top Links of 2026</p></td></tr></table><table><tr><td><p>A quick look back at the most popular things we covered in 2026, based on unique reader clicks:</p></td>"
    );
    expect(topLinks).not.toBe(COOPERPRESS_ISSUE);
    installFetch(feedXml([{ title: 'Issue 908', link: 'https://javascriptweekly.com/issues/908', daysAgo: 1, html: topLinks }]));

    const { articles, errors } = await jsWeekly().fetch();

    expect(errors).toEqual([]);
    expect(articles.map((a) => a.title).sort()).toEqual(
      ['Article Section Feature', 'Compact Feature Without Host Hint', 'Short Article One', 'Short Article Two'].sort()
    );
  });

  // 「Code Tools for Everyone」は道具の欄の名前（Code & Tools）の語を含むが、欄の見出しの実物と一致しないので特集の見出し
  it.each(['Big Framework Reaches 1.0', 'Code Tools for Everyone'])(
    '最初の欄が特集の見出し「%s」で始まっても、その下の記事を最初の欄の記事として取り出す',
    async (headline) => {
      // React Status #494 の形: 誌名の見出しの代わりに、リンクの無い短い表で特集の見出しが置かれ、その下に最初の欄の記事が並ぶ
      const headlined = COOPERPRESS_ISSUE.replace('<td>JavaScript Weekly</td>', `<td><p>${headline}</p></td>`);
      expect(headlined).not.toBe(COOPERPRESS_ISSUE);
      installFetch(feedXml([{ title: 'Issue 902', link: 'https://javascriptweekly.com/issues/902', daysAgo: 1, html: headlined }]));

      const { articles, errors } = await jsWeekly().fetch();

      expect(errors).toEqual([]);
      expect(articles.map((a) => a.title).sort()).toEqual(
        ['Lead Article One', 'Article Section Feature', 'Compact Feature Without Host Hint', 'Short Article One', 'Short Article Two'].sort()
      );
    }
  );

  it('号の先頭が道具の欄の見出しの実物（🛠 Code & Tools）なら特集の見出しとは扱わず、その下の記事は除く', async () => {
    const toolsFirst = COOPERPRESS_ISSUE.replace('<td>JavaScript Weekly</td>', '<td><p>🛠 Code &amp; Tools</p></td>');
    expect(toolsFirst).not.toBe(COOPERPRESS_ISSUE);
    installFetch(feedXml([{ title: 'Issue 904', link: 'https://javascriptweekly.com/issues/904', daysAgo: 1, html: toolsFirst }]));

    const { articles, errors } = await jsWeekly().fetch();

    expect(errors).toEqual([]);
    expect(articles.map((a) => a.title).sort()).toEqual(
      ['Article Section Feature', 'Compact Feature Without Host Hint', 'Short Article One', 'Short Article Two'].sort()
    );
  });

  it('記事を取った後に出てくる知らない名前の欄は一回きりの欄として除き、WARN を出す（記事の欄の名前が変わったときも同じ）', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const renamed = COOPERPRESS_ISSUE.replace('📖 Articles and Videos', 'Deep Reads');
    installFetch(feedXml([{ title: 'Issue 903', link: 'https://javascriptweekly.com/issues/903', daysAgo: 1, html: renamed }]));

    const { articles, errors } = await jsWeekly().fetch();

    expect(errors).toEqual([]);
    expect(articles.map((a) => a.title)).toEqual(['Lead Article One']);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'JavaScript Weekly', sections: ['Deep Reads'] }),
      expect.stringContaining('知らない名前の欄を除いた')
    );
    warn.mockRestore();
  });

  it('フィードを取れないときは例外を投げずにエラーを返す', async () => {
    global.fetch = jest.fn(async () => textResponse('', 503)) as unknown as typeof global.fetch;

    const { articles, errors } = await jsWeekly().fetch();

    expect(articles).toEqual([]);
    expect(errors[0].message).toContain('JavaScript Weekly: フィードの取得に失敗');
  });

  it('締め切りを過ぎたら、解決できた分だけ返し、その後は問い合わせを始めない', async () => {
    // 1001 だけすぐに転送を返し、ほかは中断されるまで応答しない
    const fetchMock = installFetch(
      feedXml([{ title: 'Issue 806', link: 'https://javascriptweekly.com/issues/806', daysAgo: 1, html: COOPERPRESS_ISSUE }], Date.now()),
      (href, init) =>
        href.includes('/1001/')
          ? undefined
          : new Promise((_, reject) =>
              init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
            )
    );
    // ほかのリンクは中断されるまで応答しないので、結果は締め切りの長さに依らない。前処理（フィードの解析など）が
    // 遅い CI でも 1001 の解決が締め切りの前に終わるよう、余裕を取る
    const fetcher = new CuratedNewsletterFetcher(source('javascript_weekly', 'JavaScript Weekly'), {
      deadlineMs: 1000,
      random: () => 0.999, // 並べ替えない（1001 が最初に問い合わせられる）
    });

    const result = await fetcher.fetch();
    const callsAtReturn = fetchMock.mock.calls.length;
    const articlesAtReturn = [...result.articles];
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(result.articles.map((a) => a.title)).toEqual(['Lead Article One']);
    expect(result.errors.map((e) => e.message)).toEqual([
      'JavaScript Weekly: 転送の解決に失敗 0 本、締め切りで未処理 5 本',
    ]);
    expect(fetchMock.mock.calls.length).toBe(callsAtReturn);
    expect(result.articles).toEqual(articlesAtReturn);
  });

  it('応答が一様に遅く1回で全部を解決できなくても、実行ごとに順が変わり、数回で全部に届く', async () => {
    const seen = new Set<string>();
    const perRun: number[] = [];
    for (let run = 1; run <= 12; run++) {
      installFetch(
        feedXml([{ title: 'Issue 806', link: 'https://javascriptweekly.com/issues/806', daysAgo: 1, html: COOPERPRESS_ISSUE }], Date.now()),
        (href) => new Promise((resolve) => setTimeout(() => resolve(redirectResponse(articleUrlFor(href))), 100))
      );
      // 応答は 100ms、締め切りは 250ms。最初の3本は解決でき、次の問い合わせ（200ms 空ける）は締め切りの後になる。
      // 前処理に使える余裕は 約150ms
      const fetcher = new CuratedNewsletterFetcher(source('javascript_weekly', 'JavaScript Weekly'), {
        deadlineMs: 250,
        random: seeded(run),
      });
      const { articles } = await fetcher.fetch();
      perRun.push(articles.length);
      articles.forEach((a) => seen.add(a.title));
    }

    // 1回では並列の3本しか解決できない（次の問い合わせまで 200ms 空ける）
    expect(Math.max(...perRun)).toBeLessThanOrEqual(3);
    expect([...seen].sort()).toEqual(
      ['Lead Article One', 'Article Section Feature', 'Compact Feature Without Host Hint', 'Short Article One', 'Short Article Two'].sort()
    );
  });
});

describe('extractCooperpressIssue: 年の振り返りの文', () => {
  it.each([
    ["🎄 This is the final issue of 2026, so we're looking back at what happened in the Node world each month this year.", true],
    ["🎄 With 2026 coming to a close, this week's issue looks back at how the year shook out.", true],
    ['A quick look back at the most popular things we covered in 2026, based on unique reader clicks:', true],
    ["🎄 This is the final issue of 2026. We'll be back on January 7.", false],
    ['Looking back at 1000 issues of JavaScript Weekly.', false],
    ['We are looking back at the State of JS 2025 results.', false],
  ])('リンクの無い表の「%s」を振り返りの文とみなすか: %s', (note, expected) => {
    const result = extractCooperpressIssue(`<table><tr><td><p>${note}</p></td></tr></table>`, 'JavaScript Weekly');
    expect(result.yearInReview).toBe(expected);
  });
});

describe('filterArticleUrl', () => {
  it('トップページは除き、クエリで記事を指す URL は残す', () => {
    expect(filterArticleUrl('https://blog.example/', [])).toEqual({ ok: false, reason: 'homepage' });
    expect(filterArticleUrl('https://blog.example/?utm_source=x', [])).toEqual({ ok: false, reason: 'homepage' });
    expect(filterArticleUrl('https://blog.example/?p=123&utm_source=x', [])).toEqual({
      ok: true,
      url: 'https://blog.example/?p=123',
    });
    // 記事を指さないクエリだけなら、トップページとして除く
    expect(filterArticleUrl('https://blog.example/?lang=en', [])).toEqual({ ok: false, reason: 'homepage' });
    expect(filterArticleUrl('https://blog.example/?utm_id=newsletter', [])).toEqual({ ok: false, reason: 'homepage' });
  });

  it('追跡パラメータが無ければクエリを書き直さない', () => {
    expect(filterArticleUrl('https://a.example/post?a&b=1#top', [])).toEqual({ ok: true, url: 'https://a.example/post?a&b=1' });
  });
});

describe('resolveRedirectLinks', () => {
  let originalFetch: typeof global.fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('締め切りを過ぎてから呼ばれたら、1回も問い合わせない', async () => {
    const fetchMock = jest.fn(async (url: unknown) => redirectResponse(articleUrlFor(String(url))));
    global.fetch = fetchMock as unknown as typeof global.fetch;

    const outcome = await resolveRedirectLinks(['https://javascriptweekly.com/link/1001/rss'], {
      redirectOrigin: 'https://javascriptweekly.com',
      concurrency: 3,
      requestTimeoutMs: 1000,
      intervalMs: 0,
      deadlineAt: Date.now() - 1000,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcome).toEqual({ resolved: new Map(), failed: 0, unresolved: 1 });
  });
});

describe('CuratedNewsletterFetcher: SRE Weekly', () => {
  let originalFetch: typeof global.fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('記事の枠の直接の URL を使い、SNS を除き、medium.com の著者の記事は残す', async () => {
    const fetchMock = installFetch(feedXml([{ title: 'SRE Weekly Issue #538', link: 'https://sreweekly.com/sre-weekly-issue-538/', daysAgo: 6, html: SRE_ISSUE }]));

    const { articles, errors } = await new CuratedNewsletterFetcher(source('sre_weekly', 'SRE Weekly'), { now: () => NOW }).fetch();

    expect(errors).toEqual([]);
    expect(articles.map((a) => [a.title, a.url]).sort()).toEqual(
      [
        ['Incident Article', 'https://incident.example/blog/building-investigations'],
        ['Medium Author Post', 'https://medium.com/@someauthor/postmortem-story-1a2b3c'],
      ].sort()
    );
    expect(articles.every((a) => a.tagNames?.[0] === 'SRE' && a.content === undefined)).toBe(true);
    // フィードの1回だけ（転送の解決はしない）
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('資格情報を含む直接のリンクは保存しない', async () => {
    installFetch(
      feedXml([{ title: 'SRE Weekly Issue #539', link: 'https://sreweekly.com/sre-weekly-issue-539/', daysAgo: 1,
        html: SRE_ISSUE.replace('https://incident.example/blog/building-investigations', 'https://user:example-password@incident.example/blog/building-investigations') }])
    );

    const { articles } = await new CuratedNewsletterFetcher(source('sre_weekly', 'SRE Weekly'), { now: () => NOW }).fetch();

    expect(articles.map((a) => a.title)).toEqual(['Medium Author Post']);
  });
});

describe('CuratedNewsletterFetcher: Data Engineering Weekly（形の変化）', () => {
  let originalFetch: typeof global.fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('号のタイトルの書き方が変わっても、記事の節が並んでいれば号として1本ずつ取り出す', async () => {
    installFetch(feedXml([{ title: 'Data Engineering Weekly: Issue 293', link: 'https://www.dataengineeringweekly.com/p/dew-293', daysAgo: 2, html: DEW_ISSUE }]));

    const { articles } = await new CuratedNewsletterFetcher(source('data_engineering_weekly', 'Data Engineering Weekly'), { now: () => NOW }).fetch();

    expect(articles.map((a) => a.url).sort()).toEqual(
      ['https://blog.example/post/stream-store', 'https://medium.com/company-a/how-we-migrated-1234'].sort()
    );
  });

  it('URL として壊れたエッセイがあっても、ほかの記事は返す', async () => {
    installFetch(
      feedXml([
        { title: 'A Broken Essay', link: 'not-a-url', daysAgo: 1, html: '<p>Essay</p>' },
        { title: 'Data Engineering Weekly #292', link: 'https://www.dataengineeringweekly.com/p/dew-292', daysAgo: 3, html: DEW_ISSUE },
      ])
    );

    const { articles } = await new CuratedNewsletterFetcher(source('data_engineering_weekly', 'Data Engineering Weekly'), { now: () => NOW }).fetch();

    expect(articles).toHaveLength(2);
  });
});

describe('CuratedNewsletterFetcher: Data Engineering Weekly', () => {
  let originalFetch: typeof global.fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('号とエッセイを分けて読み、号は最新の2つ、エッセイは本文つきの1本の記事にする', async () => {
    installFetch(
      feedXml([
        { title: 'The Self-Organizing Data Stack', link: 'https://www.dataengineeringweekly.com/p/the-self-organizing-data-stack', daysAgo: 1, html: '<p>Essay body</p>' },
        { title: 'Data Engineering Weekly #292', link: 'https://www.dataengineeringweekly.com/p/data-engineering-weekly-292', daysAgo: 3, html: DEW_ISSUE },
        { title: 'Data Engineering Weekly #291', link: 'https://www.dataengineeringweekly.com/p/data-engineering-weekly-291', daysAgo: 10, html: DEW_ISSUE.replace(/stream-store/g, 'stream-store-291').replace(/how-we-migrated-1234/g, 'how-we-migrated-291') },
        { title: 'Data Engineering Weekly #290', link: 'https://www.dataengineeringweekly.com/p/data-engineering-weekly-290', daysAgo: 17, html: DEW_ISSUE.replace(/stream-store/g, 'stream-store-290') },
      ])
    );

    const { articles, errors } = await new CuratedNewsletterFetcher(source('data_engineering_weekly', 'Data Engineering Weekly'), { now: () => NOW }).fetch();

    expect(errors).toEqual([]);
    expect(articles.map((a) => a.url).sort()).toEqual(
      [
        'https://www.dataengineeringweekly.com/p/the-self-organizing-data-stack',
        'https://medium.com/company-a/how-we-migrated-1234',
        'https://blog.example/post/stream-store',
        'https://medium.com/company-a/how-we-migrated-291',
        'https://blog.example/post/stream-store-291',
      ].sort()
    );
    const essay = articles.find((a) => a.title === 'The Self-Organizing Data Stack');
    expect(essay?.content).toBe('<p>Essay body</p>');
    expect(articles.find((a) => a.url.endsWith('how-we-migrated-1234'))?.title).toBe('Company A: How We Migrated a Data Lake');
    // 案内（Event Alert・Editor’s Note）・協賛・LinkedIn は入らない
    expect(articles.some((a) => /luma\.com|event\.example|linkedin\.com|sponsor\.example/.test(a.url))).toBe(false);
  });
});
