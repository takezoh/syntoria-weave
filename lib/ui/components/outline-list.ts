import type {ProjectedActionRow,projectCatalogRow} from '../model/ui-projections';
import type {UiActionRow} from '../model/types';
import type {DeepReadonly} from '../model/types';
import type {OutlineEntry as ModelOutlineEntry} from '../model/catalog-tree';
import {TimelineItem,type TimelineItemProps} from './timeline-item';
import type {TimelineItemProjection} from '../model/timeline';

export type ActionRecord=DeepReadonly<Pick<UiActionRow,'id'|'title'|'status'|'parent_id'|'flagged'>>;
export type ActionOutlineEntry=Extract<ModelOutlineEntry<ActionRecord>,{kind:'action'}>;
export type CatalogOutlineEntry=Exclude<ModelOutlineEntry<ActionRecord>,{kind:'action'}>;
export type OutlineEntry=ModelOutlineEntry<ActionRecord>;

export type RowBadge=DeepReadonly<ProjectedActionRow['badges'][number]>;

const pointerDownHandlers = new WeakMap<HTMLElement, (event: PointerEvent) => void>();

function setPointerDown(
  element: HTMLElement,
  handler: ((event: PointerEvent) => void) | undefined,
): void {
  const previous = pointerDownHandlers.get(element);
  if (previous) element.removeEventListener('pointerdown', previous);
  if (handler) {
    element.addEventListener('pointerdown', handler);
    pointerDownHandlers.set(element, handler);
  } else {
    pointerDownHandlers.delete(element);
  }
}

export interface ActionRowProps extends DeepReadonly<Omit<ProjectedActionRow,'signature'>> {
  readonly document: Document;
  readonly iconSvg: (name: string) => string;
  readonly entry: ActionOutlineEntry;
  readonly onComplete: () => void;
  readonly onSelect: (event: MouseEvent) => void;
  readonly onSelectKeyDown: (event: KeyboardEvent) => void;
  readonly onFlag: () => void;
  readonly onRowPointerDown: (event: PointerEvent) => void;
  readonly onRowClick: (event: MouseEvent) => void;
  readonly onContextMenu: (event: MouseEvent) => void;
  readonly onDragStart: (event: DragEvent) => void;
}

export interface CatalogRowProps extends DeepReadonly<Omit<ReturnType<typeof projectCatalogRow>,'signature'>> {
  readonly document: Document;
  readonly iconSvg: (name: string) => string;
  readonly entry: CatalogOutlineEntry;
  readonly onToggle: () => void;
  readonly onSelect: (event: MouseEvent) => void;
  readonly onSelectKeyDown: (event: KeyboardEvent) => void;
  readonly onPointerDown: (event: PointerEvent) => void;
  readonly onDragStart: (event: DragEvent) => void;
}

function createButton(
  document: Document,
  iconSvg: (name: string) => string,
  text: string,
  icon: string,
  onClick: (() => void) | ((event: MouseEvent) => void),
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.innerHTML = iconSvg(icon);
  const label = document.createElement('span');
  label.textContent = text;
  button.appendChild(label);
  button.onclick = onClick as (this: GlobalEventHandlers, event: MouseEvent) => unknown;
  return button;
}

