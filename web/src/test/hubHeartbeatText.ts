// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What does the hub tell a heartbeat session for a job that the page has just sent (#7511)?
 *
 * The answer comes from the hub's own executor
 * (`server/src/extensions/scheduler/scheduler/taskExecutor.ts`), never from a
 * copy of its text. The page stored the owner's prompt and standing orders and
 * the hub sent neither, each with green tests of its own.
 */
import { fireEvent, screen } from "@testing-library/react";
import { vi } from "vitest";
import type {
  CreateScheduledTaskRequest,
  UpdateScheduledTaskRequest,
} from "@/types/api";

type HubExecutor = {
  checkThermal: () => Promise<{ blocked: boolean; tempC: number | null }>;
  execute: (job: unknown) => Promise<{ success: boolean; error?: string }>;
};

// Loaded at run time, because an `import` would pull the hub's files into the
// page's typecheck, and they do not compile there.
const { TaskExecutor } = await vi.importActual<{
  TaskExecutor: new (
    hub: unknown,
    store: unknown,
    push: unknown
  ) => HubExecutor;
}>("../../../server/src/extensions/scheduler/scheduler/taskExecutor.ts");

/** The words that close every text to a heartbeat session. */
export const HEARTBEAT_CLOSING =
  "Follow the instructions strictly. Do not repeat old tasks from prior heartbeats.\n" +
  "Reply HEARTBEAT_OK only if every check could be made, nothing at all failed and nothing needs attention; " +
  "otherwise say what is wrong, or which check could not be made, without that word.";

/** Fills in a heartbeat job with the controls that both forms of the page share. */
export function fillInHeartbeat(job: {
  prompt: string;
  text?: string;
  path?: string;
}): void {
  fireEvent.change(
    screen.getByPlaceholderText("Enter prompt for the scheduled session..."),
    { target: { value: job.prompt } }
  );
  // The words stand in the section's header too; the switch stands beside the others.
  const heartbeatSwitch = screen
    .getAllByText("Heartbeat Mode")
    .map(words => words.parentElement?.querySelector('[type="checkbox"]'))
    .find(Boolean);
  fireEvent.click(heartbeatSwitch!);
  if (job.path !== undefined) {
    fireEvent.click(screen.getByLabelText("File path"));
    fireEvent.change(
      screen.getByPlaceholderText("/path/to/standing-orders.md"),
      { target: { value: job.path } }
    );
  }
  if (job.text !== undefined) {
    fireEvent.change(
      screen.getByPlaceholderText(
        "Enter standing orders for the heartbeat agent..."
      ),
      { target: { value: job.text } }
    );
  }
}

/** The whole text that the hub sends to the session when it runs this job. */
export async function hubHeartbeatText(
  request: CreateScheduledTaskRequest | UpdateScheduledTaskRequest
): Promise<string> {
  // What the page sent, over the wire, with what the hub adds to it. That the
  // hub's route and store keep it is shown in the hub's own heartbeatPrompt.test.ts.
  const job = {
    ...(JSON.parse(JSON.stringify(request)) as object),
    id: "job-1",
    namespace: "ns",
    lastSessionId: null,
  };
  const sent: string[] = [];
  const session = { id: "s1", namespace: "ns", active: true, thinking: false };
  const hub = {
    getSession: () => session,
    getOnlineMachinesByNamespace: () => [{ id: "machine-1" }],
    spawnSession: async () => ({ type: "success", sessionId: session.id }),
    renameSession: async () => {},
    updateSessionSource: async () => {},
    updateSessionEmoji: async () => {},
    getMessagesAfter: () => [],
    sendMessage: async (_sessionId: string, message: { text: string }) => {
      sent.push(message.text);
    },
    // The session answers at once; without an answer a run waits for 4.5 minutes.
    subscribe: (listener: (event: unknown) => void) => {
      queueMicrotask(() =>
        listener({
          type: "message-received",
          sessionId: session.id,
          message: { content: { type: "event", data: { type: "ready" } } },
        })
      );
      return () => {};
    },
  };
  const store = {
    getTask: () => job,
    getActiveExecutions: () => [],
    getRunningExecutions: () => [],
    createExecution: () => ({ id: "run-1", taskId: job.id }),
    updateExecution: () => {},
    updateLastSessionId: () => {},
  };
  const executor = new TaskExecutor(hub, store, {
    sendToNamespace: async () => {},
  });
  // The real check starts a process, and a warm Raspberry Pi would skip the run.
  executor.checkThermal = async () => ({ blocked: false, tempC: null });

  const result = await executor.execute(job);
  if (!result.success || sent.length !== 1) {
    throw new Error(
      `the hub sent ${sent.length} texts for this job: ${result.error ?? "no error"}`
    );
  }
  return sent[0]!;
}
