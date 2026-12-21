// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import {
  SupervisedLoop,
  toSessionSummary,
  type JobRegistry,
} from "@hapi/protocol";
import type { Settings } from "../config/settings";
import type { NodeRegistry } from "../federation/nodeRegistry";
import type { SyncEngine } from "../sync/syncEngine";
import { resolveCollectorToken } from "../throughput/github/client";
import { parseAccessToken } from "../utils/accessToken";
import {
  BOARD_INTERVAL_MS,
  BOARD_MAX_AGE_MS,
  readBoard,
  type BoardOutcome,
} from "./board";
import {
  SITE_RECORD_MAX_REMOVAL_IDS,
  type SiteRecordAnswer,
} from "@hapi/protocol/siteRecord";
import {
  applyAllowList,
  checkedStep,
  classifyCopies,
  ingest,
  readAllowGate,
  RECORD_TICK_MS,
  toDocument,
  type HolderSnapshot,
  type KeeperState,
} from "./champion";
import {
  createTickSettingsReader,
  loadRecordKeeperConfig,
  type AllowListState,
  type RecordKeeperBoard,
  type RecordKeeperTickSettings,
} from "./config";
import {
  createRecordPublisher,
  isPublishFailure,
  type ListingBody,
  type PublishOutcome,
  type PublishResult,
  type RecordPublisher,
} from "./publisher";
import {
  errorCode,
  loadState,
  saveState,
  seqReservation,
  stateDir,
} from "./state";

/**
 * Live record keeper boot module (issue #5975, Task 8).
 *
 * Two `SupervisedLoop`s, always registered so System Jobs shows a stopped row
 * on every node where the keeper is off:
 *   `record-keeper`  every 10 min (first tick at start), failure threshold 6
 *   `record-board`   every 30 min once a board has been read (1 min until then)
 * One in-memory state object serves both loops and is saved synchronously.
 *
 * A keeper tick is one check in order (note v3 §2, steps 1 to 15; the operator's M5 to M8). It
 * sends the site the LISTING first, from the settings alone, before it loads its state: the
 * fingerprints of the projects allowed now (N2). When it cannot tell what it may publish it HOLDS:
 * `settings.json` unreadable (E-1), the allow list unset, invalid or too long, or its state corrupt,
 * set aside or unreadable (C-1) change nothing; a held entry whose copy cannot be read (N11) applies
 * only the allow purge and the verdicts of the copies that read, saves, and sends their removal.
 * Each sends its hold (N11's only while `DOUBT_HIDES_BANNER`) and refuses with that kind; while a
 * hold is on file the site serves nothing and erases nothing, and the same record returns when a
 * check that can tell lifts the hold (N12).
 * Otherwise it purges every held entry and counted peer whose project is not listed, steps the
 * title, saves, sends the public ids it dropped and the holders whose counted peers fell in one
 * REMOVAL (N4; never waiting on that save, W1), lifts a standing hold, and PUSHES only after an
 * acknowledged listing (N5) and a successful save. It never sends the reset (PM6). It refuses with
 * a fixed kind when the deny list is unset or invalid (`deny-list-unset`, `deny-list-invalid`,
 * R2a) after saving and sending any removal; with no publish pair it says so (N7); a second writer
 * on the pair throws `listing-overwritten` on two of six checks (N8). Every request carries its
 * order (C2'; the publisher). Nothing is crowned or published before the initial federation poll
 * has completed.
 *
 * 🔴 Every thrown message is a FIXED KIND, because `lastError` reaches Web Push
 * and notify-pm on `dead` and is visible on every mesh node. Logging is warn or
 * info only and never carries a session id, a parser message or a count of
 * denied sessions (R18).
 */

export const RECORD_KEEPER_LOOP = "record-keeper";
export const RECORD_BOARD_LOOP = "record-board";
export const KEEPER_FAILURE_THRESHOLD = 6;
/**
 * Note v3 N11: an entry in doubt hides the banner (the `copy-unreadable` hold). The one constant,
 * read at one line; with it off a check in doubt still applies only the allow purge and the readable
 * verdicts (and sends their removal) and publishes nothing, but sends no hold, so the record stays
 * served (the operator's choice at release, with the count).
 */