export function ActionRow(props: ActionRowProps): HTMLDivElement {
  const {document, iconSvg, entry, title, accessibleTitle, badges} = props;
  const action = entry.action;
  const row = document.createElement('div');
  row.className = 'action-row';
  row.dataset.actionId = action.id;
  row.dataset.occurrenceKey = entry.key;
  row.draggable = true;
  row.ondragstart = props.onDragStart;
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', String(entry.level + 1));
  row.setAttribute('aria-selected', String(props.batchSelected));
  row.classList.toggle('selected', props.active);
  row.classList.toggle('batch-selected', props.batchSelected);
  row.style.setProperty('--depth', String(entry.level));

  const complete = createButton(
    document,
    iconSvg,
    action.status === 'completed' ? 'Completed' : 'Mark complete',
    action.status === 'completed' ? 'checked' : 'circle',
    props.onComplete,
  );
  complete.className = 'complete icon-button';
  complete.setAttribute('role', 'checkbox');
  complete.setAttribute('aria-checked', String(action.status === 'completed'));
  complete.setAttribute(
    'aria-label',
    (action.status === 'completed' ? 'Completed: ' : 'Mark complete: ') + accessibleTitle,
  );
  complete.dataset.mutation = 'true';
  complete.disabled = action.status === 'completed';
  complete.dataset.focusKey = 'complete:' + entry.key;

  const select = createButton(document, iconSvg, title, 'chevron', props.onSelect);
  select.className = 'action-select';
  select.classList.toggle('untitled', action.title === '');
  select.onkeydown = props.onSelectKeyDown;
  select.setAttribute('aria-pressed', String(props.active));
  select.dataset.focusKey = 'select:' + entry.key;

  const labelList = document.createElement('div');
  labelList.className = 'badges';
  for (const badge of badges) {
    const label = document.createElement('span');
    label.className = 'badge' + (badge.tone ? ' ' + badge.tone : '') + (badge.iconOnly ? ' icon-only' : '');
    if (badge.icon) label.innerHTML = iconSvg(badge.icon);
    const spoken = (text: string) => {
      const node = document.createElement('span');
      node.className = 'visually-hidden';
      node.textContent = text;
      label.appendChild(node);
    };
    if (badge.prefix) spoken(badge.prefix);
    if (badge.iconOnly) {
      label.title = badge.text;
      spoken(badge.text);
    } else label.appendChild(document.createTextNode(badge.text));
    labelList.appendChild(label);
  }
  const content = document.createElement('div');
  content.className = 'row-content';
  content.appendChild(select);
  content.appendChild(labelList);

  const flag = createButton(
    document,
    iconSvg,
    action.flagged ? 'Remove flag' : 'Flag action',
    'flagged',
    props.onFlag,
  );
  flag.className = 'flag icon-button';
  flag.setAttribute('aria-label', (action.flagged ? 'Remove flag: ' : 'Flag action: ') + accessibleTitle);
  flag.setAttribute('aria-pressed', String(action.flagged));
  flag.dataset.mutation = 'true';
  flag.dataset.focusKey = 'flag:' + entry.key;

  setPointerDown(row, props.onRowPointerDown);
  row.onclick = props.onRowClick;
  row.oncontextmenu = props.onContextMenu;
  row.appendChild(complete);
  row.appendChild(content);
  row.appendChild(flag);
  return row;
}

export function CatalogRow(props: CatalogRowProps): HTMLDivElement {
  const {document, iconSvg, entry} = props;
  const row = document.createElement('div');
  row.className = 'catalog-row';
  row.dataset.catalogKind = entry.kind;
  row.dataset.catalogId = entry.id;
  row.dataset.outlineKey = entry.key;
  row.setAttribute('aria-selected', String(props.batchSelected));
  row.style.setProperty('--depth', String(entry.level));
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', String(entry.level + 1));
  row.classList.toggle('selected', props.selected||props.batchSelected);
  row.classList.toggle('batch-selected', props.batchSelected);

  const toggle = createButton(
    document,
    iconSvg,
    props.collapsed ? 'Expand' : 'Collapse',
    'chevron',
    props.onToggle,
  );
  toggle.className = 'tree-toggle';
  toggle.setAttribute('aria-label', (props.collapsed ? 'Expand ' : 'Collapse ') + entry.label);
  toggle.setAttribute('aria-expanded', String(!props.collapsed));
  toggle.hidden = !entry.expandable;
  toggle.dataset.focusKey = 'expand:' + entry.key;

  const icon = entry.kind === 'project' ? 'projects' : entry.kind === 'tag' ? 'tags' : 'normal';
  const select = createButton(document, iconSvg, props.title, icon, props.onSelect);
  select.className = 'catalog-select';
  select.dataset.focusKey = entry.key;
  select.onkeydown = props.onSelectKeyDown;

  if (entry.kind !== 'group') {
    row.draggable = true;
    setPointerDown(row, props.onPointerDown);
    row.ondragstart = props.onDragStart;
  }
  row.appendChild(toggle);
  row.appendChild(select);
  return row;
}

function patchNode(current: Node, next: Node): Node {
  if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
    current.parentNode?.replaceChild(next, current);
    return next;
  }
  if (current.nodeType === 3) {
    if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
    return current;
  }

  const currentElement = current as HTMLElement;
  const nextElement = next as HTMLElement;
  for (const attribute of [...currentElement.attributes]) {
    if (!nextElement.hasAttribute(attribute.name)) currentElement.removeAttribute(attribute.name);
  }
  for (const attribute of [...nextElement.attributes]) {
    if (currentElement.getAttribute(attribute.name) !== attribute.value) {
      currentElement.setAttribute(attribute.name, attribute.value);
    }
  }
  for (const name of ['onclick', 'onkeydown', 'ondragstart', 'oncontextmenu'] as const) {
    currentElement[name] = nextElement[name] as never;
  }
  setPointerDown(currentElement, pointerDownHandlers.get(nextElement));
  const children = [...next.childNodes];
  for (let index = 0; index < children.length; index++) {
    const child = current.childNodes[index];
    if (child) patchNode(child, children[index]);
    else current.appendChild(children[index]);
  }
  while (current.childNodes.length > children.length) {
    const last = current.lastChild;
    if (last) current.removeChild(last);
  }
  return current;
}

