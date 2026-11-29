---
change: change-20261110-perspective-view-timeline
role: requirements
---

<!-- lifecycle is owned by change.md -->

# Requirements

## Request

Translated from the owner's request:

- A saved perspective can specify its sort and its view.
- The default view is the current Action List. A timeline view for reading
  perspectives is implemented separately and can be set. The owner's current
  reading perspective is to become a timeline.
- Sorting can combine several conditions, as in OmniFocus, and the sort setting is
  applied to that reading perspective.
- Development uses Outcome Engine.

## Acceptance

- A saved perspective can specify its view; the default is the current Action List.
- A timeline view for reading perspectives is implemented and can be set on a
  perspective.
- Several sort conditions can be combined on a perspective, and the reading
  perspective can be given such a sort setting and the timeline view through the
  supported contract.

## Boundaries

The boundaries of this change are the non-goals recorded in `change.md`.