export const DOUBT_HIDES_BANNER = true;
const BOARD_RETRY_MS = 60_000;

type Log = (level: "warn" | "info", line: string) => void;

export interface RecordKeeperDeps {
  dataDir: string;
  readTickSettings: () => Promise<RecordKeeperTickSettings>;
  /** This node's sessions of the owner namespace, as summaries. */
  listLocal: () => readonly unknown[];
  listRemote: () => readonly unknown[];
  /** Remote node ids whose status is `online`. */
  reachableNodeIds: () => ReadonlySet<string>;
  awaitingInitialPoll: () => boolean;
  publisher: RecordPublisher | null;
  /** The publish pair is present and unusable (half-set or refused): N7's `publish-pair-invalid`. */
  publishProblem?: boolean;
  /** Overrides `DOUBT_HIDES_BANNER` (rows only). */
  doubtHidesBanner?: boolean;
  resolveBoardToken: () => Promise<string | null>;
  readBoard: typeof readBoard;
  now: () => number;
  newPublicId: () => string;
  /** Write this job's `recordKeeper` row field. */
  updateRow: (field: Record<string, unknown>) => void;
  log: Log;
}

/** A thrown fixed kind; its message is the kind and nothing else. */
class KeeperRefusal extends Error {}

/** The title holder and the former holders. */
function heldOf(state: KeeperState | null): HolderSnapshot[] {
  if (!state) return [];
  return [state.champion, ...state.history].filter(
    (h): h is HolderSnapshot => h !== null
  );
}

/**
 * A listing's outcome that leaves open whether the site applied it (DR4, DR9-3): no answer (a timeout,
 * a dropped connection), a 5xx (a proxy's, or a site whose write failed applied it in memory), or a 200
 * without this gateway's answer (a body cut after its status, or over the cap). Any other 2xx is http-2xx.
 */
function mayHaveApplied(outcome: PublishOutcome): boolean {
  return (
    outcome === "network" ||
    outcome === "gateway-unrecognised" ||
    /^http-5\d\d$/.test(outcome)
  );
}

/** How many public ids and recounts wait for an acknowledged removal (N4). */
function pendingCount(state: KeeperState | null): number {
  return state ? state.removal.drop.length + state.removal.recount.length : 0;
}

export class RecordKeeper {
  private state: KeeperState | null = null;
  private corrupt = false;
  private loaded = false;
  private settings: RecordKeeperTickSettings | null = null;
  private tagToId = new Map<string, string>();
  private boardRead = false;
  private readonly noted = new Set<string>();
  private lastAllowList: AllowListState | null = null;
  private lastDenyNamed = "";
  /** N8: the listing this process last had acknowledged, and the hold it last left standing. */
  private ackedProjects: Set<string> | null = null;
  private leftHold: false | string = false;
  /**
   * What this process's listings sent with no answer since the last first answer may have set at the
   * site (DR4, the precise doubt of DR9-3/DR9-4): the project lists they carried and the hold kinds.
   * The next first answer is not counted as another writer's only where one of these explains it.
   */
  private doubtLists = new Set<string>();
  private doubtHolds = new Set<string>();
  private overwrites: boolean[] = [];
  /** N9: the checks that held for N11 since the process started, and how many in a row. */
  private doubtChecks = 0;
  private doubtStreak = 0;
  /** N9: what the site's answers last reported, for the row. */
  private view: {
    listing: "confirmed" | "undelivered" | "none";
    listingSize: number;
    banner: SiteRecordAnswer["banner"] | null;
    held: SiteRecordAnswer["held"] | null;
    removed: SiteRecordAnswer["removed"] | null;
    holds: NonNullable<SiteRecordAnswer["holds"]>;
  } = {
    listing: "none",
    listingSize: 0,
    banner: null,
    held: null,
    removed: null,
    holds: [],
  };
  /**
   * Why the last load did not load (C-1): no state.json and a set-aside corrupt copy, or a state
   * file or folder it cannot read, search or list. Loaded again each tick; null once loaded.
   */
  private waitingOn: "set-aside" | "unreadable" | null = null;
  /** `settings.json` could not be read at the last tick (E-1). */
  private settingsPaused = false;
  /** The last save of the state failed (W1); one line when it starts, one when it saves again. */
  private saveFailing = false;

