import type {RichBlock} from './rich-text';
import type {TimelineDateField} from './navigation';

/** A matched Action as a reading Timeline presents it: its saved date, Title, full Notes and Tags. */
export interface TimelineItemProjection {
  readonly key: string;
  readonly id: string;
  /** The saved instant the Timeline labels this item with; the item order itself is the saved sort order. */
  readonly date: string;
  /** The saved instant rendered as a date in the person's timezone and locale. */
  readonly day: string;
  readonly title: string;
  readonly notes: RichBlock[];
  readonly tags: readonly Readonly<{ id: string; label: string }>[];
  readonly status: string;
  /** Spoken and visible distinction for completed, dropped and waiting items; empty for ordinary open Actions. */
  readonly statusLabel: string;
  /** Whether this item is the open occurrence. */
  readonly active: boolean;
  /** Changes whenever anything this item renders changes, so an unchanged item keeps its DOM nodes. */
  readonly signature: string;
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
  readonly tags?: readonly Readonly<{ id: string; name?: string; path?: string }>[];
}

const statusLabels: Readonly<Record<string, string>> = Object.freeze({ completed: 'Done', dropped: 'Dropped', 'on-hold': 'Waiting' });

function datedInstant(action: TimelineSource, field: TimelineDateField): string | null {
  const value = field === 'created_at' ? action.created_at : action[field];
  return typeof value === 'string' && value ? value : null;
}

/** A date column that is empty for this Action falls back to the creation time it was saved at. */
export function timelineItemDate(action: TimelineSource, field: TimelineDateField): string {
  return datedInstant(action, field) ?? (typeof action.created_at === 'string' ? action.created_at : '');
}

/**
 * `day` and `active` are decided outside the model (timezone, locale and current selection), so the caller supplies
 * them exactly as the Action row projection receives its formatted deadline and selection state.
 */
export function projectTimelineItem(input: {
  readonly action: TimelineSource;
  readonly dateField: TimelineDateField;
  readonly richText: { blocks(source: string): RichBlock[] };
  readonly day: string;
  readonly active: boolean;
}): TimelineItemProjection {
  const { action, dateField, day, active } = input;
  const notes = input.richText.blocks(action.notes ?? '');
  const tags = (action.tags ?? []).map(tag => ({ id: tag.id, label: tag.path || tag.name || '' }));
  const date = timelineItemDate(action, dateField);
  const status = typeof action.status === 'string' ? action.status : 'active';
  return {
    key: action.id,
    id: action.id,
    date,
    day,
    title: action.title,
    notes,
    tags,
    status,
    statusLabel: statusLabels[status] ?? '',
    active,
    signature: JSON.stringify([action.id, action.title, action.notes ?? '', status, date, dateField, tags, day, active]),
  };
}
