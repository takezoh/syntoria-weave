import type {ItemActor, ItemComment} from '../../data/types';
import type {UiCommentsState} from './types';

export type CommentAuthorLabel = 'You' | 'AI';

export interface CommentRow {
  readonly id: string;
  readonly text: string;
  readonly authorKind: ItemActor['kind'];
  readonly authorLabel: CommentAuthorLabel;
  readonly createdAt: string;
  readonly time: string;
}

export interface CommentPage {
  readonly comments: readonly ItemComment[];
  readonly next_id: string | null;
}

export interface CommentView {
  readonly itemId: string | null;
  readonly status: 'hidden' | 'loading' | 'ready' | 'error';
  readonly rows: readonly CommentRow[];
  readonly nextId: string | null;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly draft: string;
  readonly validation: string | null;
  readonly canPost: boolean;
  readonly disabled: boolean;
  readonly empty: boolean;
}

export function commentAuthorLabel(kind: ItemActor['kind']): CommentAuthorLabel {
  return kind === 'bot' ? 'AI' : 'You';
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Chronological display order; commit revision then ID break equal timestamps without mutating the input array. */
export function orderComments(comments: readonly ItemComment[]): readonly ItemComment[] {
  return [...comments].sort((left, right) => timestamp(left.created_at) - timestamp(right.created_at)
    || left.revision - right.revision
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** Flat chronological comment rows with author labels and injected time formatting. */
export function projectComments(input: {
  readonly comments: readonly ItemComment[];
  readonly formatTime: (value: string) => string;
}): readonly CommentRow[] {
  return orderComments(input.comments).map(comment => ({
    id: comment.id,
    text: comment.text,
    authorKind: comment.author.kind,
    authorLabel: commentAuthorLabel(comment.author.kind),
    createdAt: comment.created_at,
    time: input.formatTime(comment.created_at),
  }));
}

export function validateCommentText(text: string): string | null {
  if (typeof text !== 'string' || text.trim() === '') return 'Write a comment before posting.';
  if (text.length > 65536) return 'A post must be at most 65536 characters.';
  return null;
}

/** Keeps every loaded page and confirmed post once, ordered for display. */
export function mergeComments(
  current: readonly ItemComment[],
  incoming: readonly ItemComment[],
  itemId?: string,
): readonly ItemComment[] {
  const byId = new Map(current.map(comment => [comment.id, comment]));
  for (const comment of incoming) if (itemId === undefined || comment.item_id === itemId) byId.set(comment.id, comment);
  return orderComments([...byId.values()]);
}

export function validCommentPage(value: unknown): value is CommentPage {
  const page = value as {comments?: unknown; next_id?: unknown} | null;
  if (!page || typeof page !== 'object' || !Array.isArray(page.comments)) return false;
  if (page.next_id !== null && typeof page.next_id !== 'string') return false;
  return page.comments.every(row => {
    const comment = row as Partial<ItemComment> | null;
    return Boolean(comment && typeof comment === 'object'
      && typeof comment.id === 'string' && typeof comment.item_id === 'string'
      && typeof comment.text === 'string' && typeof comment.created_at === 'string'
      && Number.isSafeInteger(comment.revision)
      && comment.author && typeof comment.author === 'object'
      && typeof comment.author.id === 'string' && (comment.author.kind === 'user' || comment.author.kind === 'bot'));
  });
}

/** Applies a confirmed post receipt without discarding a newer draft. */
export function acknowledgeComment(
  state: UiCommentsState,
  itemId: string,
  confirmed: readonly ItemComment[],
  text: string,
): UiCommentsState {
  if (state.itemId !== itemId) return state;
  return {
    ...state,
    status: 'ready',
    comments: mergeComments(state.comments, confirmed, itemId),
    error: null,
    draft: state.draft === text ? '' : state.draft,
  };
}

/** Read-only panel data: pure projection from the comment state, formatter and mutation lock. */
export function projectCommentView(
  state: UiCommentsState | null,
  formatTime: (value: string) => string,
  blocked: boolean,
  unavailable = false,
): CommentView {
  if (!state) return {
    itemId: null, status: 'hidden', rows: [], nextId: null, loadingMore: false,
    error: null, draft: '', validation: null, canPost: false, disabled: true, empty: false,
  };
  const validation = validateCommentText(state.draft);
  const rows = projectComments({comments: state.comments, formatTime});
  return {
    itemId: state.itemId,
    status: state.status,
    rows,
    nextId: state.nextId,
    loadingMore: state.loadingMore,
    error: state.error,
    draft: state.draft,
    validation: state.draft.length > 0 ? validation : null,
    canPost: !blocked && !unavailable && state.status !== 'loading' && validation === null,
    disabled: unavailable,
    empty: state.status === 'ready' && rows.length === 0,
  };
}