  constructor(private readonly deps: RecordKeeperDeps) {}

  /** True once a board read has succeeded (the board loop then slows down). */
  get hasBoardRead(): boolean {
    return this.boardRead;
  }

  private noteOnce(key: string, level: "warn" | "info", line: string): void {
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.deps.log(level, line);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    const dir = stateDir(this.deps.dataDir);
    const result = loadState(this.deps.dataDir, this.deps.now());
    if (result.status === "set-aside" || result.status === "unreadable") {
      // C-1 (Matt's answer 78a): not loaded, so the next tick looks again. Until then nothing is
      // published and nothing is written into the folder, and a restart alone changes nothing.
      if (this.waitingOn !== result.status) {
        this.waitingOn = result.status;
        this.deps.log(
          "warn",
          result.status === "set-aside"
            ? `[record-keeper] state.json is missing and a set-aside corrupt copy (state.json.corrupt-*) is in ${dir}; nothing is published until state.json is restored there or the set-aside copy is removed (removing it starts the keeper from nothing, and the site's record returns when the hold lifts)`
            : `[record-keeper] ${dir}: ${result.failure}; nothing is published and nothing is written there until its modes are fixed (the folder readable and searchable by this server's user, state.json readable); the keeper looks again at every tick`
        );
      }
      return;
    }
    this.loaded = true;
    const waited = this.waitingOn;
    this.waitingOn = null;
    if (result.status === "corrupt") {
      this.corrupt = true;
      this.deps.log(
        "warn",
        `[record-keeper] state.json is corrupt; it was moved aside (state.json.corrupt-*) in ${dir} and nothing is published until the server restarts with state.json restored there, or with the set-aside copy removed (which starts the keeper from nothing, and the site's record returns when the hold lifts)`
      );
      return;
    }
    if (waited === "set-aside") {
      this.deps.log(
        "info",
        "[record-keeper] the set-aside state is cleared; the keeper resumes"
      );
    } else if (waited === "unreadable") {
      this.deps.log(
        "info",
        "[record-keeper] the state folder reads again; the keeper resumes with its kept state"
      );
    }
    this.state = result.state;
  }

  /**
   * Save the state; false when it cannot be saved (W1). A check still sends its removal, hold and
   * lift after a failed save, and no check publishes after one. One line names the state folder
   * (and an error code, never a message) when saving starts to fail, and one when it works again.
   */
  private save(): boolean {
    if (!this.state) return true;
    const dir = stateDir(this.deps.dataDir);
    try {
      saveState(this.deps.dataDir, this.state);
    } catch (error) {
      if (!this.saveFailing) {
        this.saveFailing = true;
        this.deps.log(
          "warn",
          `[record-keeper] state.json cannot be saved in ${dir} (${errorCode(error)}); the removal and the hold still go out, and nothing is published until it saves again`
        );
      }
      return false;
    }
    if (this.saveFailing) {
      this.saveFailing = false;
      this.deps.log(
        "info",
        `[record-keeper] state.json saves again in ${dir}; the keeper resumes`
      );
    }
    return true;
  }

  /** A tick whose state could not be saved fails with `keeper-error`, as before W1; the line is save()'s. */
  private unsaved(): never {
    throw new KeeperRefusal("keeper-error");
  }

  /** The champion's board figures, when mapped, read and at most 6 h old. */
  private boardFor(now: number): { done: number; total: number } | null {
    const champion = this.state?.champion;
    const board = this.state?.board;
    if (!champion || !board || board.sessionId !== champion.sessionId) {
      return null;
    }
    if (!this.mappingFor(champion.sessionId)) return null;
    if (now - board.readAt > BOARD_MAX_AGE_MS) return null;
    return { done: board.done, total: board.total };
  }

  private mappingFor(sessionId: string): RecordKeeperBoard | null {
    for (const board of this.settings?.boards ?? []) {
      if (
        board.session === sessionId ||
        this.tagToId.get(board.session) === sessionId
      ) {
        return board;
      }
    }
    return null;
  }

