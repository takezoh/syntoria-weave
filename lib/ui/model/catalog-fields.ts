/** A catalog row: a project is a titled Item ranked by `project_order`; a tag is a named record ranked by `order`. */
export type CatalogFields = Readonly<{title: string; project_order: number}> | Readonly<{name: string; order: number}>;

/** A row's display label: the Item title of a project, or the name of a tag or picker option. */
export function catalogLabel(row: {readonly title?: string; readonly name?: string}): string {
  return row.title ?? row.name ?? '';
}

/** A catalog row's sibling rank: the project's own rank, or the tag's order. */
export function catalogRank(row: CatalogFields): number {
  return 'project_order' in row ? row.project_order : row.order;
}

/** A catalog row's label, or the fallback when the row is unavailable. */
export function catalogName(row: {readonly title?: string; readonly name?: string} | null | undefined, fallback: string): string {
  return row ? catalogLabel(row) || fallback : fallback;
}
