// SPDX-License-Identifier: AGPL-3.0-only
import type { McpStatusUpdate } from "@hapi/protocol/types";
import { DEFAULT_NAMESPACE } from "../utils/accessToken";

const WHOLE_MACHINE = "__global__";

type Entry = { status: McpStatusUpdate; order: number };

/** The entry that arrived last. The order of arrival decides, not the clock. */
const later = (a?: Entry, b?: Entry): Entry | undefined =>
  !a || (b && b.order > a.order) ? b : a;

/**
 * Issue #7611: the MCP server lists, one set for each reporting namespace. Memory
 * only. Each list is for one folder, or for the whole machine when it names none.
 */
export class McpStatusBoard {
  private readonly reported = new Map<string, Map<string, Entry>>();
  /** Lists of a manual refresh: the server's own poll, the same for every reader. */
  private readonly refreshed = new Map<string, Entry>();
  private order = 0;

  /**
   * The reader's own list, else the owner's, else the first namespace's that
   * reported one, so a machine whose only runner signs in with a name shows its
   * list to everyone. A refreshed list counts while it is newer than the list it
   * stands in for: the folder's own where the polls keep one, else the whole
   * machine's. A session's toggles pass `keepRefreshed`: only a folder's list says
   * which servers are off there, so for them the whole machine's never ends it.
   */
  get(
    projectDir?: string,
    namespace: string = DEFAULT_NAMESPACE,
    keepRefreshed = false
  ): McpStatusUpdate | null {
    const whole = this.refreshed.get(WHOLE_MACHINE);
    const kept =
      keepRefreshed && projectDir ? this.refreshed.get(projectDir) : undefined;
    for (const ns of [namespace, DEFAULT_NAMESPACE, ...this.reported.keys()]) {
      const slot = this.reported.get(ns);
      const folder = projectDir ? slot?.get(projectDir) : undefined;
      if (!folder && !slot?.has(WHOLE_MACHINE)) continue;
      return this.pick(
        projectDir,
        folder ?? kept ?? later(whole, slot?.get(WHOLE_MACHINE))
      );
    }
    return this.pick(projectDir, kept ?? whole);
  }

  private pick(
    projectDir: string | undefined,
    base: Entry | undefined
  ): McpStatusUpdate | null {
    const entry = projectDir
      ? later(this.refreshed.get(projectDir), base)
      : base;
    return entry?.status ?? null;
  }

  /** Keeps a list, and returns whether the owner now reads this very one. */
  put(
    status: McpStatusUpdate,
    {
      namespace = DEFAULT_NAMESPACE,
      manual = false,
    }: { namespace?: string; manual?: boolean } = {}
  ): boolean {
    let slot = this.refreshed;
    if (!manual) {
      slot = this.reported.get(namespace) ?? new Map<string, Entry>();
      this.reported.set(namespace, slot);
    }
    slot.set(status.projectDir ?? WHOLE_MACHINE, {
      status,
      order: ++this.order,
    });
    return this.get(status.projectDir) === status;
  }
}
