import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261201090000_session_handoff_recovery_settlement",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`CREATE TABLE IF NOT EXISTS session_handoff_recovery_settlement (
        request_id text PRIMARY KEY,
        session_id text NOT NULL,
        recovery_request_id text NOT NULL,
        request_data text NOT NULL,
        audit_data text NOT NULL,
        response_data text NOT NULL,
        time_created integer NOT NULL,
        FOREIGN KEY (recovery_request_id) REFERENCES session_handoff_request(request_id))`)
      yield* tx.run(`CREATE INDEX IF NOT EXISTS session_handoff_recovery_settlement_action_idx
        ON session_handoff_recovery_settlement(session_id,recovery_request_id,time_created)`)
      for (const operation of ["UPDATE", "DELETE"])
        yield* tx.run(`CREATE TRIGGER IF NOT EXISTS session_handoff_recovery_settlement_retain_${operation.toLowerCase()}
          BEFORE ${operation} ON session_handoff_recovery_settlement
          BEGIN SELECT RAISE(ABORT,'immutable handoff recovery settlement'); END`)
      yield* tx.run(`CREATE TRIGGER IF NOT EXISTS session_handoff_recovery_settlement_append
        BEFORE INSERT ON session_handoff_recovery_settlement
        WHEN EXISTS (SELECT 1 FROM session_handoff_recovery_settlement WHERE request_id=NEW.request_id)
        BEGIN SELECT RAISE(ABORT,'duplicate handoff recovery settlement'); END`)
      yield* tx.run(`CREATE TRIGGER IF NOT EXISTS session_handoff_recovery_settlement_authority
        BEFORE UPDATE OF state ON session_handoff_recovery_queue_block
        WHEN NOT ((OLD.state='owned' AND NEW.state IN ('invalidated','restored','settling'))
          OR (OLD.state='settling' AND NEW.state='restored'))
        BEGIN SELECT RAISE(ABORT,'invalid recovery settlement authority transition'); END`)
    })
  },
} satisfies DatabaseMigration.Migration
