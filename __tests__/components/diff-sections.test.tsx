import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { DiffMainContent } from '@/app/trends/diff/_components/diff-sections';
import {
  getGroupedChanges,
  type DiffSummaryResponse,
} from '@/app/trends/diff/_components/diff-utils';

const data: DiffSummaryResponse = {
  success: true,
  week: '2026-W40',
  previousWeek: '2026-W39',
  data: [
    {
      categorySlug: 'ai_ml',
      categoryName: 'AI/ML',
      currentPeriod: '2026-W40',
      baselinePeriod: '2026-W39',
      changes: [
        {
          type: 'new',
          topic: 'RAG',
          description: '0→8件。社内文書の検索に使う実装の報告が増えた',
          significance: 'high',
          relatedArticleIds: ['a1', 'gone'],
        },
      ],
      unchanged: [],
      modelVersion: 'm',
      promptVersion: '1',
      generatedAt: '2026-10-04T00:00:00.000Z',
    },
  ],
  articles: { a1: { id: 'a1', title: '関連記事の題名' } },
  meta: { totalCategories: 6, summarizedCategories: 1 },
};

function renderContent(response: DiffSummaryResponse) {
  render(
    <DiffMainContent
      data={response}
      grouped={getGroupedChanges(response)}
      hoveredTopic={null}
      onHoverEnter={jest.fn()}
      onHoverLeave={jest.fn()}
    />
  );
}

describe('DiffMainContent: 関連記事', () => {
  it('題名を引けた記事だけを、開閉ボタンから出す', async () => {
    renderContent(data);

    await userEvent.click(screen.getByRole('button', { name: '関連記事 1 件' }));

    expect(screen.getByRole('link', { name: '関連記事の題名' })).toHaveAttribute(
      'href',
      '/articles/a1'
    );
  });

  it('題名を引けなかった応答でも、トピックは出す', () => {
    const { articles: _articles, ...withoutTitles } = data;
    renderContent(withoutTitles);

    expect(screen.getByText('RAG')).toBeInTheDocument();
    expect(screen.queryByTestId('topic-related-toggle')).not.toBeInTheDocument();
  });
});