  /** One keeper tick. Throws only a fixed kind. */
  async tick(): Promise<void> {
    try {
      await this.runTick();
    } catch (error) {
      if (error instanceof KeeperRefusal) throw error;
      this.noteOnce(
        "keeper-error",
        "warn",
        "[record-keeper] tick failed (keeper-error)"
      );
      throw new KeeperRefusal("keeper-error");
    }
  }

  private refuse(reason: string): never {
    this.deps.updateRow({ state: "refusing", reason, ...this.fields() });
    throw new KeeperRefusal(reason);
  }

  /** One line each time the allow list enters a state that leaves nothing eligible; never an entry. */
  private noteAllowList(state: AllowListState): void {
    if (state === this.lastAllowList) return;
    this.lastAllowList = state;
    if (state === "set") return;
    const word = state === "explicit-empty" ? "empty" : state;
    this.deps.log(
      state === "explicit-empty" ? "info" : "warn",
      `[record-keeper] allow list ${word}; nothing is eligible and nothing is published`
    );
  }

  /** Note v3 N3 (NR9): one warn line when the allow-list entries a deny pattern names change; by index. */
  private noteDenyNamed(indices: readonly number[]): void {
    const key = indices.join(", ");
    if (key === this.lastDenyNamed) return;
    this.lastDenyNamed = key;
    if (indices.length === 0) return;
    this.deps.log(
      "warn",
      `[record-keeper] deny patterns name allow-list entries ${key}; those projects are not allowed`
    );
  }

  /** N9: the row's fixed words, counts and stamps; never a fingerprint, an id or a name. */
  private fields(): Record<string, unknown> {
    const held = new Set(heldOf(this.state).map(h => h.publicId));
    return {
      listing: this.view.listing,
      listingSize: this.view.listingSize,
      banner: this.view.banner,
      held: this.view.held,
      removed: this.view.removed,
      foreign: this.view.holds.filter(h => !held.has(h.id)).length,
      denyNamed: this.settings?.denyNamed.length ?? 0,
      removalPending: pendingCount(this.state),
      copyUnreadable: { checks: this.doubtChecks, streak: this.doubtStreak },
    };
  }

  /** Reads what a site answer reports into the row; one info line when the site reports a removal. */
  private noteAnswer(result: PublishResult): void {
    const answer = result.answer;
    if (result.outcome !== "ok" || !answer) return;
    this.view.banner = answer.banner;
    this.view.held = answer.held;
    if (answer.holds) this.view.holds = answer.holds;
    if (answer.removed) {
      this.view.removed = answer.removed;
      const r = answer.removed;
      if (r.record || r.former > 0 || r.peers > 0) {
        this.deps.log(
          "info",
          `[record-keeper] the site removed: the title holder ${r.record ? "yes" : "no"}, ${r.former} former holders, ${r.peers} peers`
        );
      }
    }
  }

  /** A listing (N2, N10, N11, N12); null with no publisher. Remembers the hold this keeper left (N8). */
  private async listing(body: ListingBody): Promise<PublishResult | null> {
    const publisher = this.deps.publisher;
    if (!publisher) return null;
    const result = await publisher.listing(body);
    this.noteAnswer(result);
    if (result.outcome === "ok" && body.hold !== "keep") {
      this.leftHold = body.hold === "none" ? false : body.hold;
    }
    if (mayHaveApplied(result.outcome)) {
      if (body.projects) this.doubtLists.add(body.projects.join(","));
      if (body.hold !== "keep" && body.hold !== "none")
        this.doubtHolds.add(body.hold);
    }
    return result;
  }

