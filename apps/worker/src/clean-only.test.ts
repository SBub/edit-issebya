import { describe, expect, it, vi } from "vitest";
import { finishProcess, guardCleanOnly, readCleanOnly } from "./clean-only.ts";
import type { KindRunners } from "./job-kinds.ts";

function client(result: { data: unknown; error: unknown }) {
  const seen: string[] = [];
  const builder = {
    select(columns: string) {
      seen.push(columns);
      return builder;
    },
    eq: () => builder,
    maybeSingle: async () => result,
  };
  return { db: { from: () => builder } as never, seen };
}

describe("readCleanOnly", () => {
  it("reads the flag", async () => {
    const { db, seen } = client({ data: { clean_only: true }, error: null });
    expect(await readCleanOnly(db, "r1")).toBe(true);
    expect(seen).toEqual(["clean_only"]);
    expect(await readCleanOnly(client({ data: { clean_only: false }, error: null }).db, "r1")).toBe(
      false,
    );
  });

  it("throws when the read fails, so the job fails and retries", async () => {
    await expect(
      readCleanOnly(client({ data: null, error: { message: "down" } }).db, "r1"),
    ).rejects.toThrow("clean only flag not read: down");
  });

  it("is false when the reel row is gone", async () => {
    expect(await readCleanOnly(client({ data: null, error: null }).db, "r1")).toBe(false);
  });
});

describe("finishProcess", () => {
  it("a clean only reel saves version 1 without captions and never decides", async () => {
    const firstVersion = vi.fn(async () => undefined);
    const decide = vi.fn(async () => undefined);
    await finishProcess({ cleanOnly: true, firstVersion, decide });
    expect(firstVersion).toHaveBeenCalledExactlyOnceWith(false);
    expect(decide).not.toHaveBeenCalled();
  });

  it("a normal reel saves version 1 with captions, then decides", async () => {
    const order: string[] = [];
    await finishProcess({
      cleanOnly: false,
      firstVersion: async (captions) => void order.push(`first:${captions}`),
      decide: async () => void order.push("decide"),
    });
    expect(order).toEqual(["first:true", "decide"]);
  });
});

describe("guardCleanOnly", () => {
  function runners() {
    return {
      process: vi.fn(async () => undefined),
      restore: vi.fn(async () => undefined),
      render: vi.fn(async () => undefined),
      describe_photo: vi.fn(async () => undefined),
      start_over: vi.fn(async () => undefined),
      relayout: vi.fn(async () => undefined),
      owner_edit: vi.fn(async () => undefined),
    };
  }

  it("leaves a normal reel's runners as they are", () => {
    const own = runners();
    expect(guardCleanOnly(own as unknown as KindRunners, false)).toBe(own);
  });

  it("makes Start over, relayout and owner edit no-ops on a clean only reel", async () => {
    const own = runners();
    const log = vi.fn();
    const guarded = guardCleanOnly(own as unknown as KindRunners, true, log);
    await guarded.start_over();
    await guarded.relayout("classic");
    await guarded.owner_edit({} as never);
    expect(own.start_over).not.toHaveBeenCalled();
    expect(own.relayout).not.toHaveBeenCalled();
    expect(own.owner_edit).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(3);
    await guarded.render("v1");
    await guarded.restore("v1");
    expect(own.render).toHaveBeenCalledOnce();
    expect(own.restore).toHaveBeenCalledOnce();
  });
});
