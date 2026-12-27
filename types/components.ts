// コンポーネント関連の型定義
import { ArticleCardData, ArticleWithRelations, ArticleWithUserData, SourceWithCount, TagWithCount } from './models';

// 表示モード
export type ViewMode = 'card' | 'list' | 'compact';

// 記事カード
// Note: article can have companyName and contentLength fields when fetched from API
// - companyName: for hatena_blog_dev articles
// - contentLength: pre-calculated content length for reading time display (content itself is excluded for performance)
export interface ArticleCardProps {
  article: ArticleCardData & {
    companyName?: string;
    contentLength?: number | null;
    /** contentLength の無い記事で、CompactCard が文字数を出すのに使う */
    content?: string | null;
  };
  showSource?: boolean;
  showTags?: boolean;
  onTagClick?: (tagName: string) => void;
  /** Side-effect callback (e.g. save scroll position). Does NOT replace navigation. */
  onArticleClick?: (articleId?: string) => void;
  isFavorited?: boolean;
  onToggleFavorite?: () => void;
  /**
   * お気に入り状態を各カードが自分で API から取得する（ISR / Server Component の
   * ページ用）。isFavorited を渡せない画面で未指定のままだと常に「未登録」表示に
   * なるため、そうした画面ではこれを true にする。
   */
  fetchInitialStatus?: boolean;
  /**
   * 親が isFavorited を取得中（一覧画面のバッチ取得）。FavoriteButton を
   * 取得中の表示・無効化にする
   */
  isFavoriteLoading?: boolean;
}

// 記事リスト
export interface ArticleListProps {
  articles: ArticleWithUserData[];
  viewMode?: ViewMode; // 追加
  loading?: boolean;
  error?: string;
  onLoadMore?: () => void;
  hasMore?: boolean;
  onArticleClick?: (articleId?: string) => void;
  currentFilters?: Record<string, string>;
  className?: string;
  /** 同じストーリーの記事を1枚にまとめる（issue #723。ホームの一覧で使う） */
  groupStories?: boolean;
  /**
   * カード表示で、画像の無い記事にも 16:9 の空の枠を出して同じ行の高さを揃える。
   * 画像がほぼ無い一覧（/papers の arXiv）では false にして、空の枠を並べない
   */
  thumbnailPlaceholder?: boolean;
}

// 記事リストアイテム（リスト形式用）
export interface ArticleListItemProps {
  // companyName: hatena_blog_dev の記事で、ソース名の代わりに会社名を出す（ArticleCardProps と同じ）
  article: ArticleWithRelations & { companyName?: string };
  onTagClick?: (tagName: string) => void;
  articleIndex?: number;
  totalArticleCount?: number;
  currentFilters?: Record<string, string>;
  onArticleClick?: (articleId?: string) => void;
  isRead?: boolean;
  isFavorited?: boolean;
  onToggleFavorite?: () => void;
}

// 表示モード切り替えボタン
export interface ViewModeToggleProps {
  currentMode: ViewMode;
}

// ソースセレクター
export interface SourceSelectorProps {
  sources: SourceWithCount[];
  selectedSource?: string;
  onSourceChange: (sourceId: string) => void;
  showCount?: boolean;
}

// タグクラウド
export interface TagCloudProps {
  tags: TagWithCount[];
  selectedTags?: string[];
  onTagClick: (tagName: string) => void;
  maxTags?: number;
  showCount?: boolean;
}

// 検索バー
export interface SearchBarProps {
  query: string;
  onQueryChange: (query: string) => void;
  onSearch: () => void;
  placeholder?: string;
  showAdvanced?: boolean;
}

// フィルターパネル
export interface FilterPanelProps {
  filters: FilterOptions;
  onFiltersChange: (filters: FilterOptions) => void;
  sources: SourceWithCount[];
  tags: TagWithCount[];
}

export interface FilterOptions {
  source?: string;
  tags?: string[];
  startDate?: Date;
  endDate?: Date;
  minQuality?: number;
  maxQuality?: number;
  sortBy?: SortOption;
  sortOrder?: 'asc' | 'desc';
}

export type SortOption = 
  | 'publishedAt'
  | 'qualityScore'
  | 'bookmarks'
  | 'userVotes'
  | 'createdAt';

// ページネーション
export interface PaginationProps {
  currentPage: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  showInfo?: boolean;
}

// スケルトンローダー
export interface SkeletonProps {
  width?: string | number;
  height?: string | number;
  className?: string;
  variant?: 'text' | 'circular' | 'rectangular';
}

// エラー表示
export interface ErrorMessageProps {
  error: string | Error;
  onRetry?: () => void;
  showDetails?: boolean;
}

// 統計表示
export interface StatsCardProps {
  title: string;
  value: number | string;
  icon?: React.ReactNode;
  trend?: {
    value: number;
    isPositive: boolean;
  };
  className?: string;
}

// モーダル
export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  children: React.ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
}
