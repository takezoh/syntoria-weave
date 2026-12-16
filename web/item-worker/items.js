import { orderItemsForView } from '../../lib/domain/order.ts';

export function mountItemView({ readSession, call, storage }) {
  const byId = id => document.getElementById(id);
  const edit = byId('edit');
  const post = byId('post');
  const feedback = byId('feedback');
  const pendingKey = () => session ? 'item-worker.pending.v1:' + session.store_scope : null;
  let session;
  let selected;
  let selectedItem;
  let selectedSource;
  let selectedRevision;
  let storeChanged = false;
  let replyTo;
  let revision;
  let snapshotCursor;
  let nextId;
  let loadedScope;
  let loadedItems = [];
  let nextPost;
  let lastChange;
  let busy = false;

  async function currentSession() {
    if (storeChanged) throw new Error('The Item store changed. Reload to continue.');
    const current = await readSession();
    if (typeof current?.store_scope !== 'string') throw new Error('The Item store could not be verified.');
    if (session && session.store_scope !== current.store_scope) {
      session = undefined;
      storeChanged = true;
      throw new Error('The Item store changed. Reload to continue.');
    }
    session = current;
    return current;
  }

  function readPending() {
    const key = pendingKey();
    return key ? JSON.parse(storage.getItem(key) ?? 'null') : null;
  }

  function updateButtons() {
    const pending = readPending();
    const writable = !busy && session?.can_write && Number.isSafeInteger(revision) && !pending;
    byId('save').disabled = !writable;
    byId('send').disabled = !writable || !selected;
    byId('recover').hidden = !pending;
    byId('recover').disabled = busy;
    byId('retry').hidden = !pending;
    byId('retry').disabled = busy;
    byId('discard').hidden = !dirty();
    byId('discard').disabled = busy;
    byId('undo').hidden = !lastChange;
    byId('undo').disabled = !writable;
    byId('next').disabled = busy;
    byId('more-posts').disabled = busy;
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    feedback.textContent = '';
    try {
      updateButtons();
      await action();
    } catch (error) {
      feedback.textContent = error.message || 'Request failed.';
    } finally {
      busy = false;
      updateButtons();
    }
  }

  function addItems(items, pageRevision) {
    for (const item of items) {
      const listItem = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = item.title;
      button.addEventListener('click', () => run(async () => {
        if (dirty() && !confirm('Discard unsaved edits?')) return;
        showItem(item, pageRevision);
        await loadThread();
      }));
      const state = document.createTextNode(' ' + item.type + ' · ' + item.status);
      listItem.append(button, state);
      byId('items').append(listItem);
    }
  }

  async function loadItems(append = false) {
    const perspective = byId('perspective').value;
    const inbox = byId('inbox').checked;
    const scope = perspective || (inbox ? 'inbox' : 'all');
    const continuing = append && loadedScope === scope && nextId;
    const result = perspective ? await call('query_item_perspective', { id: perspective })
      : await call('list_items', {
        inbox, ...(continuing ? { after_id: nextId, snapshot_cursor: snapshotCursor } : {}),
      });
    loadedItems = continuing ? [...loadedItems, ...result.items] : result.items;
    loadedScope = scope;
    byId('items').replaceChildren();
    revision = result.revision;
    snapshotCursor = result.change_cursor;
    nextId = result.next_id;
    byId('next').hidden = !nextId;
    addItems(perspective ? loadedItems : orderItemsForView(loadedItems), result.revision);
  }

  async function loadPerspectives() {
    const select = byId('perspective');
    const selected = select.value;
    const { perspectives } = await call('list_item_perspectives', {});
    const options = perspectives.map(({ definition }) => new Option(definition.name, definition.id));
    select.replaceChildren(new Option('All items', ''), ...options);
    if (options.some(option => option.value === selected)) select.value = selected;
    byId('inbox').disabled = select.value !== '';
  }

  function formValues() {
    return Object.fromEntries(new FormData(edit));
  }

  function dirty() {
    return JSON.stringify(formValues()) !== selectedSource || post.elements.text.value !== '';
  }

  function setReply(id) {
    replyTo = id;
    byId('reply-label').hidden = !id;
    byId('clear-reply').hidden = !id;
    byId('reply-target').textContent = id ?? '';
  }

  function showItem(item, baseRevision) {
    selected = item?.id;
    selectedItem = item;
    selectedRevision = baseRevision;
    edit.reset();
    if (item) for (const field of ['type', 'status', 'title', 'notes']) edit.elements[field].value = item[field];
    selectedSource = JSON.stringify(formValues());
    post.reset();
    setReply();
    byId('edit-title').textContent = item ? 'Edit Item' : 'Add Item';
    byId('new').hidden = !item;
    byId('thread').hidden = !item;
  }

  async function loadThread(append = false) {
    if (!selected) return;
    const result = await call('list_item_thread', { item_id: selected, ...(append ? { after_id: nextPost } : {}) });
    const list = byId('posts');
    if (!append) list.replaceChildren();
    for (const entry of result.posts) {
      const row = document.createElement('li');
      const author = document.createElement('small');
      author.textContent = entry.author.kind + ' · ' + entry.created_at;
      const text = document.createElement('p');
      text.textContent = entry.text;
      const reply = document.createElement('button');
      reply.type = 'button';
      reply.textContent = 'Reply';
      reply.addEventListener('click', () => {
        setReply(entry.id);
        post.elements.text.focus();
      });
      row.append(author, text, reply);
      list.append(row);
    }
    nextPost = result.next_id;
    byId('more-posts').hidden = !nextPost;
  }

  async function acceptReceipt(receipt, pending) {
    storage.removeItem(pendingKey());
    lastChange = pending.name === 'undo_item_change' ? undefined : receipt.operation_id;
    if (pending.name === 'undo_item_change' && selected && !dirty()) {
      const change = receipt.changes.find(row => row.table === 'items' && (row.after ?? row.before).id === selected);
      if (change) showItem(change.after, receipt.revision);
    }
    if (pending.name === 'apply_item_change') {
      const change = pending.args.change;
      if (change.kind === 'put_item' && (selected === change.id || (!selected && change.title === formValues().title))) {
        const confirmed = receipt.changes.find(row => row.table === 'items' && row.after?.id === change.id)?.after;
        if (confirmed && Object.keys(change).filter(field => ['type', 'status', 'title', 'notes'].includes(field))
          .every(field => formValues()[field] === change[field])) showItem(confirmed, receipt.revision);
      }
      if (change.kind === 'post_thread' && selected === change.item_id && post.elements.text.value === change.text) {
        post.reset();
        setReply();
        if (selectedRevision === receipt.revision - 1) selectedRevision = receipt.revision;
      }
    }
    feedback.textContent = 'Change saved.';
    await loadItems();
    await loadThread();
  }

  async function sendPending(pending) {
    await currentSession();
    if (pending.store_scope !== session.store_scope) throw new Error('The pending operation belongs to a different Item store.');
    let receipt;
    try {
      receipt = await call(pending.name, pending.args);
    } catch (error) {
      if (error.status === 400 || error.status === 404 || error.status === 409 || error.status === 413) {
        storage.removeItem(pendingKey());
      }
      throw error;
    }
    await acceptReceipt(receipt, pending);
  }

  async function startWrite(name, input, expectedRevision = revision) {
    await currentSession();
    if (readPending()) throw new Error('Resolve the pending operation first.');
    const pending = {
      store_scope: session.store_scope, name,
      args: { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: expectedRevision, ...input },
    };
    storage.setItem(pendingKey(), JSON.stringify(pending));
    await sendPending(pending);
  }

  byId('refresh').addEventListener('click', () => run(async () => {
    await currentSession();
    await loadPerspectives();
    await loadItems();
    await loadThread();
  }));
  byId('perspective').addEventListener('change', () => run(async () => {
    byId('inbox').disabled = byId('perspective').value !== '';
    await loadItems();
  }));
  byId('inbox').addEventListener('change', () => run(() => loadItems()));
  byId('next').addEventListener('click', () => run(() => loadItems(true)));
  byId('more-posts').addEventListener('click', () => run(() => loadThread(true)));
  byId('clear-reply').addEventListener('click', () => setReply());
  edit.addEventListener('input', updateButtons);
  post.addEventListener('input', updateButtons);
  byId('discard').addEventListener('click', () => {
    showItem(selectedItem, selectedRevision);
    updateButtons();
  });
  byId('new').addEventListener('click', () => {
    if (!dirty() || confirm('Discard unsaved edits?')) showItem();
    updateButtons();
  });
  byId('recover').addEventListener('click', () => run(async () => {
    const pending = readPending();
    if (!pending) return;
    await currentSession();
    if (pending.store_scope !== session.store_scope) throw new Error('The pending operation belongs to a different Item store.');
    const result = await call('get_item_operation', { operation_id: pending.args.operation_id });
    if (result.status === 'committed') await acceptReceipt(result.receipt, pending);
    else if (result.status === 'imported') feedback.textContent = 'This operation ID was used before migration.';
    else feedback.textContent = 'The outcome is unknown. You can retry the exact operation.';
  }));
  byId('retry').addEventListener('click', () => run(async () => {
    const pending = readPending();
    if (pending) await sendPending(pending);
  }));
  byId('undo').addEventListener('click', () => run(() => startWrite('undo_item_change', { undo_of: lastChange })));
  function onSubmit(form, button, action) {
    function submit(event) {
      event.preventDefault();
      if (form.reportValidity()) action();
    }
    byId(button).addEventListener('click', submit);
    form.addEventListener('submit', submit);
  }

  onSubmit(edit, 'save', () => {
    const change = { ...formValues(), kind: 'put_item', id: selected ?? crypto.randomUUID() };
    void run(() => startWrite('apply_item_change', { change }, selected ? selectedRevision : revision));
  });
  onSubmit(post, 'send', () => {
    const change = { kind: 'post_thread', item_id: selected, id: crypto.randomUUID(), text: post.elements.text.value, reply_to: replyTo ?? null };
    void run(() => startWrite('apply_item_change', { change }));
  });

  showItem();
  void run(async () => {
    await currentSession();
    await loadPerspectives();
    await loadItems();
  });
}
