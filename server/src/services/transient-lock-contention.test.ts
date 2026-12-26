import { describe, expect, it, vi } from "vitest";
import { retryRunSetupLockTimeout, retryTransientLockContention } from "./transient-lock-contention.js";

const failure = (code: string) => Object.assign(new Error("Failed query"), { cause: { code } });

describe("retryRunSetupLockTimeout", () => {
  it("repeats a lost lock wait at most twice, then throws the database error", async () => {
    const lost = failure("55P03");
    const recovered = vi.fn().mockRejectedValueOnce(lost).mockRejectedValueOnce(lost).mockResolvedValue("ok");
    await expect(retryRunSetupLockTimeout(recovered)).resolves.toBe("ok");
    expect(recovered).toHaveBeenCalledTimes(3);
    const held = vi.fn().mockRejectedValue(lost);
    await expect(retryRunSetupLockTimeout(held)).rejects.toBe(lost);
    expect(held).toHaveBeenCalledTimes(3);
  });

  it.each(["40001", "40P01", "23505"])("leaves %s to its own handling", async code => {
    const write = vi.fn().mockRejectedValue(failure(code));
    await expect(retryRunSetupLockTimeout(write)).rejects.toMatchObject({ cause: { code } });
    expect(write).toHaveBeenCalledOnce();
  });

  it("never repeats once the work was handed over", async () => {
    const write = vi.fn().mockRejectedValue(failure("55P03"));
    await expect(retryRunSetupLockTimeout(write, () => false)).rejects.toMatchObject({ cause: { code: "55P03" } });
    expect(write).toHaveBeenCalledOnce();
  });
});

it("keeps the existing codes for retryTransientLockContention", async () => {
  const write = vi.fn().mockRejectedValueOnce(failure("40001")).mockRejectedValueOnce(failure("40P01")).mockResolvedValue("ok");
  await expect(retryTransientLockContention(write)).resolves.toBe("ok");
});