  /**
   * N8: the first answer of a check. Something else wrote when it says `changed` for the listing
   * this process last had acknowledged, or reports a hold this process did not leave. The first
   * check of a process cannot tell. One info line when the listing's set changes.
   */
  private noteFirstAnswer(
    projects: readonly string[],
    answer: SiteRecordAnswer
  ): boolean {
    const key = projects.join(",");
    let overwritten = false;
    if (this.ackedProjects !== null) {
      // DR4: a listing of this process that may have been applied unanswered explains a change only
      // where it could have made it: another list it sent, or the hold kind it set. Anything else is
      // still another writer's (DR9-4: L6 keeps its alert).
      const ownList = [...this.doubtLists].some(l => l !== key);
      overwritten =
        (key === [...this.ackedProjects].join(",") &&
          answer.changed === true &&
          !ownList) ||
        (answer.held !== false &&
          answer.held !== this.leftHold &&
          !this.doubtHolds.has(answer.held));
      const plus = projects.filter(p => !this.ackedProjects!.has(p)).length;
      const minus = [...this.ackedProjects].filter(
        p => !projects.includes(p)
      ).length;
      if (plus + minus > 0) {
        this.deps.log(
          "info",
          `[record-keeper] the site's listing changed: +${plus}, −${minus}`
        );
      }
    }
    if (overwritten) {
      this.deps.log(
        "warn",
        "[record-keeper] the site's listing or hold was written by something else (another keeper on this publish pair?)"
      );
    }
    this.ackedProjects = new Set(projects);
    this.leftHold = answer.held;
    this.doubtLists.clear();
    this.doubtHolds.clear();
    return overwritten;
  }

  /**
   * N4: every public id that left since the load, and every holder whose counted peers fell,
   * joins the pending lists. A public id never returns once it has left (a session crowned again
   * gets a new one), so a pending id is always safe to send later.
   */
  private noteLeft(before: ReadonlyMap<string, number>): void {
    const state = this.state!;
    const now = new Map(
      heldOf(state).map(h => [h.publicId, h.seenPeerIds.length])
    );
    const drop = [...before.keys()].filter(id => !now.has(id));
    const recount = [...now]
      .filter(([id, n]) => (before.get(id) ?? n) > n)
      .map(([id]) => id);
    if (drop.length === 0 && recount.length === 0) return;
    this.state = {
      ...state,
      removal: {
        drop: [...new Set([...state.removal.drop, ...drop])],
        recount: [...new Set([...state.removal.recount, ...recount])],
      },
    };
  }

  /**
   * N4 (G10): one removal request when anything is pending: every pending public id, and each
   * recount holder in this state's push document with its peer counts now. With no champion (at
   * steps 6 and 7, after the allow purge) there is no push document, so no peer counts go and an
   * acknowledged request clears the recount unsent (record-keeper.md "Known limits", L1's recount
   * at a check that stops at step 6 or 7). It never waits on the disk (W1). An
   * acknowledged request empties both lists; anything else leaves them. More than 4,096 pending
   * ids refuses `removal-backlog`. Returns the request's outcome, or null when nothing was sent.
   */
  private async sendRemoval(now: number): Promise<PublishOutcome | null> {
    const state = this.state;
    if (!state || pendingCount(state) === 0) return null;
    const { drop, recount } = state.removal;
    if (drop.length > SITE_RECORD_MAX_REMOVAL_IDS) {
      this.refuse("removal-backlog");
    }
    const publisher = this.deps.publisher;
    if (!publisher) return null;
    const doc = toDocument(state, now, null);
    const holders = doc ? [doc, ...doc.history] : [];
    const peers = recount
      .filter(id => !drop.includes(id))
      .flatMap(id => {
        const h = holders.find(x => x.championId === id);
        return h ? [{ id, peerProjects: h.peerProjects }] : [];
      });
    if (drop.length === 0 && peers.length === 0) {
      // No recount holder is in the push document (each has left, or there is no champion), so
      // nothing is sent and the recount is cleared.
      this.state = { ...state, removal: { drop: [], recount: [] } };
      return null;
    }
    const result = await publisher.removal({ drop, peers });
    this.noteAnswer(result);
    if (result.outcome === "ok") {
      this.state = { ...this.state!, removal: { drop: [], recount: [] } };
      this.save();
    }
    return result.outcome;
  }

