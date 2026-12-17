// SPDX-License-Identifier: AGPL-3.0-only
// sameListCollision — where a lifted session-list entry lands (the operator's
// device check of 2026-12-09).
//
// The list nests sortable lists: the projects, and inside each expanded
// project its sessions, all in ONE DndContext. dnd-kit's `closestCenter` looks
// at every drop target at once, so a project carried over an expanded
// project's sessions found a SESSION nearest. A session is not in the project
// list, and a dragged entry only keeps its place under the finger while the
// target is in its own list (dnd-kit sortable: `displaceItem` needs a valid
// `overIndex`), so the lifted header jumped back to its slot and vanished from
// under the finger, to reappear between two projects. A drop there did nothing.
//
// So a lifted entry meets only entries of ITS OWN list, and it lands by
// midpoint: every other entry whose middle is above the lifted entry's middle
// stays above it. A project's sortable entry is only its header, so its box
// here is its whole block, the header and the open sessions under it
// (`SORTABLE_BLOCK_ATTR`). Carried over an expanded project, a lifted project
// therefore lands above it while its middle is in that block's upper half and
// below it once past the halfway point, however long the list of sessions.
import {
  closestCenter,
  type ClientRect,
  type CollisionDetection,
  type DroppableContainer,
  type UniqueIdentifier,
} from "@dnd-kit/core";

/**
 * On the PARENT of a sortable entry, with the entry's id as its value: the
 * parent's box stands for the entry when a lifted entry is placed. For an
 * entry that is only the head of what it moves (a project header, whose
 * sessions are rendered beside it, not inside it).
 */
export const SORTABLE_BLOCK_ATTR = "data-sortable-block";

/** What dnd-kit's sortable preset records on every sortable entry. */
type SortableData = {
  sortable?: { containerId?: UniqueIdentifier; items?: UniqueIdentifier[] };
};

type Box = Pick<ClientRect, "top" | "height">;

const middle = (box: Box): number => box.top + box.height / 2;

const listOf = (data: unknown): SortableData["sortable"] =>
  (data as SortableData | undefined)?.sortable;

/**
 * The place a lifted entry lands at among the other entries of its list: the
 * number of them whose middle is above its own. `others` lie where they are
 * when nothing is lifted, in any order.
 */
export function midpointIndex(lifted: Box, others: readonly Box[]): number {
  const at = middle(lifted);
  return others.filter(box => middle(box) < at).length;
}

/** An entry's box: its block's when its parent is marked as one, else its own. */
function boxOf(
  entry: DroppableContainer,
  rects: Map<UniqueIdentifier, ClientRect>
): Box | undefined {
  const parent = entry.node.current?.parentElement;
  if (parent?.getAttribute(SORTABLE_BLOCK_ATTR) === String(entry.id)) {
    // Live, and in the same viewport coordinates as the lifted entry's box.
    // The parent is never transformed: only the entry inside it moves.
    return parent.getBoundingClientRect();
  }
  return rects.get(entry.id);
}

/**
 * Collision detection for nested sortable lists in one DndContext: the lifted
 * entry meets only entries of its own list, and lands by midpoint. A keyboard
 * move has no pointer and steps from entry to entry, so it keeps
 * `closestCenter`, within the same list.
 */
export const sameListMidpoint: CollisionDetection = args => {
  const { active, collisionRect, droppableContainers, droppableRects } = args;
  const own = listOf(active.data.current);
  const items = own?.items;
  // Not a sortable entry: nothing to scope to.
  if (own?.containerId === undefined || !items) return closestCenter(args);

  const siblings = droppableContainers.filter(
    entry => listOf(entry.data.current)?.containerId === own.containerId
  );
  const nearest = () =>
    closestCenter({ ...args, droppableContainers: siblings });
  const place = (id: UniqueIdentifier): number => items.indexOf(id);
  const from = place(active.id);
  const self = siblings.find(entry => entry.id === active.id);
  if (args.pointerCoordinates === null || from < 0 || !self) return nearest();

  // The other entries on screen, in list order, each with its box. The list
  // can hold entries that are not rendered (a project the filter hides).
  const others = siblings
    .filter(entry => entry.id !== active.id && place(entry.id) >= 0)
    .map(entry => ({ entry, box: boxOf(entry, droppableRects) }))
    .filter((it): it is { entry: DroppableContainer; box: Box } => !!it.box)
    .sort((a, b) => place(a.entry.id) - place(b.entry.id));
  const at = midpointIndex(
    collisionRect,
    others.map(it => it.box)
  );
  // The lifted entry belongs between `above` and `below`. The drop moves it to
  // the place of the entry it is over, so name the one it has to pass: the
  // entry now above it when that one came after it, the entry now below it
  // when that one came before it, and itself when it has passed neither.
  const above = others[at - 1]?.entry;
  const below = others[at]?.entry;
  const over =
    above && place(above.id) > from
      ? above
      : below && place(below.id) < from
        ? below
        : self;
  return [{ id: over.id, data: { droppableContainer: over, value: 0 } }];
};
