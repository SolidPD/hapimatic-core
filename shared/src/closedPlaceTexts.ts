// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a person reads when a step with files meets a place where Hapimatic keeps its own
 * data, or the sign-ins (issue #8045). Its own file, without `node:`, because the page
 * takes it too; the places stand in `closedPlaces.ts`.
 */

/** One place's two sentences: about a file or folder there, and about a new folder. */
export interface ClosedPlaceTexts {
  readonly file: string;
  readonly newFolder: string;
}

export const CLOSED_PLACE_TEXTS = {
  data: {
    file: "Hapimatic keeps its own data here. To open or change it, use the session's Terminal.",
    newFolder: "Hapimatic keeps its own data here. Choose another folder.",
  },
  signIns: {
    file: "Your AI sign-ins are kept here. To open or change them, use the session's Terminal.",
    newFolder: "Your AI sign-ins are kept here. Choose another folder.",
  },
} as const satisfies Record<string, ClosedPlaceTexts>;

/** Whether an answer is the sentence about a file or folder in such a place. */
export function isClosedPlaceText(text: string | null | undefined): boolean {
  return Object.values(CLOSED_PLACE_TEXTS).some(({ file }) => file === text);
}