  /**
   * One check in order (note v3 §2, steps 1 to 15). Requests are the listing (first, from the
   * settings alone), a hold when the keeper cannot tell, the removal by public id, the lift, and
   * the push. No check sends the reset (N4, PM6).
   */
  private async runTick(): Promise<void> {
    const publisher = this.deps.publisher;
    publisher?.startCheck();
    this.view.listing = "none";
    // 1. The settings (E-1): unreadable, the hold and nothing else.
    const settings = await this.deps.readTickSettings();
    if (settings.unreadable) {
      this.settingsPaused = true;
      await this.listing({ hold: "settings-unreadable" });
      this.refuse("settings-unreadable");
    }
    this.settingsPaused = false;
    this.settings = settings;
    if (settings.rejected.length > 0) {
      this.noteOnce(
        `rejected:${settings.rejected.join("|")}`,
        "warn",
        `[record-keeper] ignored invalid settings: ${settings.rejected.join("; ")}`
      );
    }
    this.noteAllowList(settings.allowList);
    this.noteDenyNamed(settings.denyNamed);
    // 2. A list that cannot be read: its hold, nothing loaded, nothing purged (N2, N10).
    const holdKind =
      settings.allowList === "unset"
        ? "allow-list-unset"
        : settings.allowList === "invalid"
          ? "allow-list-invalid"
          : settings.allowList === "too-long"
            ? "allow-list-too-long"
            : null;
    if (holdKind) {
      await this.listing({ hold: holdKind });
      this.refuse(holdKind);
    }
    // 3. The listing, before the state is loaded (N2); its answer for N8 and the lift.
    const projects = [...new Set(settings.allowProjects.values())].sort();
    this.view.listingSize = projects.length;
    const first = await this.listing({ projects, hold: "keep" });
    const acked = first !== null && first.outcome === "ok" ? first : null;
    const listed = acked !== null;
    this.view.listing =
      first === null ? "none" : listed ? "confirmed" : "undelivered";
    const overwritten = acked?.answer
      ? this.noteFirstAnswer(projects, acked.answer)
      : false;
    this.overwrites = [...this.overwrites, overwritten].slice(-6);
    // 4. The state. Corrupt, set aside or unreadable: the second listing holds (N10).
    this.ensureLoaded();
    if (this.corrupt || !this.state) {
      const kind =
        this.waitingOn === "unreadable" ? "state-unreadable" : "state-corrupt";
      await this.listing({ projects, hold: kind });
      this.refuse(kind);
    }
    const row = (state: string) =>
      this.deps.updateRow({
        state,
        denyList: settings.denyList,
        allowList: settings.allowList,
        lastPush: this.state?.lastPush ?? null,
        ...this.fields(),
      });
    // 5. The holders held now; the allow purge over the copies that read (N11).
    const loaded = this.state;
    const before = new Map(
      heldOf(loaded).map(h => [h.publicId, h.seenPeerIds.length])
    );
    const loadedText = JSON.stringify(loaded);
    const local = this.deps.listLocal();
    const remote = this.deps.listRemote();
    const copies = classifyCopies(
      local,
      remote,
      new Set(heldOf(loaded).map(h => h.sessionId))
    );
    const gateRead = readAllowGate(
      copies.readLocal,
      copies.readRemote,
      settings.allowProjects
    );
    const gateAll = readAllowGate(local, remote, settings.allowProjects);
    this.state = applyAllowList(loaded, gateRead);
    this.noteLeft(before);
    const purged = JSON.stringify(this.state) !== loadedText;
    const now = this.deps.now();
    // 6. The deny list cannot be read: save, the removal, refuse. No lift.
    if (settings.denyList === "unset" || settings.denyList === "invalid") {
      const saved = this.save();
      await this.sendRemoval(now);
      if (!saved) this.unsaved();
      this.refuse(
        settings.denyList === "unset" ? "deny-list-unset" : "deny-list-invalid"
      );
    }
    // 7. Waiting for the initial poll: save if purged, the removal, end. No lift.
    if (this.deps.awaitingInitialPoll()) {
      const saved = purged ? this.save() : true;
      await this.sendRemoval(now);
      if (!saved) this.unsaved();
      row("waiting");
      return;
    }
    // 8. ingest and step: the readable verdicts, N11, N13; what left (N4).
    const observed = ingest(local, remote, settings.denyPatterns);
    this.tagToId = new Map();
    for (const s of observed.clean.values()) {
      if (s.tag) this.tagToId.set(s.tag, s.id);
    }
    const base = {
      denyListHash: settings.denyListHash,
      reachableNodeIds: this.deps.reachableNodeIds(),
      now,
      newPublicId: this.deps.newPublicId,
    };
    const checked = checkedStep(
      this.state,
      { ...base, observed, allow: gateAll },
      {
        ...base,
        observed: ingest(
          copies.readLocal,
          copies.readRemote,
          settings.denyPatterns
        ),
        allow: gateRead,
      },
      copies.doubt
    );
    this.state = checked.state;
    this.noteLeft(before);
    if (checked.hold) {
      this.doubtChecks += 1;
      this.doubtStreak += 1;
    } else {
      this.doubtStreak = 0;
    }
    // 9. Save. 10. The removal, never waiting on the save.
    const saved = this.save();
    const removal = await this.sendRemoval(now);
    const pending = pendingCount(this.state) > 0;
    // 11. A held entry in doubt: the hold (one constant, one line), no push (N11).
    if (checked.hold) {
      if (this.deps.doubtHidesBanner ?? DOUBT_HIDES_BANNER) {
        await this.listing({ projects, hold: "copy-unreadable" });
      }
      if (!saved) this.unsaved();
      this.refuse("copy-unreadable");
    }
    // 12. The lift: a hold stood at the first answer, the check reached step, nothing in doubt,
    // nothing pending (N12). After the removal, before the push.
    const lift =
      acked?.answer && acked.answer.held !== false && !pending
        ? await this.listing({ projects, hold: "none" })
        : null;
    // 13. The save failed (after the removal and the lift, W1).
    if (!saved) this.unsaved();
    // N7: no publish pair.
    if (!publisher) {
      if (this.deps.publishProblem) this.refuse("publish-pair-invalid");
      if (this.state.published || pending) this.refuse("no-publish-pair");
      row(this.state.champion ? "no-publish-pair" : "idle");
      return;
    }
    // 14. The listing was not acknowledged: no push (N5).
    if (!listed) this.refuse(first!.outcome);
    // 15. The push; the first failed request's kind, else listing-overwritten (N8).
    const doc = toDocument(this.state, now, this.boardFor(now));
    let pushed: PublishOutcome | null = null;
    if (doc) {
      const result = await publisher.publish(doc);
      this.noteAnswer(result);
      pushed = result.outcome;
      this.state.lastPush = result.outcome;
      if (result.outcome === "ok") this.state.published = true;
      if (!this.save()) this.unsaved();
    }
    row(doc ? "publishing" : "idle");
    const failed = [removal, lift?.outcome ?? null, pushed].find(
      o => o !== null && isPublishFailure(o)
    );
    if (failed) throw new KeeperRefusal(failed);
    if (this.overwrites.filter(Boolean).length >= 2) {
      throw new KeeperRefusal("listing-overwritten");
    }
  }

