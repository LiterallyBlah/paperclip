CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_company_cost_pending_idx" ON "heartbeat_runs" USING btree ("company_id","agent_id") WHERE "heartbeat_runs"."cost_accounting_pending" = true;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_company_late_receipt_pending_idx" ON "heartbeat_runs" USING btree ("company_id","agent_id") WHERE ("heartbeat_runs"."usage_json"->>'accountingLateReceiptPending') = 'true';
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_company_lost_receipt_idx" ON "heartbeat_runs" USING btree ("company_id","id") WHERE ("heartbeat_runs"."usage_json"->>'accountingReceiptUnavailable') = 'true'
        or ("heartbeat_runs"."usage_json"->>'accountingClosureTimedOut') = 'true'
        or ("heartbeat_runs"."usage_json"->>'accountingCaptureFailed') = 'true'
        or ("heartbeat_runs"."usage_json"->'pricingProvenance'->>'evidence') like '%lost on restore%';
