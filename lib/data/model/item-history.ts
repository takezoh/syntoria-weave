import type { ItemDelta } from '../types';

export function itemDeltaKey(delta: ItemDelta): string {
  switch (delta.table) {
    case 'items': return (delta.after ?? delta.before)!.id;
    case 'posts': {
      const row = (delta.after ?? delta.before)!;
      return row.item_id + ':' + row.id;
    }
    case 'tags': return (delta.after ?? delta.before)!.id;
    case 'assignments': {
      const row = (delta.after ?? delta.before)!;
      return row.item_id + ':' + row.tag_id;
    }
    case 'perspectives': return (delta.after ?? delta.before)!.definition.id;
  }
}
