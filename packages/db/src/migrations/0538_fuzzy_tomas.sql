CREATE INDEX CONCURRENTLY IF NOT EXISTS "tool_access_audit_gateway_token_idx" ON "tool_access_audit_events" USING btree ("gateway_token_id") WHERE "tool_access_audit_events"."gateway_token_id" is not null;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tool_call_events_gateway_token_idx" ON "tool_call_events" USING btree ("gateway_token_id") WHERE "tool_call_events"."gateway_token_id" is not null;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tool_gateway_sessions_gateway_token_idx" ON "tool_gateway_sessions" USING btree ("gateway_token_id") WHERE "tool_gateway_sessions"."gateway_token_id" is not null;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tool_invocations_gateway_token_idx" ON "tool_invocations" USING btree ("gateway_token_id") WHERE "tool_invocations"."gateway_token_id" is not null;
