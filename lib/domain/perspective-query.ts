import type { Action, Project, Snapshot, Tag } from '../data/types';
import { project } from './core';
import { evaluateNormalizedPerspectiveQuery, evaluatePerspectiveQuery as evaluateQuery, indexTags, validatePerspectiveQueryReferences as validateReferences } from './query';

export { normalizePerspectiveQuery, PERSPECTIVE_QUERY_LIMITS, perspectiveReferenceIds } from './query';
export type { PerspectiveFilter, PerspectiveQuery, PerspectiveQueryCondition, PerspectiveReferences } from './query';

export type ProjectedPerspectiveAction = Action & Readonly<{ is_deferred: boolean }>;
export type PerspectiveProjection = ReturnType<typeof project>[number];
export type PerspectiveQueryCatalog = Readonly<{
  projects: readonly Project[];
  tags: readonly Tag[];
  action_tags: Snapshot['action_tags'];
}>;

function legacyCatalog(snapshot: PerspectiveQueryCatalog) {
  return { memberships: snapshot.projects, tags: snapshot.tags, tagsByItem: indexTags(snapshot.action_tags, row => row.action_id) };
}

export function validatePerspectiveQueryReferences(snapshot: PerspectiveQueryCatalog, value: unknown) {
  return validateReferences({ memberships: snapshot.projects, tags: snapshot.tags }, value);
}

export function evaluatePerspectiveQuery<T extends ProjectedPerspectiveAction>(
  snapshot: PerspectiveQueryCatalog, rows: readonly T[], value: unknown,
): readonly T[] {
  return evaluateQuery(legacyCatalog(snapshot), rows, value);
}

/** Evaluates a saved query against a fresh user snapshot and its explicit read time. */
export function evaluatePerspective(snapshot: Snapshot, now: string, value: unknown): readonly PerspectiveProjection[] {
  const query = validatePerspectiveQueryReferences(snapshot, value);
  return evaluateNormalizedPerspectiveQuery(legacyCatalog(snapshot), project(snapshot, now), query);
}
