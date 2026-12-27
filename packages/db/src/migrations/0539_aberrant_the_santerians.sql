-- paperclip:migration-compat online_compatible: adds three boolean columns with constant default false, keeps them equal to the JSON flags they copy with BEFORE triggers (so an older server's writes stay correct), backfills in bounded committed batches, and builds every index CONCURRENTLY before dropping the one it replaces. Every statement is idempotent because this file runs outside a transaction.
ALTER TABLE "heartbeat_runs"
  ADD COLUMN IF NOT EXISTS "accounting_late_receipt_pending" boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS "accounting_receipt_lost" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_workspaces" ADD COLUMN IF NOT EXISTS "remote_workspace_dirty" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_heartbeat_run_accounting_flags() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.accounting_late_receipt_pending := coalesce(NEW.usage_json->>'accountingLateReceiptPending' = 'true', false);
  NEW.accounting_receipt_lost := coalesce(NEW.usage_json->>'accountingReceiptUnavailable' = 'true', false)
    OR coalesce(NEW.usage_json->>'accountingClosureTimedOut' = 'true', false)
    OR coalesce(NEW.usage_json->>'accountingCaptureFailed' = 'true', false)
    OR coalesce(NEW.usage_json->'pricingProvenance'->>'evidence' LIKE '%lost on restore%', false);
  RETURN NEW;
END $$;--> statement-breakpoint
DO $$ BEGIN
  DROP TRIGGER IF EXISTS heartbeat_runs_set_accounting_flags ON heartbeat_runs;
  CREATE TRIGGER heartbeat_runs_set_accounting_flags
    BEFORE INSERT OR UPDATE OF usage_json, accounting_late_receipt_pending, accounting_receipt_lost
    ON heartbeat_runs FOR EACH ROW EXECUTE FUNCTION set_heartbeat_run_accounting_flags();
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_execution_workspace_remote_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.remote_workspace_dirty := coalesce(NEW.metadata->'remoteWorkspace'->>'dirty' = 'true', false);
  RETURN NEW;
END $$;--> statement-breakpoint
DO $$ BEGIN
  DROP TRIGGER IF EXISTS execution_workspaces_set_remote_dirty ON execution_workspaces;
  CREATE TRIGGER execution_workspaces_set_remote_dirty
    BEFORE INSERT OR UPDATE OF metadata, remote_workspace_dirty
    ON execution_workspaces FOR EACH ROW EXECUTE FUNCTION set_execution_workspace_remote_dirty();
END $$;--> statement-breakpoint
-- The partial indexes of 0537 name exactly the runs to change, so no other
-- run's usage_json is read. They are dropped only after this block has
-- finished, so a retry that no longer finds them has nothing left to do. The
-- update sets a flag column to itself: the trigger computes the real value from
-- the row as it is when the update locks it.
DO $$
DECLARE
  run_ids uuid[];
  first_index int := 1;
BEGIN
  IF to_regclass('heartbeat_runs_company_late_receipt_pending_idx') IS NULL
    OR to_regclass('heartbeat_runs_company_lost_receipt_idx') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL enable_seqscan = off;
  SELECT ARRAY(
    SELECT id FROM heartbeat_runs WHERE (usage_json->>'accountingLateReceiptPending') = 'true'
    UNION
    SELECT id FROM heartbeat_runs WHERE (usage_json->>'accountingReceiptUnavailable') = 'true'
      or (usage_json->>'accountingClosureTimedOut') = 'true'
      or (usage_json->>'accountingCaptureFailed') = 'true'
      or (usage_json->'pricingProvenance'->>'evidence') like '%lost on restore%'
  ) INTO run_ids;
  COMMIT;
  WHILE first_index <= cardinality(run_ids) LOOP
    UPDATE heartbeat_runs SET accounting_late_receipt_pending = accounting_late_receipt_pending
      WHERE id = ANY(run_ids[first_index:first_index + 499]);
    first_index := first_index + 500;
    COMMIT;
  END LOOP;
END $$;--> statement-breakpoint
DO $$
DECLARE
  cursor_id uuid := '00000000-0000-0000-0000-000000000000';
  batch_ids uuid[];
BEGIN
  LOOP
    SELECT ARRAY(SELECT id FROM execution_workspaces WHERE id > cursor_id ORDER BY id LIMIT 500) INTO batch_ids;
    EXIT WHEN coalesce(cardinality(batch_ids), 0) = 0;
    UPDATE execution_workspaces SET remote_workspace_dirty = remote_workspace_dirty
      WHERE id = ANY(batch_ids) AND NOT remote_workspace_dirty AND metadata->'remoteWorkspace'->>'dirty' = 'true';
    cursor_id := batch_ids[cardinality(batch_ids)];
    COMMIT;
  END LOOP;
END $$;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "execution_workspaces_remote_dirty_idx" ON "execution_workspaces" USING btree ("id") WHERE "execution_workspaces"."remote_workspace_dirty" = true;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_company_late_receipt_flag_idx" ON "heartbeat_runs" USING btree ("company_id","agent_id") WHERE "heartbeat_runs"."accounting_late_receipt_pending" = true;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_company_receipt_lost_flag_idx" ON "heartbeat_runs" USING btree ("company_id","id") WHERE "heartbeat_runs"."accounting_receipt_lost" = true;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "cost_events_company_project_occurred_cost_idx" ON "cost_events" USING btree ("company_id","project_id","occurred_at","cost_cents");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "cost_events_company_occurred_cost_idx" ON "cost_events" USING btree ("company_id","occurred_at","cost_cents");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "cost_events_company_agent_occurred_cost_idx" ON "cost_events" USING btree ("company_id","agent_id","occurred_at","cost_cents");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "heartbeat_runs_company_late_receipt_pending_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "heartbeat_runs_company_lost_receipt_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "cost_events_company_project_occurred_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "cost_events_company_occurred_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "cost_events_company_agent_occurred_idx";
