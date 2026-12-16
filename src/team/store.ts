import type Database from "better-sqlite3";
import type { z } from "zod";
import {
  memberSchema,
  assignmentSchema,
  askSchema,
  grantSchema,
  receiptSchema,
  incidentSchema,
  ownerApprovalSchema,
} from "../../contract-team.ts";

// Append-only migration: no existing table or setting changes. JSON payloads are
// schema-checked on every read; record CAS and outbox creation share transactions.
export const TEAM_MIGRATIONS = [
  `
CREATE TABLE team_records (kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));
CREATE TABLE team_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, assignment_id TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL);
CREATE INDEX team_events_assignment ON team_events(assignment_id,sequence);
CREATE TABLE team_settings (id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE team_confirm_tokens (ask_id TEXT NOT NULL, revision INTEGER NOT NULL, hash TEXT NOT NULL, expires_at TEXT NOT NULL, PRIMARY KEY(ask_id,hash));
CREATE UNIQUE INDEX team_one_chief ON team_records(kind) WHERE kind='member' AND json_extract(body,'$.kind')='lead';
`,
];
const schemas = {
  member: memberSchema,
  assignment: assignmentSchema,
  ask: askSchema,
  grant: grantSchema,
  receipt: receiptSchema,
  incident: incidentSchema,
  approval: ownerApprovalSchema,
};
type Records = { [K in keyof typeof schemas]: z.infer<(typeof schemas)[K]> };
export class TeamStore {
  readonly db: () => Database.Database;
  constructor(db: () => Database.Database) {
    this.db = db;
  }
  private depth = 0;
  transaction<T>(run: () => T): T {
    const name = "team_tx_" + this.depth++;
    this.db().exec(`SAVEPOINT ${name}`);
    try {
      const value = run();
      this.db().exec(`RELEASE ${name}`);
      return value;
    } catch (error) {
      this.db().exec(`ROLLBACK TO ${name}`);
      this.db().exec(`RELEASE ${name}`);
      throw error;
    } finally {
      this.depth--;
    }
  }
  onInvalid?: (kind: string, id: string, error: unknown) => void;
  list<K extends keyof Records>(kind: K): Records[K][] {
    const rows = this.db()
      .prepare(
        kind === "assignment"
          ? "SELECT id,body FROM team_records WHERE kind=? AND CASE WHEN json_valid(body) THEN COALESCE(json_extract(body,'$.hiddenFromTeam'),0) ELSE 0 END=0 ORDER BY rowid"
          : "SELECT id,body FROM team_records WHERE kind=? ORDER BY rowid",
      )
      .all(kind) as { id: string; body: string }[];
    const records: Records[K][] = [];
    for (const row of rows) {
      try {
        records.push(schemas[kind].parse(JSON.parse(row.body)) as Records[K]);
      } catch (error) {
        this.onInvalid?.(kind, row.id, error);
      }
    }
    return records;
  }
  /**
   * A Harbormaster decision closed outside Team (Today, the overview, a chat,
   * boat_resolve) takes its adopted asks with it. That includes one answered
   * in the tray whose answer was never relayed, because the other answer got
   * there first: nothing of it reached the lead, so it keeps no receipt.
   */
  supersedeDecision(id: string) {
    const rows = this.db()
      .prepare(
        "SELECT id,body FROM team_records WHERE kind='ask' AND CASE WHEN json_valid(body) THEN json_extract(body,'$.legacyDecisionId') END=?",
      )
      .all(id) as { id: string; body: string }[];
    for (const row of rows)
      try {
        const ask = askSchema.parse(JSON.parse(row.body));
        const unsent =
          ask.state === "answered" &&
          this.db()
            .prepare("SELECT 1 FROM team_records WHERE kind='receipt' AND id=?")
            .get(`r_decision_${ask.id}`) === undefined;
        if (!unsent && !["open", "confirming", "verifying"].includes(ask.state))
          continue;
        const at = new Date().toISOString();
        this.put(
          "ask",
          {
            ...ask,
            state: "superseded",
            revision: ask.revision + 1,
            updatedAt: at,
          },
          ask.revision,
        );
        this.db()
          .prepare("DELETE FROM team_confirm_tokens WHERE ask_id=?")
          .run(ask.id);
        if (unsent)
          this.event(ask.id, "answer-not-sent", "team", at, {
            decisionId: id,
            reason: "The decision was answered elsewhere first.",
          });
      } catch (error) {
        this.onInvalid?.("ask", row.id, error);
      }
  }
  /**
   * Scoped asks that may still wait on the owner: open, confirming or
   * verifying, or answered with a grant still active (an older one may need
   * confirming again). Read apart from list("ask") so each prepare's
   * steady state reads every kind once; src/team/stale-asks.ts decides.
   */
  waitingScopedAsks(): Records["ask"][] {
    const rows = this.db()
      .prepare(
        `SELECT a.id,a.body FROM team_records a WHERE a.kind='ask' AND json_valid(a.body)
          AND json_type(a.body,'$.scope')='object'
          AND (json_extract(a.body,'$.state') IN ('open','confirming','verifying')
            OR (json_extract(a.body,'$.state')='answered' AND EXISTS (
              SELECT 1 FROM team_records g WHERE g.kind='grant' AND json_valid(g.body)
                AND json_extract(g.body,'$.askId')=a.id AND json_extract(g.body,'$.status')='active')))
          ORDER BY a.rowid`,
      )
      .all() as { id: string; body: string }[];
    const asks: Records["ask"][] = [];
    for (const row of rows)
      try {
        asks.push(askSchema.parse(JSON.parse(row.body)));
      } catch (error) {
        this.onInvalid?.("ask", row.id, error);
      }
    return asks;
  }
  get<K extends keyof Records>(kind: K, id: string): Records[K] {
    const row = this.db()
      .prepare("SELECT body FROM team_records WHERE kind=? AND id=?")
      .get(kind, id) as { body: string } | undefined;
    if (!row) throw new Error("This item is no longer available");
    return schemas[kind].parse(JSON.parse(row.body)) as Records[K];
  }
  put<K extends keyof Records>(
    kind: K,
    record: Records[K],
    expected?: number,
  ): Records[K] {
    const parsed = schemas[kind].parse(record);
    const revision = "revision" in parsed ? parsed.revision : 0;
    if (expected === undefined)
      this.db()
        .prepare(
          "INSERT INTO team_records(kind,id,revision,body) VALUES(?,?,?,?)",
        )
        .run(kind, parsed.id, revision, JSON.stringify(parsed));
    else if (
      this.db()
        .prepare(
          "UPDATE team_records SET revision=?,body=? WHERE kind=? AND id=? AND revision=?",
        )
        .run(revision, JSON.stringify(parsed), kind, parsed.id, expected)
        .changes !== 1
    )
      throw new Error("This item changed; check it again");
    return parsed as Records[K];
  }
  setting<T>(id: string, fallback: T): T {
    const row = this.db()
      .prepare("SELECT body FROM team_settings WHERE id=?")
      .get(id) as { body: string } | undefined;
    return row ? JSON.parse(row.body) : fallback;
  }
  saveSetting(id: string, value: unknown) {
    this.db()
      .prepare(
        "INSERT INTO team_settings(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
      )
      .run(id, JSON.stringify(value));
  }
  event(
    assignmentId: string,
    kind: string,
    actor: string,
    at: string,
    data: unknown,
  ) {
    this.db()
      .prepare(
        "INSERT INTO team_events(assignment_id,kind,actor,at,body) VALUES(?,?,?,?,?)",
      )
      .run(assignmentId, kind, actor, at, JSON.stringify(data));
  }
}
