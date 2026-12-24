import type Database from "better-sqlite3";
import type { Session } from "../types.js";
import type { StorageDatabase } from "./database.js";

type SessionLookupRow = { user_id: string; created_at: string };

export class SessionsRepository {
  private findStmt?: Database.Statement<[string], SessionLookupRow>;
  private createStmt?: Database.Statement<[string, string, string]>;
  private deleteStmt?: Database.Statement<[string]>;
  private deleteForUserStmt?: Database.Statement<[string]>;
  private deleteExpiredStmt?: Database.Statement<[string]>;

  constructor(private readonly storage: StorageDatabase) {}

  find(id: string): Session | undefined {
    this.findStmt ??= this.storage.connection.prepare<[string], SessionLookupRow>(
      "SELECT user_id, created_at FROM sessions WHERE id = ?"
    );
    const row = this.findStmt.get(id);
    return row ? { id, userId: row.user_id, createdAt: row.created_at } : undefined;
  }

  create(session: Session) {
    this.createStmt ??= this.storage.connection.prepare<[string, string, string]>(
      "INSERT INTO sessions (id, user_id, created_at) VALUES (?, ?, ?)"
    );
    this.createStmt.run(session.id, session.userId, session.createdAt);
  }

  delete(id: string) {
    this.deleteStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM sessions WHERE id = ?");
    this.deleteStmt.run(id);
  }

  deleteForUser(userId: string) {
    this.deleteForUserStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM sessions WHERE user_id = ?");
    return this.deleteForUserStmt.run(userId).changes;
  }

  deleteExpired(cutoffCreatedAt: string) {
    this.deleteExpiredStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM sessions WHERE created_at < ?");
    return this.deleteExpiredStmt.run(cutoffCreatedAt).changes;
  }
}
