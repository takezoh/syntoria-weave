import type {ItemActor, ItemThreadPost} from '../../data/types';
import type {ThreadReplyTarget, UiThreadState} from './types';

/** How deep a reply may be indented in the panel; deeper replies keep the same level. */
const MAX_THREAD_DEPTH = 4;

export type ThreadAuthorLabel = 'You' | 'AI';

export interface ThreadRow {
  readonly id: string;
  readonly text: string;
  readonly authorKind: ItemActor['kind'];
  readonly authorLabel: ThreadAuthorLabel;
  readonly createdAt: string;
  readonly time: string;
  readonly depth: number;
  readonly replyTo: string | null;
  readonly parentLoaded: boolean;
  /** Shown only when the replied-to post is not among the loaded posts. */
  readonly replyContext: string | null;
  readonly replying: boolean;
}

export interface ThreadPage {
  readonly posts: readonly ItemThreadPost[];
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
  readonly reply: ThreadReplyTarget | null;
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

/** Chronological display order; the ID breaks equal timestamps without mutating the input array. */
export function orderThreadPosts(posts: readonly ItemThreadPost[]): readonly ItemThreadPost[] {
  return [...posts].sort((left, right) => timestamp(left.created_at) - timestamp(right.created_at)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

export interface ThreadRelation {
  readonly id: string;
  readonly parentId: string | null;
  readonly parentLoaded: boolean;
  readonly depth: number;
}

/**
 * Depth-first reply order. A reply whose parent is not loaded stays visible at the root, and a cycle that
 * the server never stores cannot hide a post. Input rows are never mutated.
 */
export function replyRelations(posts: readonly ItemThreadPost[]): readonly ThreadRelation[] {
  const ordered = orderThreadPosts(posts);
  const byId = new Map(ordered.map(post => [post.id, post]));
  const roots: ItemThreadPost[] = [];
  const children = new Map<string, ItemThreadPost[]>();
  for (const post of ordered) {
    const parent = post.reply_to !== null && post.reply_to !== post.id ? byId.get(post.reply_to) : undefined;
    if (parent) {
      const list = children.get(parent.id) ?? [];
      list.push(post);
      children.set(parent.id, list);
    } else {
      roots.push(post);
    }
  }
  const rows: ThreadRelation[] = [];
  const seen = new Set<string>();
  const visit = (post: ItemThreadPost, depth: number, parentLoaded: boolean) => {
    if (seen.has(post.id)) return;
    seen.add(post.id);
    rows.push({id: post.id, parentId: post.reply_to, parentLoaded, depth: Math.min(depth, MAX_THREAD_DEPTH)});
    for (const child of children.get(post.id) ?? []) visit(child, depth + 1, true);
  };
  for (const root of roots) visit(root, 0, false);
  for (const post of ordered) if (!seen.has(post.id)) visit(post, 0, false);
  return rows;
}

/** Display rows with author, formatted time and reply relation; formatting is injected by the caller. */
export function projectThreadPosts(input: {
  readonly posts: readonly ItemThreadPost[];
  readonly replyTo: string | null;
  readonly formatTime: (value: string) => string;
}): readonly ThreadRow[] {
  const byId = new Map(input.posts.map(post => [post.id, post]));
  return replyRelations(input.posts).map(relation => {
    const post = byId.get(relation.id)!;
    return {
      ...relation,
      replyTo: relation.parentId,
      text: post.text,
      authorKind: post.author.kind,
      authorLabel: threadAuthorLabel(post.author.kind),
      createdAt: post.created_at,
      time: input.formatTime(post.created_at),
      replyContext: relation.parentId !== null && !relation.parentLoaded ? 'Replying to an earlier post' : null,
      replying: relation.id === input.replyTo,
    };
  });
}

/** The composer label for a chosen reply parent; whitespace is folded only for this excerpt. */
export function threadReplyLabel(post: Pick<ItemThreadPost, 'text' | 'author'>): string {
  const text = post.text.replace(/\s+/gu, ' ').trim();
  const excerpt = text.length > 72 ? text.slice(0, 71) + '…' : text;
  return threadAuthorLabel(post.author.kind) + ': ' + excerpt;
}

export function validateThreadPostText(text: string): string | null {
  if (typeof text !== 'string' || text.trim() === '') return 'Write a post before posting.';
  if (text.length > 65536) return 'A post must be at most 65536 characters.';
  return null;
}

/** Keeps every loaded page and confirmed post once, ordered for display. */
export function mergeThreadPosts(
  current: readonly ItemThreadPost[],
  incoming: readonly ItemThreadPost[],
  itemId?: string,
): readonly ItemThreadPost[] {
  const byId = new Map(current.map(post => [post.id, post]));
  for (const post of incoming) if (itemId === undefined || post.item_id === itemId) byId.set(post.id, post);
  return orderThreadPosts([...byId.values()]);
}

export function validThreadPage(value: unknown): value is ThreadPage {
  const page = value as {posts?: unknown; next_id?: unknown} | null;
  if (!page || typeof page !== 'object' || !Array.isArray(page.posts)) return false;
  if (page.next_id !== null && typeof page.next_id !== 'string') return false;
  return page.posts.every(row => {
    const post = row as Partial<ItemThreadPost> | null;
    return Boolean(post && typeof post === 'object'
      && typeof post.id === 'string' && typeof post.item_id === 'string'
      && typeof post.text === 'string' && typeof post.created_at === 'string'
      && Number.isSafeInteger(post.revision)
      && (post.reply_to === null || typeof post.reply_to === 'string')
      && post.author && typeof post.author === 'object'
      && typeof post.author.id === 'string' && (post.author.kind === 'user' || post.author.kind === 'bot'));
  });
}

/** Applies a confirmed post receipt without discarding a newer draft or an unrelated reply choice. */
export function acknowledgeThreadPost(
  thread: UiThreadState,
  itemId: string,
  confirmed: readonly ItemThreadPost[],
  text: string,
  replyId: string | null,
): UiThreadState {
  if (thread.itemId !== itemId) return thread;
  const posts = mergeThreadPosts(thread.posts, confirmed, itemId);
  return {
    ...thread,
    status: 'ready',
    posts,
    error: null,
    draft: thread.draft === text ? '' : thread.draft,
    reply: replyId !== null && thread.reply?.id === replyId ? null : thread.reply,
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
    error: null, draft: '', reply: null, validation: null, canPost: false, disabled: true, empty: false,
  };
  const validation = validateThreadPostText(thread.draft);
  const rows = projectThreadPosts({posts: thread.posts, replyTo: thread.reply?.id ?? null, formatTime});
  return {
    itemId: thread.itemId,
    status: thread.status,
    rows,
    nextId: thread.nextId,
    loadingMore: thread.loadingMore,
    error: thread.error,
    draft: thread.draft,
    reply: thread.reply,
    validation: thread.draft.length > 0 ? validation : null,
    canPost: !blocked && !unavailable && thread.status !== 'loading' && validation === null,
    disabled: unavailable,
    empty: thread.status === 'ready' && rows.length === 0,
  };
}
