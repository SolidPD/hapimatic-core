// SPDX-License-Identifier: AGPL-3.0-only
import type { NotesWrite } from "@hapi/protocol";

/**
 * #3636: the switch of the notes write contract (`mayReplaceNotes`), for the
 * node that OWNS the session. On unless `HAPI_NOTES_NARROW_GUARD=off`; read once
 * at start. Off, a save that the rule would refuse is written, with one log line.
 */
export function readNotesGuard(value: string | undefined): boolean {
  return value?.trim().toLowerCase() !== "off";
}

export const notesGuard = {
  isOn: readNotesGuard(process.env.HAPI_NOTES_NARROW_GUARD),
  /**
   * Whether the rule may refuse this save. Never one that names no version: the
   * page of a machine still on release 1.10.1 cannot name one, and a refusal
   * would lose its words (#7742).
   */
  holds({ seen }: NotesWrite): boolean {
    return this.isOn && seen !== undefined;
  },
};

/** Never the text: only how long the two versions are. */
export function logUnseenNotesWritten(
  sessionId: string,
  stored: string | null | undefined,
  written: string | null
): void {
  const why = notesGuard.isOn ? "no version named" : "switch off";
  console.warn(
    `[notes] ${why}: session ${sessionId} written over unseen notes (${stored?.length ?? 0} characters stored, ${written?.length ?? 0} written)`
  );
}
