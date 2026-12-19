import type { RichBlock } from './rich-text';
import type { TimelineDateField } from './navigation';
import type { RowBadge } from './ui-projections';

/** A matched Action as a reading Timeline presents it: its saved date, Title, full Notes, Tags and row attention. */
export interface TimelineItemProjection {
  readonly key: string;
  readonly id: string;
  /** The saved instant this item is labelled with; null when its date column is empty for this match. */
  readonly date: string | null;
  /** The saved instant rendered as a date in the person's timezone and locale; empty when there is no date. */
  readonly day: string;
  readonly title: string;
  readonly notes: RichBlock[];
  readonly tags: readonly Readonly<{ id: string; label: string }>[];
  readonly status: string;
  /** Spoken and visible distinction for completed, dropped and waiting items; empty for ordinary open Actions. */
  readonly statusLabel: string;
  /** The same lifecycle, Defer, deadline, parent and Project attention the Action row shows. */
  readonly attention: readonly RowBadge[];
  /** Optional collaboration attention supplied by the caller; absent in the current Item UI. */
  readonly collaboration: TimelineCollaboration | null;
  /** Whether this item is the open occurrence. */
  readonly active: boolean;
  /** Changes whenever anything this item renders changes, so an unchanged item keeps its DOM nodes. */
  readonly signature: string;
}

export interface TimelineCollaboration {
  readonly kind?: string;
  readonly icon: string;
  readonly tone?: string;
  readonly label: string;
}

export interface TimelineSource {
  readonly id: string;
  readonly title: string;
  readonly notes?: string;
  readonly status?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly due_at?: string | null;
  readonly defer_until?: string | null;
  readonly tags?: readonly Readonly<{ id: string; name?: string; path?: string | null }>[];
}

const statusLabels: Readonly<Record<string, string>> = Object.freeze({ completed: 'Done', dropped: 'Dropped', 'on-hold': 'Waiting' });

/** The saved instant of the Timeline's date column, or null when it is empty for this Action. */
export function timelineItemDate(action: TimelineSource, field: TimelineDateField): string | null {
  const value = field === 'created_at' ? action.created_at : action[field];
  return typeof value === 'string' && value ? value : null;
}

/**
 * `day` and `active` are decided outside the model (timezone, locale and current selection), so the caller supplies
 * them exactly as the Action row projection receives its formatted deadline and selection state. `day` stays empty
 * when the item has no date, because another column's date is never shown as this date column's date.
 */
export function projectTimelineItem(input: {
  readonly action: TimelineSource;
  readonly dateField: TimelineDateField;
  readonly richText: { blocks(source: string): RichBlock[] };
  readonly attention?: readonly RowBadge[];
  readonly collaboration?: TimelineCollaboration | null;
  readonly day: string;
  readonly active: boolean;
}): TimelineItemProjection {
  const { action, dateField, day, active } = input;
  const notes = input.richText.blocks(action.notes ?? '');
  const tags = (action.tags ?? []).map(tag => ({ id: tag.id, label: tag.path || tag.name || '' }));
  const date = timelineItemDate(action, dateField);
  const status = typeof action.status === 'string' ? action.status : 'active';
  const attention = input.attention ?? [];
  const collaboration = input.collaboration ?? null;
  return {
    key: action.id,
    id: action.id,
    date,
    day: date ? day : '',
    title: action.title,
    notes,
    tags,
    status,
    statusLabel: statusLabels[status] ?? '',
    attention,
    collaboration,
    active,
    signature: JSON.stringify([action.id, action.title, action.notes ?? '', status, date, dateField, tags, day, collaboration, attention, active]),
  };
}
