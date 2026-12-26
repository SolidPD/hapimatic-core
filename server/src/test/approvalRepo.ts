// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #7929: the folder of a session that waits for an approval, for tests of the real check: a git
 * repository with one approved file and one challenge, and a bare repository in the place of
 * GitHub. Everything lies below one scratch folder, and the code is the caller's own, made up.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerApprovalTokenGate } from "../sync/approvalTokenHook";
import {
  challengeFile,
  computeApprovalState,
  grantFile,
  writeChallenge,
} from "../services/approvalTokens";

/**
 * Without the caller's own names (a git hook sets `GIT_DIR`, and every call would then write to
 * that repository) and without the machine's git settings. Made at each call, so the row that
 * sets `GIT_DIR` (`approvals.test.ts`) sees what it lets through.
 */
const gitEnv = () => ({
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});
const run = (...args: string[]): string =>
  execFileSync("git", args, { encoding: "utf8", env: gitEnv() }).trim();
const git = (cwd: string, ...args: string[]): string => run("-C", cwd, ...args);
const asTester = (cwd: string): void => {
  git(cwd, "config", "core.hooksPath", "/dev/null");
  git(cwd, "config", "commit.gpgsign", "false");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
};

export type ApprovalRepo = Awaited<ReturnType<typeof makeApprovalRepo>>;

export async function makeApprovalRepo(issue: number, code: string) {
  const root = mkdtempSync(join(tmpdir(), "hapi-7929-"));
  const path = join(root, "work");
  const bare = join(root, "origin.git");
  /** Stands for the machine's own store (`~/.claude/state`). */
  const stateDir = join(root, "state");
  run("init", "-q", "--bare", "-b", "main", bare);
  run("init", "-q", "-b", "main", path);
  asTester(path);
  git(path, "remote", "add", "origin", "git@github.com:acme/widget.git");
  writeFileSync(join(path, "approved.txt"), "one\n");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "base");
  git(path, "push", "-q", bare, "main");
  git(path, "update-ref", "refs/remotes/origin/main", "main");
  git(path, "switch", "-q", "-c", "feature");
  writeFileSync(join(path, "approved.txt"), "two\n");
  git(path, "commit", "-qam", "work");
  await writeChallenge(path, {
    issueNumber: issue,
    action: "close-issue",
    scope: "issue",
    approvedPaths: ["approved.txt"],
    targetBranch: "main",
    nonce: code,
  });

  /** GitHub's comparison of two commits, answered from the bare repository. */
  const runGh = async (argv: string[]) => {
    const [, base, branch] = /compare\/([0-9a-f]+)\.\.\.([^?]+)/.exec(
      argv[2] ?? ""
    )!;
    const tip = git(bare, "rev-parse", `refs/heads/${branch}`);
    const names = git(bare, "diff", "--name-only", base!, tip);
    return {
      code: 0,
      stdout: JSON.stringify({
        permalink_url: `https://github.com/acme/widget/compare/acme:${base!.slice(0, 7)}...acme:${tip.slice(0, 7)}`,
        files: names
          .split("\n")
          .filter(Boolean)
          .map(filename => ({ filename })),
      }),
      stderr: "",
    };
  };
  const read = (file: string): string | null =>
    existsSync(file) ? readFileSync(file, "utf8") : null;

  return {
    path,
    stateDir,
    /** The approval as it lies on the disk, or null. */
    approval: () => read(grantFile(path, issue)),
    /** The open request as it lies on the disk, or null. */
    challenge: () => read(challengeFile(path, issue)),
    /** The agent uses the approval: its file goes, and the machine's record names the code. */
    use: () => {
      rmSync(grantFile(path, issue));
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, "approval-acceptance.jsonl"),
        `${JSON.stringify({ nonce: code, issue, ts: "2026-12-25T12:00:00Z" })}\n`
      );
    },
    /** The target branch changes the approved file, so the code meets an overlap. */
    targetMoves: () => {
      const other = join(root, "other");
      run("clone", "-q", bare, other);
      asTester(other);
      writeFileSync(join(other, "approved.txt"), "theirs\n");
      git(other, "commit", "-qam", "the target moves");
      git(other, "push", "-q", "origin", "main");
    },
    /**
     * The gate as `SyncEngine` registers it, without the session's tag and the record of a mint,
     * on this store and with nobody to post to. The empty `env` leaves the check no token for the
     * real GitHub, should the stand-in fail.
     */
    registerGate: () =>
      registerApprovalTokenGate({
        getSessionMetadata: () => ({ path, host: "h" }),
        config: { allowlistEnabled: false, globalStateDir: stateDir },
        hygieneTtlDays: 7,
        stateBinding: { runGh, env: {} },
        postComment: async () => true,
      }),
    /** What the card's question answers. The route itself would start the real `gh`. */
    state: (nonce: string) =>
      computeApprovalState(path, issue, {
        hygieneTtlDays: 7,
        globalStateDir: stateDir,
        nonce,
        runGh,
        env: {},
      }),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}