  /** One board tick: read the champion's mapped board, keeping the last good value. */
  async boardTick(): Promise<void> {
    if (!this.loaded || !this.state || this.corrupt || this.settingsPaused) {
      return;
    }
    const champion = this.state.champion;
    if (!champion) return;
    const mapping = this.mappingFor(champion.sessionId);
    if (!mapping) return;
    const token = await this.deps.resolveBoardToken();
    if (!token) {
      this.noteOnce(
        "board:no-token",
        "warn",
        "[record-keeper] board: no GitHub token on this node; the board chip stays hidden"
      );
      return;
    }
    const result = await this.deps.readBoard(mapping, { token });
    if (result.outcome === "ok" && result.counts) {
      // Re-read the champion: the keeper may have stepped during the read.
      if (this.state.champion?.sessionId !== champion.sessionId) return;
      this.state.board = {
        sessionId: champion.sessionId,
        done: result.counts.done,
        total: result.counts.total,
        readAt: this.deps.now(),
      };
      this.boardRead = true;
      // The board loop's save throws on failure, as before W1 (it publishes and retracts nothing).
      saveState(this.deps.dataDir, this.state);
      return;
    }
    this.noteBoard(result.outcome);
  }

  private noteBoard(outcome: BoardOutcome): void {
    this.noteOnce(
      `board:${outcome}`,
      "warn",
      `[record-keeper] board: ${outcome}; keeping the last good value`
    );
  }
}

let loops: SupervisedLoop[] = [];

