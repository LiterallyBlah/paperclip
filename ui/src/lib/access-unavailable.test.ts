import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { isCachedCopyDenied, trackAccessDenials } from "./access-unavailable";

const key = ["issues", "interactions", "task-1"] as const;
const denied = () => Object.assign(new Error("Not found"), { status: 404 });

describe("isCachedCopyDenied", () => {
  it("records a denial from a read made with no card mounted, until a full authorised read", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    trackAccessDenials(client);
    client.setQueryData(key, [{ id: "a" }, { id: "b" }]);
    await expect(client.fetchQuery({ queryKey: key, queryFn: async () => { throw denied(); }, staleTime: 0 })).rejects.toThrow();
    expect(isCachedCopyDenied(client, key, null)).toBe(true);
    // A partial write (one resolved interaction) is not an authorised read.
    client.setQueryData(key, [{ id: "a", status: "answered" }, { id: "b" }]);
    expect(isCachedCopyDenied(client, key, null)).toBe(true);
    // A transient failure does not lift the denial either.
    await expect(client.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error("offline"); }, staleTime: 0 })).rejects.toThrow();
    expect(isCachedCopyDenied(client, key, new Error("offline"))).toBe(true);
    await client.fetchQuery({ queryKey: key, queryFn: async () => [{ id: "b" }], staleTime: 0 });
    expect(isCachedCopyDenied(client, key, null)).toBe(false);
  });

  it("hides on a denial error even before tracking starts", () => {
    const client = new QueryClient();
    expect(isCachedCopyDenied(client, key, denied())).toBe(true);
    expect(isCachedCopyDenied(client, key, new Error("offline"))).toBe(false);
  });
});
