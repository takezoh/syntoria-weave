import type {CommentRow, CommentView} from '../model/comment';

export interface CommentPanelCallbacks {
  readonly onDraft: (value: string) => void;
  readonly onPost: () => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

export interface CommentPanelProps {
  readonly callbacks: CommentPanelCallbacks;
}

export interface CommentPanel {
  render(view: CommentView): void;
}

/** Renders one stable flat comment section; the composer textarea is retained across unrelated renders. */
export function createCommentPanel(document: Document, root: HTMLElement, props: CommentPanelProps): CommentPanel {
  const heading = document.createElement('h4');
  heading.textContent = 'Comments';

  const status = document.createElement('p');
  status.className = 'comment-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const errorBox = document.createElement('div');
  errorBox.className = 'comment-error-box';
  errorBox.hidden = true;
  const errorText = document.createElement('p');
  errorText.className = 'field-error';
  errorText.setAttribute('role', 'status');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Retry';
  retry.onclick = () => props.callbacks.onRetry();
  errorBox.appendChild(errorText);
  errorBox.appendChild(retry);

  const list = document.createElement('ol');
  list.className = 'comment-list';
  list.setAttribute('aria-label', 'Comments');

  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'comment-more outline';
  more.textContent = 'More comments';
  more.onclick = () => props.callbacks.onMore();

  const composer = document.createElement('div');
  composer.className = 'comment-composer';
  const input = document.createElement('textarea');
  input.className = 'comment-input';
  input.rows = 3;
  input.maxLength = 65536;
  input.placeholder = 'Write a comment…';
  input.setAttribute('aria-label', 'Comment');
  let composing = false;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => {
    composing = false;
    props.callbacks.onDraft(input.value);
  });
  input.addEventListener('input', () => {
    if (!composing) props.callbacks.onDraft(input.value);
  });

  const footer = document.createElement('div');
  footer.className = 'comment-composer-footer';
  const validation = document.createElement('p');
  validation.className = 'field-error comment-validation';
  validation.setAttribute('role', 'status');
  const post = document.createElement('button');
  post.type = 'button';
  post.className = 'primary comment-post-button';
  post.textContent = 'Post';
  post.onclick = () => props.callbacks.onPost();
  footer.appendChild(validation);
  footer.appendChild(post);
  composer.appendChild(input);
  composer.appendChild(footer);
  for (const node of [heading, status, errorBox, list, more, composer]) root.appendChild(node);

  let listSignature: string | null = null;

  function rowNode(row: CommentRow): HTMLLIElement {
    const item = document.createElement('li');
    item.className = 'comment-item';
    item.dataset.commentId = row.id;

    const meta = document.createElement('div');
    meta.className = 'comment-meta';
    const author = document.createElement('span');
    author.className = 'comment-author';
    author.textContent = row.authorLabel;
    const time = document.createElement('time');
    time.className = 'comment-time';
    time.dateTime = row.createdAt;
    time.textContent = row.time;
    meta.appendChild(author);
    meta.appendChild(time);
    item.appendChild(meta);

    const body = document.createElement('p');
    body.className = 'comment-text';
    body.textContent = row.text;
    item.appendChild(body);
    return item;
  }

  return {
    render(view: CommentView): void {
      const hidden = view.status === 'hidden';
      root.hidden = hidden;
      if (hidden) return;

      const statusText = view.status === 'loading' && view.rows.length === 0 ? 'Loading Comments…'
        : view.empty ? 'No comments yet.' : '';
      status.textContent = statusText;
      status.hidden = !statusText;

      errorBox.hidden = !view.error;
      errorText.textContent = view.error ?? '';
      retry.disabled = view.disabled;

      const signature = JSON.stringify(view.rows.map(row => [
        row.id, row.authorLabel, row.time, row.text,
      ]));
      if (signature !== listSignature) {
        listSignature = signature;
        list.replaceChildren(...view.rows.map(row => rowNode(row)));
      }
      list.hidden = view.rows.length === 0;
      more.hidden = view.nextId === null || view.status !== 'ready';
      more.disabled = view.loadingMore || view.disabled;
      more.textContent = view.loadingMore ? 'Loading…' : 'More comments';

      if (!composing && input.value !== view.draft) input.value = view.draft;
      input.disabled = view.disabled;
      validation.textContent = view.validation ?? '';
      validation.hidden = !view.validation;
      post.disabled = !view.canPost;
    },
  };
}