export function start(opts: {
  config: { dataDir: string; cliApiToken: string };
  settings: Settings | null;
  settingsFile: string;
  jobNodeId: string;
  jobRegistry: JobRegistry;
  syncEngine: SyncEngine;
  getNodeRegistry: () => NodeRegistry | null;
}): void {
  if (loops.length > 0) stop();
  try {
    const log: Log = (level, line) =>
      level === "warn" ? console.warn(line) : console.info(line);
    const cfg = loadRecordKeeperConfig({
      settings: opts.settings,
      warn: line => log("warn", line),
    });
    // #7098 (E1): name each ignored boot setting (an invalid HAPI_RECORD_KEEPER
    // included), as throughput does; an entry never holds the value.
    for (const entry of cfg.rejected) {
      log("warn", `[record-keeper] ignored invalid setting: ${entry}`);
    }
    const ownerNamespace =
      parseAccessToken(opts.config.cliApiToken)?.namespace ?? null;
    const registry = opts.jobRegistry;
    const keeper = new RecordKeeper({
      dataDir: opts.config.dataDir,
      readTickSettings: createTickSettingsReader({
        settingsFile: opts.settingsFile,
        warn: line => log("warn", line),
        info: line => log("info", line),
      }),
      listLocal: () => {
        if (ownerNamespace === null) return [];
        const counts =
          opts.syncEngine.getMessageCountsByNamespace(ownerNamespace);
        return opts.syncEngine
          .getSessionsByNamespace(ownerNamespace)
          .map(s => toSessionSummary(s, counts.get(s.id)));
      },
      // Needs every node's sessions: unfiltered since #6759, nodeRegistry.test.ts:317.
      listRemote: () => opts.getNodeRegistry()?.getAllRemoteSessions() ?? [],
      reachableNodeIds: () =>
        new Set(
          (opts.getNodeRegistry()?.getNodeStates() ?? [])
            .filter(n => n.status === "online")
            .map(n => n.config.id)
        ),
      awaitingInitialPoll: () =>
        opts.getNodeRegistry()?.isAwaitingInitialPoll() ?? false,
      publisher: cfg.publish
        ? createRecordPublisher({
            target: cfg.publish,
            log,
            seq: seqReservation(opts.config.dataDir, log),
          })
        : null,
      publishProblem: cfg.publishProblem !== null,
      resolveBoardToken: () => resolveCollectorToken({}),
      readBoard,
      now: () => Date.now(),
      newPublicId: () => `r-${randomBytes(8).toString("hex")}`,
      updateRow: field =>
        registry.update(RECORD_KEEPER_LOOP, { recordKeeper: field }),
      log,
    });
    if (cfg.enabled) {
      log(
        "info",
        `[record-keeper] enabled (${cfg.enabledSource}); allow list ${cfg.allowList}; deny list ${cfg.denyList}; publish ${cfg.publish ? "configured" : "not configured"}`
      );
      if (ownerNamespace === null) {
        log(
          "warn",
          "[record-keeper] cliApiToken carries no namespace; local sessions are not read"
        );
      }
    }
    loops = [
      new SupervisedLoop({
        name: RECORD_KEEPER_LOOP,
        node: opts.jobNodeId,
        intervalMs: RECORD_TICK_MS,
        enabled: cfg.enabled,
        immediate: true,
        failureThreshold: KEEPER_FAILURE_THRESHOLD,
        registry,
        tick: () => keeper.tick(),
      }),
      new SupervisedLoop({
        name: RECORD_BOARD_LOOP,
        node: opts.jobNodeId,
        intervalMs: BOARD_INTERVAL_MS,
        getIntervalMs: () =>
          keeper.hasBoardRead ? BOARD_INTERVAL_MS : BOARD_RETRY_MS,
        enabled: cfg.enabled,
        immediate: false,
        registry,
        tick: () => keeper.boardTick(),
      }),
    ];
    for (const loop of loops) loop.start();
  } catch (error) {
    console.warn(
      `[record-keeper] failed to start: ${error instanceof Error ? error.name : "unknown"}`
    );
  }
}

export function stop(): void {
  for (const loop of loops) loop.stop();
  loops = [];
}
