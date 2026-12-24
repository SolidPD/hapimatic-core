// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The command line of the purge guard (#4891), for scripts/hapi-worktree.sh and
 * scripts/worktree-cleanup.sh through scripts/worktree-purge-guard-v1.ts. Like
 * `worktreePurgeGuard.ts`, which decides, it imports no package.
 */
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  branchStays,
  defaultPurgeGuardDeps,
  finishPurge,
  isKeep,
  judgeTrashEntry,
  probeRepository,
  protectBeforePurge,
  readTrashRecord,
  type PurgeGuardDeps,
} from "./worktreePurgeGuard";

const USAGE = `usage: worktree-purge-guard-v1.ts --root <repo> <one of>
  --probe                                             can this repository be judged at all
  --record <file> --days <N> [--check]                judge a trash entry
  --folder <path> [--branch <name>] --require-clean [--check]
                                                      judge a worktree outside the trash
  --finish --folder <path> [--branch <name> [--tip <sha>]] [--record <file>]
                                                      after the removal: the branch at its proven
                                                      tip, its snapshot, the record; no --branch
                                                      when the verdict says that the branch stays
prints one JSON line; exit 0 = may go, 3 = keep, 2 = could not run`;

type CliOptions = Partial<
  Record<"root" | "record" | "days" | "folder" | "branch" | "tip", string>
> &
  Partial<Record<"probe" | "check" | "require-clean" | "finish", true>>;

function parseCli(argv: string[]): CliOptions | null {
  const values = ["root", "record", "days", "folder", "branch", "tip"];
  const flags = ["probe", "check", "require-clean", "finish"];
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].startsWith("--") ? argv[i].slice(2) : "";
    if (key in out) return null;
    if (flags.includes(key)) out[key] = true;
    else if (values.includes(key) && i + 1 < argv.length) out[key] = argv[++i];
    else return null;
  }
  return out as CliOptions;
}

/** The shell scripts' door to the same code. Returns the exit code. */
export async function runPurgeGuardCli(
  argv: string[],
  print: (line: string) => void,
  deps: PurgeGuardDeps = defaultPurgeGuardDeps()
): Promise<0 | 2 | 3> {
  const options = parseCli(argv);
  const root = options?.root;
  if (!options || !root) {
    print(JSON.stringify({ ok: false, verdict: "usage", detail: USAGE }));
    return 2;
  }
  const answer = (value: { ok: boolean; [key: string]: unknown }): 0 | 3 => {
    print(JSON.stringify(value));
    return value.ok ? 0 : 3;
  };

  if (options.probe) return answer(await probeRepository(root, deps));

  if (options.finish && options.folder) {
    const record = options.record
      ? await readTrashRecord(options.record)
      : null;
    return answer(
      await finishPurge(
        {
          repoRoot: root,
          folder: options.folder,
          branch: options.branch,
          branchTip: options.tip || null,
          // The snapshot goes with the branch; a kept branch keeps it.
          wipRef:
            options.branch &&
            record &&
            !isKeep(record) &&
            typeof record.wipRef === "string"
              ? record.wipRef
              : null,
          recordPath: options.record,
        },
        deps
      )
    );
  }

  if (options.record && /^\d+$/.test(options.days ?? "")) {
    return answer(
      await judgeTrashEntry(
        {
          repoRoot: root,
          recordPath: options.record,
          retentionDays: Number(options.days),
          checkOnly: options.check,
        },
        deps
      )
    );
  }

  if (options.folder && options["require-clean"]) {
    const { folder, branch } = options;
    const stays = branch
      ? await worktreeBranchStays(root, folder, branch, deps)
      : null;
    const safe = await protectBeforePurge(
      {
        repoRoot: root,
        folder,
        name: basename(folder),
        branch,
        deletesBranch: !!branch && stays === null,
        requireClean: true,
        checkOnly: options.check,
      },
      deps
    );
    return answer(
      safe.ok
        ? {
            ...safe,
            branch: branch ?? null,
            deletesBranch: !!branch && stays === null,
            branchStays: stays,
          }
        : safe
    );
  }
  print(JSON.stringify({ ok: false, verdict: "usage", detail: USAGE }));
  return 2;
}

/** {@link branchStays} for a worktree outside the trash, from its own record. */
export async function worktreeBranchStays(
  repoRoot: string,
  folder: string,
  branch: string,
  deps: PurgeGuardDeps,
  trashDir: string = join(repoRoot, ".worktrees", ".trash")
): Promise<string | null> {
  let origin: unknown;
  try {
    const own: unknown = JSON.parse(
      await readFile(join(folder, ".worktree-meta.json"), "utf8")
    );
    origin = (own as { branch_origin?: unknown } | null)?.branch_origin;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return `its record cannot be read: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return branchStays({ repoRoot, branch, origin, trashDir }, deps);
}
