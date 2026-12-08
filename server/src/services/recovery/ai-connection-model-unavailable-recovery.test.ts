// Fork overlay test (#105(b), BLA-6474 line): a model override the AI connection
// pool cannot serve fails loudly and is never retried. Moved here from
// provider-failure-classification.test.ts and stranded-notice.test.ts, which
// upstream pruned in #22831 (v2026.1207.0).
import { describe, expect, it } from "vitest";
import { classifyAdapterFailureForRecovery, classifyContinuationFailure } from "./service.js";
import { isConfigurationIncompleteFailedRun } from "../../modules/wake-queue/domain/values.js";
import { buildConfigurationIncompleteRecoveryNoticeSeed } from "./stranded-notice.js";

describe("ai_connection_model_unavailable recovery", () => {
  it("never retries a run whose model override the AI connection pool cannot serve", () => {
    const run = { errorCode: "ai_connection_model_unavailable", error: "Requested model \"claude-unknown-9\" is unavailable", resultJson: null };
    expect(classifyAdapterFailureForRecovery(run)).toEqual({ kind: "configuration_incomplete" });
    expect(classifyContinuationFailure(run as never)).toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
    expect(isConfigurationIncompleteFailedRun(run)).toBe(true);
  });

  it("names the requested model when a pool cannot serve the task's model override", () => {
    const seed = buildConfigurationIncompleteRecoveryNoticeSeed({ reason: "ai_connection_model_unavailable", requestedModel: "claude-unknown-9" });
    expect(seed.title).toBe("Requested model unavailable");
    expect(seed.tone).toBe("danger");
    expect(seed.body).toContain("`claude-unknown-9`");
    expect(seed.body).toContain("did not fall back");
  });
});
