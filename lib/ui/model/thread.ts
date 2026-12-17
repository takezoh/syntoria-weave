import type {ItemActor, ItemComment} from '../../data/types';
import type {UiThreadState} from './types';

export type ThreadAuthorLabel = 'You' | 'AI';

export interface ThreadRow {
  readonly id: string;
  readonly text: string;
  readonly authorKind: ItemActor['kind'];
  readonly authorLabel: ThreadAuthorLabel;
  readonly createdAt: string;
  readonly time: string;
}

export interface ThreadPage {
  readonly posts: readonly ItemComment[];
  readonly next_id: string | null;
}

export interface ThreadView {
  readonly itemId: string | null;
  readonly status: 'hidden' | 'loading' | 'ready' | 'error';
  readonly rows: readonly ThreadRow[];
  readonly nextId: string | null;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly draft: string;
  readonly validation: string | null;
  readonly canPost: boolean;
  readonly disabled: boolean;
  readonly empty: boolean;
}

export function threadAuthorLabel(kind: ItemActor['kind']): ThreadAuthorLabel {
  return kind === 'bot' ? 'AI' : 'You';
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Chronological display order; commit revision then ID break equal timestamps without mutating the input array. */
export function orderThreadPosts(posts: readonly ItemComment[]): readonly ItemComment[] {
  return [...posts].sort((left, right) => timestamp(left.created_at) - timestamp(right.created_at)
    || left.revision - right.revision
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/**
 * Flat chronological comment rows with author and injected time formatting. Stored reply references
 * do not change order or presentation; the UI does not inspect them.
 */
export function projectThreadPosts(input: {
  readonly posts: readonly ItemComment[];
  readonly formatTime: (value: string) => string;
}): readonly ThreadRow[] {
  return orderThreadPosts(input.posts).map(post => ({
    id: post.id,
    text: post.text,
    authorKind: post.author.kind,
    authorLabel: threadAuthorLabel(post.author.kind),
    createdAt: post.created_at,
    time: input.formatTime(post.created_at),
  }));
}

export function validateThreadPostText(text: string): string | null {
  if (typeof text !== 'string' || text.trim() === '') return 'Write a comment before posting.';
  if (text.length > 65536) return 'A post must be at most 65536 characters.';
  return null;
}

/** Keeps every loaded page and confirmed post once, ordered for display. */
export function mergeThreadPosts(
  current: readonly ItemComment[],
  incoming: readonly ItemComment[],
  itemId?: string,
): readonly ItemComment[] {
  const byId = new Map(current.map(post => [post.id, post]));
  for (const post of incoming) if (itemId === undefined || post.item_id === itemId) byId.set(post.id, post);
  return orderThreadPosts([...byId.values()]);
}

export function validThreadPage(value: unknown): value is ThreadPage {
  const page = value as {posts?: unknown; next_id?: unknown} | null;
  if (!page || typeof page !== 'object' || !Array.isArray(page.posts)) return false;
  if (page.next_id !== null && typeof page.next_id !== 'string') return false;
  return page.posts.every(row => {
    const comment = row as Partial<ItemComment> & {reply_to?: unknown} | null;
    return Boolean(comment && typeof comment === 'object'
      && typeof comment.id === 'string' && typeof comment.item_id === 'string'
      && typeof comment.text === 'string' && typeof comment.created_at === 'string'
      && Number.isSafeInteger(comment.revision)
      && !Object.hasOwn(comment, 'reply_to')
      && comment.author && typeof comment.author === 'object'
      && typeof comment.author.id === 'string' && (comment.author.kind === 'user' || comment.author.kind === 'bot'));
  });
}

/** Applies a confirmed post receipt without discarding a newer draft. */
export function acknowledgeThreadPost(
  thread: UiThreadState,
  itemId: string,
  confirmed: readonly ItemComment[],
  text: string,
): UiThreadState {
  if (thread.itemId !== itemId) return thread;
  return {
    ...thread,
    status: 'ready',
    posts: mergeThreadPosts(thread.posts, confirmed, itemId),
    error: null,
    draft: thread.draft === text ? '' : thread.draft,
  };
}

/** Read-only panel data: pure projection from the thread state, formatter and mutation lock. */
export function projectThreadView(
  thread: UiThreadState | null,
  formatTime: (value: string) => string,
  blocked: boolean,
  unavailable = false,
): ThreadView {
  if (!thread) return {
    itemId: null, status: 'hidden', rows: [], nextId: null, loadingMore: false,
    error: null, draft: '', validation: null, canPost: false, disabled: true, empty: false,
  };
  const validation = validateThreadPostText(thread.draft);
  const rows = projectThreadPosts({posts: thread.posts, formatTime});
  return {
    itemId: thread.itemId,
    status: thread.status,
    rows,
    nextId: thread.nextId,
    loadingMore: thread.loadingMore,
    error: thread.error,
    draft: thread.draft,
    validation: thread.draft.length > 0 ? validation : null,
    canPost: !blocked && !unavailable && thread.status !== 'loading' && validation === null,
    disabled: unavailable,
    empty: thread.status === 'ready' && rows.length === 0,
  };
}
