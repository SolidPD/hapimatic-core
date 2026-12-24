// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #7754: Submits with the operator's words, played against a hub. The same file
 * ran in the tree of v1.10.1 with that version's `submitPinAnswers` and wrote
 * `__fixtures__/pinWordsKept.v1.10.1.json`; `pinWordsKept.test.ts` plays the
 * runs again here and compares. So it uses only what both versions have, and
 * takes the Submit as an argument.
 */
import type { PinSubmissionEntry, PinSubmissionRequest } from "@hapi/protocol";

import {
  activate,
  makePinWorld,
  pinContent,
  type PinWorld,
} from "../test/pinWorld";
import { MessageService } from "./messageService";
import type {
  PinSubmissionContext,
  PinSubmissionOutcome,
} from "./pinSubmission";
import type { Session, SyncEngine } from "./syncEngine";

export const WORDS = "fix RP2 hooks";
const CODE = "USER-APPROVAL-ABCD-EF23";
const NOW = Date.parse("2026-12-22T00:13:02.268Z");

type Ask = Partial<Omit<PinSubmissionRequest, "entries">> & {
  entry?: Partial<PinSubmissionEntry>;
  entries?: Array<Partial<PinSubmissionEntry>>;
};

export type Run = {
  name: string;
  /** What stands before the first request, besides the open pins k1 to k4. */
  stage?: {
    /** k2 has a Save the agent has not heard about; `partly`: one with files left out. */
    save?: "whole" | "partly";
    /** The session stopped; `managed`: a running Project Manager spawned it. */
    session?: "stopped" | "stopped, managed" | "running, managed";
    /** A message rule refuses what is sent. */
    refused?: true;
  };
  asks: Ask[];
};

const long = (chars: number) => "n".repeat(chars);
const three = ["k2", "k3", "k4"];

/** A request says its words in `message`, as every page and hub does toward 1.10.1. */
export const RUNS: Run[] = [
  {
    name: "a check, the Send, the Send again, and a check after it",
    asks: [
      { message: WORDS, dryRun: true },
      { message: WORDS },
      { message: WORDS },
      { message: WORDS, dryRun: true },
    ],
  },
  {
    name: "words that begin like a command",
    asks: [{ message: " /compact" }],
  },
  {
    name: "an approval code in the words",
    asks: [
      { message: `Go ahead ${CODE}`, dryRun: true },
      { message: `Go ahead ${CODE}` },
    ],
  },
  {
    name: "blank space around the words, a fence and the heading in them",
    asks: [
      {
        message:
          "\n  one\n```\n\nThe operator's message, sent with these answers:\n\ntwo  \n\n",
      },
    ],
  },
  {
    name: "a note on the pin, and a Save that rides along",
    stage: { save: "whole" },
    asks: [{ message: WORDS, entry: { choice: "A", note: "ship it" } }],
  },
  {
    name: "only a Save, its reply lost and asked for again",
    stage: { save: "whole" },
    asks: [
      { message: WORDS, entry: { key: "k2", saved: true } },
      { message: WORDS, entry: { key: "k2", saved: true } },
      { message: WORDS, entry: { key: "k2", saved: true }, dryRun: true },
    ],
  },
  {
    name: "only a Save the agent already has",
    stage: { save: "whole" },
    asks: [
      { entry: { key: "k2", saved: true } },
      {
        submissionId: "sub-00000002",
        message: WORDS,
        entry: { key: "k2", saved: true },
      },
    ],
  },
  {
    name: "every entry dropped",
    asks: [
      { message: WORDS, entry: { key: "gone", choice: "A" }, dryRun: true },
      { message: WORDS, entry: { key: "gone", choice: "A" } },
    ],
  },
  {
    name: "answers and words that fit together, and some that do not",
    asks: [
      { message: long(20_000), entry: { choice: "A", note: long(9_000) } },
      {
        submissionId: "sub-00000002",
        message: long(20_000),
        entries: three.map(key => ({ key, choice: "A", note: long(10_000) })),
      },
    ],
  },
  {
    name: "a list of files a Save left out, which goes before the words do",
    stage: { save: "partly" },
    asks: [
      {
        message: long(20_000),
        entries: [
          { key: "k1", choice: "A", note: long(9_000) },
          { key: "k3", choice: "A", note: long(9_000) },
          { key: "k4", choice: "A", note: long(8_500) },
        ],
      },
    ],
  },
  {
    name: "the session is not running",
    stage: { session: "stopped" },
    asks: [{ message: WORDS, dryRun: true }, { message: WORDS }],
  },
  {
    name: "a message rule refuses it",
    stage: { refused: true },
    asks: [{ message: WORDS }],
  },
  {
    name: "a relay to the Project Manager with words",
    stage: { session: "stopped, managed" },
    asks: [
      { message: WORDS, deliverTo: "pm", dryRun: true },
      { message: WORDS, deliverTo: "pm" },
    ],
  },
  {
    name: "a relay with words once the session runs again",
    stage: { session: "running, managed" },
    asks: [{ message: WORDS, deliverTo: "pm" }],
  },
  {
    name: "a relay with words after the answers went to the session",
    stage: { session: "running, managed" },
    asks: [{ message: WORDS }, { message: WORDS, deliverTo: "pm" }],
  },
  { name: "no words", asks: [{ dryRun: true }, {}] },
];