function reconcileRows(container: HTMLElement, desired: HTMLElement[]): boolean {
  const retained = new Set(desired);
  let changed = false;
  for (const current of [...container.children]) {
    if (!retained.has(current as HTMLElement)) {
      current.remove();
      changed = true;
    }
  }
  for (let index = 0; index < desired.length; index++) {
    const current = container.children[index] || null;
    if (current !== desired[index]) {
      container.insertBefore(desired[index], current);
      changed = true;
    }
  }
  return changed;
}

export interface OutlineListProps {
  readonly container: HTMLElement;
  readonly entries: readonly OutlineEntry[];
  readonly stable: boolean;
  readonly tree: boolean;
  readonly emptyLabel: string | null;
  readonly rowNodes: Map<string, HTMLElement>;
  readonly rowSignatures: Map<string, string>;
  readonly emptyRow: HTMLDivElement | null;
  readonly signatureFor: (entry: OutlineEntry) => string;
  readonly actionPropsFor: (entry: ActionOutlineEntry) => ActionRowProps;
  readonly catalogPropsFor: (entry: CatalogOutlineEntry) => CatalogRowProps;
  /** Present for a reading Timeline: action entries render as reading items instead of Action rows. */
  readonly timeline?: Readonly<{
    readonly items: ReadonlyMap<string, TimelineItemProjection>;
    readonly propsFor: (item: TimelineItemProjection, entry: ActionOutlineEntry) => TimelineItemProps;
  }> | null;
  readonly now?: () => number;
  readonly recordRows?: (duration: number) => void;
}

export interface OutlineListResult {
  readonly rowNodes: Map<string, HTMLElement>;
  readonly rowSignatures: Map<string, string>;
  readonly emptyRow: HTMLDivElement | null;
  readonly changed: boolean;
}

export function OutlineList(props: OutlineListProps): OutlineListResult {
  const {
    container,
    entries,
    stable,
    tree,
    emptyLabel,
    rowNodes,
    rowSignatures,
    emptyRow: previousEmptyRow,
  } = props;
  container.setAttribute('role', tree ? 'tree' : 'list');
  container.classList.toggle('timeline', Boolean(props.timeline));
  if (stable) return {rowNodes, rowSignatures, emptyRow: previousEmptyRow, changed: false};
  const nextRows = new Map<string, HTMLElement>();
  const nextSignatures = new Map<string, string>();
  const desiredRows: HTMLElement[] = [];
  let contentChanged = false;

  for (const entry of entries) {
    const signature = props.signatureFor(entry);
    const existing = rowNodes.get(entry.key);
    if (existing && rowSignatures.get(entry.key) === signature) {
      desiredRows.push(existing);
      nextRows.set(entry.key, existing);
      nextSignatures.set(entry.key, signature);
      continue;
    }
    const reading = entry.kind === 'action' && props.timeline ? props.timeline : null;
    const item = reading && entry.kind === 'action' ? reading.items.get(entry.key) : undefined;
    const next =
      entry.kind === 'action'
        ? item
          ? TimelineItem(reading!.propsFor(item, entry))
          : ActionRow(props.actionPropsFor(entry))
        : CatalogRow(props.catalogPropsFor(entry));
    // A Timeline item carries rich-text links whose listeners belong to the node that created them, so a changed
    // item is replaced instead of diff-patched; an unchanged item is still reused by its signature above.
    const row = existing ? (item ? next : patchNode(existing, next) as HTMLElement) : next;
    desiredRows.push(row);
    nextRows.set(entry.key, row);
    nextSignatures.set(entry.key, signature);
    contentChanged = true;
  }

  let nextEmptyRow = previousEmptyRow;
  if (!entries.some((entry) => entry.kind === 'action') && emptyLabel) {
    if (!nextEmptyRow) {
      nextEmptyRow = container.ownerDocument.createElement('div');
      nextEmptyRow.className = 'empty';
      contentChanged = true;
    }
    if (nextEmptyRow.textContent !== emptyLabel) {
      nextEmptyRow.textContent = emptyLabel;
      contentChanged = true;
    }
    desiredRows.push(nextEmptyRow);
  } else {
    nextEmptyRow = null;
  }

  const started = props.recordRows && props.now ? props.now() : null;
  const structureChanged = reconcileRows(container, desiredRows);
  if (started !== null) props.recordRows?.(props.now!() - started);
  return {
    rowNodes: nextRows,
    rowSignatures: nextSignatures,
    emptyRow: nextEmptyRow,
    changed: contentChanged || structureChanged,
  };
}
