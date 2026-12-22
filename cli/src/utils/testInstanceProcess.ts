// SPDX-License-Identifier: AGPL-3.0-only
import { accountFoldersOffLimits } from "@hapi/protocol/accountConfigLayout";
import { serverPortFromUrl } from "@hapi/protocol/instanceKind";
import {
  readInstanceKind,
  type InstanceKindReading,
} from "@hapi/protocol/instanceKindReader";
import { isTenantVm } from "@/accounts/tenantMode";
import { configuration } from "@/configuration";

let reading: InstanceKindReading | undefined;

/**
 * This process's instance-kind reading, made ONCE per process (issue #6756, TC1; a leaf
 * since #6977, so a module outside `claude/` can ask). The session wrapper runs in the
 * instance's environment; a tmux-persisted worker gets `HAPI_HOME` on the forward channel
 * (#1575), so it reads the instance's `instance-kind` file. A daemon has a fuller reading
 * (`ctx.instanceKind`: it adds the systemd unit) and passes that one instead.
 */
export function processInstanceKind(): InstanceKindReading {
  reading ??= readInstanceKind({
    dataDir: configuration.happyHomeDir,
    serverPort: serverPortFromUrl(configuration.serverUrl),
  });
  return reading;
}

/** Whether this process runs on a test instance (issue #6756, TC1). */
export function isTestInstanceProcess(): boolean {
  return processInstanceKind().kind === "test";
}

/**
 * Whether the node's account folders are off limits here (issue #7030): the shared rule
 * ({@link accountFoldersOffLimits}) over this process's layout and tenant reading. Every
 * path in the cli that could open one asks this. `testInstance` lets a caller pass its own
 * reading: a test seam, or the daemon's fuller one.
 */
export function nodeAccountFoldersOffLimits(
  testInstance: boolean = isTestInstanceProcess()
): boolean {
  return accountFoldersOffLimits(
    testInstance ? "test" : "real",
    configuration.accountConfigsShared,
    isTenantVm()
  );
}
