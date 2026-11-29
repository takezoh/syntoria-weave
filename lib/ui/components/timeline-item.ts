import type {DeepReadonly} from '../model/types';
import type {TimelineItemProjection} from '../model/timeline';
import {RichBlockText} from './rich-text';

export interface TimelineItemProps {
  readonly document: Document;
  readonly iconSvg: (name: string) => string;
  /** The outline occurrence this item represents, so selection and focus keep one identity. */
  readonly occurrenceKey: string;
  readonly item: DeepReadonly<TimelineItemProjection>;
  readonly onOpen: (event: MouseEvent) => void;
  readonly onOpenLink: (href: string) => void;
}

/** A reading Timeline item: date, status, Title, full Notes and Tags, opening the existing Inspector. */
export function TimelineItem(props: TimelineItemProps): HTMLElement {
  const { document, iconSvg, item } = props;
  const row = document.createElement('article');
  row.className = 'timeline-item';
  row.dataset.actionId = item.id;
  row.dataset.occurrenceKey = props.occurrenceKey;
  row.dataset.status = item.status;
  row.setAttribute('role', 'listitem');
  row.classList.toggle('selected', item.active);

  const marker = document.createElement('div');
  marker.className = 'timeline-marker';
  marker.setAttribute('aria-hidden', 'true');
  marker.innerHTML = iconSvg(item.status === 'completed' ? 'completed' : item.status === 'dropped' ? 'cancelled' : 'circle');

  const body = document.createElement('div');
  body.className = 'timeline-body';

  const meta = document.createElement('div');
  meta.className = 'timeline-meta';
  // An item whose saved date column is empty carries no date rather than another column's date.
  if (item.date) {
    const day = document.createElement('time');
    day.className = 'timeline-date';
    day.dateTime = item.date;
    day.textContent = item.day;
    meta.appendChild(day);
  }
  if (item.collaboration) {
    const status = document.createElement('span');
    status.className = 'badge timeline-collab icon-only ' + item.collaboration.tone;
    status.dataset.collaboration = item.collaboration.kind;
    status.innerHTML = iconSvg(item.collaboration.icon);
    status.title = item.collaboration.label;
    const spoken = document.createElement('span');
    spoken.className = 'visually-hidden';
    spoken.textContent = item.collaboration.label;
    status.appendChild(spoken);
    meta.appendChild(status);
  }
  if (item.statusLabel) {
    const status = document.createElement('span');
    status.className = 'badge timeline-status';
    status.dataset.status = item.status;
    status.textContent = item.statusLabel;
    meta.appendChild(status);
  }
  body.appendChild(meta);

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'timeline-open';
  open.dataset.focusKey = 'select:' + props.occurrenceKey;
  open.setAttribute('aria-pressed', String(item.active));
  const title = document.createElement('span');
  title.className = 'timeline-title';
  title.textContent = item.title;
  open.appendChild(title);
  body.appendChild(open);

  const notes = document.createElement('div');
  notes.className = 'timeline-notes rich-view';
  body.appendChild(notes);
  RichBlockText({ container: notes, content: item.notes, placeholder: 'No notes', iconSvg, onOpenLink: props.onOpenLink });

  if (item.tags.length) {
    const tags = document.createElement('ul');
    tags.className = 'timeline-tags';
    tags.setAttribute('aria-label', 'Tags');
    for (const tag of item.tags) {
      const entry = document.createElement('li');
      entry.className = 'badge';
      entry.dataset.tagId = tag.id;
      entry.textContent = tag.label;
      tags.appendChild(entry);
    }
    body.appendChild(tags);
  }

  row.appendChild(marker);
  row.appendChild(body);
  row.onclick = props.onOpen;
  return row;
}
