import type {ThreadRow, ThreadView} from '../model/thread';

export interface ThreadPanelCallbacks {
  readonly onDraft: (value: string) => void;
  readonly onPost: () => void;
  readonly onReply: (id: string | null) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

export interface ThreadPanelProps {
  readonly iconSvg: (name: string) => string;
  readonly callbacks: ThreadPanelCallbacks;
}

export interface ThreadPanel {
  render(view: ThreadView): void;
}

function excerpt(text: string): string {
  const folded = text.replace(/\s+/gu, ' ').trim();
  return folded.length > 40 ? folded.slice(0, 39) + '…' : folded;
}

/** Renders one stable Thread section; the composer textarea is retained across unrelated renders. */
export function createThreadPanel(document: Document, root: HTMLElement, props: ThreadPanelProps): ThreadPanel {
  const heading = document.createElement('h4');
  heading.textContent = 'Thread';

  const status = document.createElement('p');
  status.className = 'thread-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const errorBox = document.createElement('div');
  errorBox.className = 'thread-error-box';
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
  list.className = 'thread-posts';
  list.setAttribute('aria-label', 'Posts');

  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'thread-more outline';
  more.textContent = 'More posts';
  more.onclick = () => props.callbacks.onMore();

  const composer = document.createElement('div');
  composer.className = 'thread-composer';
  const replyBox = document.createElement('div');
  replyBox.className = 'thread-reply-target';
  replyBox.hidden = true;
  const replyText = document.createElement('span');
  replyText.className = 'thread-reply-text';
  const cancelReply = document.createElement('button');
  cancelReply.type = 'button';
  cancelReply.className = 'icon-button thread-cancel-reply';
  cancelReply.setAttribute('aria-label', 'Cancel reply');
  cancelReply.title = 'Cancel reply';
  cancelReply.innerHTML = props.iconSvg('close');
  cancelReply.onclick = () => props.callbacks.onReply(null);
  replyBox.appendChild(replyText);
  replyBox.appendChild(cancelReply);

  const input = document.createElement('textarea');
  input.className = 'thread-input';
  input.rows = 3;
  input.maxLength = 65536;
  input.placeholder = 'Write a post…';
  input.setAttribute('aria-label', 'Post');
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
  footer.className = 'thread-composer-footer';
  const validation = document.createElement('p');
  validation.className = 'field-error thread-validation';
  validation.setAttribute('role', 'status');
  const post = document.createElement('button');
  post.type = 'button';
  post.className = 'primary thread-post-button';
  post.textContent = 'Post';
  post.onclick = () => props.callbacks.onPost();
  footer.appendChild(validation);
  footer.appendChild(post);
  composer.appendChild(replyBox);
  composer.appendChild(input);
  composer.appendChild(footer);
  for (const node of [heading, status, errorBox, list, more, composer]) root.appendChild(node);

  let listSignature: string | null = null;

  function rowNode(row: ThreadRow, disabled: boolean): HTMLLIElement {
    const item = document.createElement('li');
    item.className = 'thread-post';
    item.dataset.postId = row.id;
    item.dataset.depth = String(row.depth);
    if (row.replying) item.classList.add('replying');

    const meta = document.createElement('div');
    meta.className = 'thread-post-meta';
    const author = document.createElement('span');
    author.className = 'thread-author';
    author.textContent = row.authorLabel;
    const time = document.createElement('time');
    time.className = 'thread-time';
    time.dateTime = row.createdAt;
    time.textContent = row.time;
    meta.appendChild(author);
    meta.appendChild(time);
    item.appendChild(meta);

    if (row.replyContext) {
      const context = document.createElement('p');
      context.className = 'thread-reply-context';
      context.textContent = row.replyContext;
      item.appendChild(context);
    }
    const body = document.createElement('p');
    body.className = 'thread-post-text';
    body.textContent = row.text;
    item.appendChild(body);

    const actions = document.createElement('div');
    actions.className = 'thread-post-actions';
    const reply = document.createElement('button');
    reply.type = 'button';
    reply.className = 'thread-reply-button';
    reply.disabled = disabled;
    reply.innerHTML = props.iconSvg('reply');
    const label = document.createElement('span');
    label.textContent = 'Reply';
    reply.appendChild(label);
    reply.setAttribute('aria-label', 'Reply to ' + row.authorLabel + ': ' + excerpt(row.text));
    reply.onclick = () => props.callbacks.onReply(row.id);
    actions.appendChild(reply);
    item.appendChild(actions);
    return item;
  }

  return {
    render(view: ThreadView): void {
      const hidden = view.status === 'hidden';
      root.hidden = hidden;
      if (hidden) return;

      const statusText = view.status === 'loading' && view.rows.length === 0 ? 'Loading Thread…'
        : view.empty ? 'No posts yet.' : '';
      status.textContent = statusText;
      status.hidden = !statusText;

      errorBox.hidden = !view.error;
      errorText.textContent = view.error ?? '';
      retry.disabled = view.disabled;

      const signature = JSON.stringify(view.rows.map(row => [
        row.id, row.authorLabel, row.time, row.depth, row.replyContext, row.replying, row.replyTo, row.text,
      ]));
      if (signature !== listSignature) {
        listSignature = signature;
        list.replaceChildren(...view.rows.map(row => rowNode(row, view.disabled)));
      }
      list.hidden = view.rows.length === 0;
      more.hidden = view.nextId === null || view.status !== 'ready';
      more.disabled = view.loadingMore || view.disabled;
      more.textContent = view.loadingMore ? 'Loading…' : 'More posts';

      replyBox.hidden = view.reply === null;
      replyText.textContent = view.reply ? 'Replying to ' + view.reply.label : '';
      if (!composing && input.value !== view.draft) input.value = view.draft;
      input.disabled = view.disabled;
      validation.textContent = view.validation ?? '';
      validation.hidden = !view.validation;
      post.disabled = !view.canPost;
    },
  };
}