export type Submit = (
  engine: SyncEngine,
  session: Session,
  request: PinSubmissionRequest,
  context: PinSubmissionContext
) => Promise<PinSubmissionOutcome>;

export type Played = {
  answers: unknown[];
  /** What the session's chat holds, oldest first; `pm`: its Project Manager's. */
  chat: unknown[];
  pm: unknown[];
  /** What went to the running program, in order. */
  program: unknown[];
};

/** A world whose messages are stored and sent by the version's own service. */
export function makeWorld(program: unknown[]): {
  world: PinWorld;
  session: Session;
  pm: Session;
} {
  const world = makePinWorld();
  const service = new MessageService(
    world.store,
    {
      of: () => ({
        to: () => ({
          emit: (_event: string, update: { body: { message: unknown } }) =>
            program.push(update.body.message),
        }),
      }),
    } as unknown as ConstructorParameters<typeof MessageService>[1],
    { emit: () => {} } as unknown as ConstructorParameters<
      typeof MessageService
    >[2]
  );
  world.engine.sendMessage = service.sendMessage.bind(service);
  const session = activate(world.addSession("tag-1", "alice"));
  const pm = activate(world.addSession("pm", "alice"));
  for (const key of ["k1", ...three]) {
    world.pins.upsert(session, pinContent(key));
  }
  return { world, session, pm };
}

/** Ids, times and what a pin holds differ by run or version and say nothing here. */
function plain(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, inner: unknown) => {
      if (["id", "seq", "createdAt", "pin"].includes(key)) return undefined;
      return typeof inner === "string"
        ? inner
            .replace(/pin-[A-Za-z0-9]{10}/g, "pin-ID")
            .replace(/(.)\1{99,}/g, (run, char) => `[${char} x ${run.length}]`)
        : inner;
    })
  );
}

export async function play(run: Run, submit: Submit): Promise<Played> {
  const sentToProgram: unknown[] = [];
  const { world, session, pm } = makeWorld(sentToProgram);
  const { save, session: state, refused } = run.stage ?? {};
  if (save) {
    world.pins.markSaved(session, "k2", {
      savedTo: "GeneratedFiles/pins/k2/",
      revision: 1,
      ...(save === "partly"
        ? {
            skipped: 40,
            skippedFiles: Array.from({ length: 20 }, (_, i) => ({
              path: `shot-${i}-${"p".repeat(60)}.png`,
              reason: "too large",
            })),
          }
        : {}),
    });
  }
  Object.assign(session, {
    active: !state?.startsWith("stopped"),
    ...(state?.endsWith("managed")
      ? { parentSessionId: pm.id, parentRelationship: "spawn" }
      : {}),
  });
  if (refused) {
    world.engine.sendMessage = async () => ({
      delivered: false,
      hookId: "test-gate",
      reason: "not today",
      outcome: {
        kind: "denial",
        title: "Not today",
        explanation: "x",
        nextStep: "Try tomorrow",
      },
    });
  }
  const answers: unknown[] = [];
  for (const { entry, entries, deliverTo, ...ask } of run.asks) {
    const outcome = await submit(
      world.engine,
      session,
      {
        submissionId: "sub-00000001",
        ...ask,
        ...(deliverTo ? { deliverTo: pm.id } : {}),
        entries: (entries ?? [entry ?? { choice: "A" }]).map(one => ({
          ...{ key: "k1", rev: 1, via: "pins" as const },
          ...one,
        })),
      },
      { timeZone: "UTC", now: NOW }
    );
    answers.push(plain(outcome));
  }
  const chatOf = (id: string) =>
    world.store.messages
      .getMessages(id)
      .map(({ localId, content }) => plain({ localId, content }));
  return {
    answers,
    chat: chatOf(session.id) as unknown[],
    pm: chatOf(pm.id) as unknown[],
    program: sentToProgram.map(plain),
  };
}
