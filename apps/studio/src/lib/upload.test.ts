import { describe, expect, it } from "vitest";
import { isStorageKey } from "@edit-issebya/storage";
import { acceptsFile } from "./file-drop";
import {
  CLIP_ACCEPT,
  CLIP_LIMITS,
  MAX_UPLOAD_BYTES,
  PART_SIZE_BYTES,
  parseUploadRequest,
  partCount,
  reelIdOfKey,
  sourceExtension,
  sourceKey,
} from "./upload";

const REEL = "0b9f6c1e-3c1d-4c8e-9a51-2f4d7b6e8a10";

// The same pattern the reels insert policy checks (20261031174750_job_queue.sql).
function policyAccepts(key: string, id: string): boolean {
  // eslint-disable-next-line security/detect-non-literal-regexp -- mirrors the policy, id is a fixed uuid
  return new RegExp(`^[a-z0-9/_-]*reels/${id}/source/original\\.[a-z0-9]{1,8}$`).test(key);
}

describe("sourceExtension", () => {
  it("accepts the supported video extensions, any case", () => {
    expect(sourceExtension("a.mp4")).toBe("mp4");
    expect(sourceExtension("A.MOV")).toBe("mov");
    expect(sourceExtension("clip.final.m4v")).toBe("m4v");
    expect(sourceExtension("x.webm")).toBe("webm");
  });

  it("refuses anything else", () => {
    expect(sourceExtension("a.avi")).toBeNull();
    expect(sourceExtension("mp4")).toBeNull();
    expect(sourceExtension("a.")).toBeNull();
  });
});

describe("CLIP_ACCEPT", () => {
  it("offers every extension the upload accepts, whatever type the browser reports", () => {
    for (const name of ["a.mp4", "A.MOV", "b.m4v", "c.webm"]) {
      expect(acceptsFile(CLIP_ACCEPT, { name, type: "" })).toBe(true);
      expect(sourceExtension(name)).not.toBeNull();
    }
    expect(acceptsFile(CLIP_ACCEPT, { name: "clip", type: "video/quicktime" })).toBe(true);
  });

  it("refuses a photo or another video format", () => {
    expect(acceptsFile(CLIP_ACCEPT, { name: "a.jpg", type: "image/jpeg" })).toBe(false);
    expect(acceptsFile(CLIP_ACCEPT, { name: "a.avi", type: "video/x-msvideo" })).toBe(false);
  });

  it("states the size limit the upload enforces", () => {
    expect(CLIP_LIMITS).toContain(`${MAX_UPLOAD_BYTES / 1024 ** 3} GB`);
  });
});

describe("sourceKey", () => {
  it("satisfies the insert policy and the storage key rule", () => {
    for (const prefix of ["", "dev/", "prod/a_b/"]) {
      const key = sourceKey(prefix, REEL, "mp4");
      expect(key).toBe(`${prefix}reels/${REEL}/source/original.mp4`);
      expect(policyAccepts(key, REEL)).toBe(true);
      expect(isStorageKey(key)).toBe(true);
    }
  });

  it("never matches another reel's id", () => {
    const other = "1b9f6c1e-3c1d-4c8e-9a51-2f4d7b6e8a10";
    expect(policyAccepts(sourceKey("dev/", other, "mp4"), REEL)).toBe(false);
  });
});

describe("parseUploadRequest", () => {
  const ok = { name: " clip.mp4 ", bytes: 1000, type: "video/mp4" };

  it("accepts a supported clip", () => {
    expect(parseUploadRequest(ok)).toEqual({
      ok: true,
      value: { name: "clip.mp4", bytes: 1000, type: "video/mp4", ext: "mp4", cleanOnly: false },
    });
    expect(parseUploadRequest({ ...ok, type: "" }).ok).toBe(true);
    expect(parseUploadRequest({ ...ok, bytes: MAX_UPLOAD_BYTES }).ok).toBe(true);
  });

  it("refuses size, type, name and extension problems", () => {
    expect(parseUploadRequest({ ...ok, bytes: 0 })).toEqual({ ok: false, reason: "empty" });
    expect(parseUploadRequest({ ...ok, bytes: 1.5 })).toEqual({ ok: false, reason: "empty" });
    expect(parseUploadRequest({ ...ok, bytes: MAX_UPLOAD_BYTES + 1 })).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(parseUploadRequest({ ...ok, type: "image/png" })).toEqual({
      ok: false,
      reason: "type",
    });
    expect(parseUploadRequest({ ...ok, name: "  " })).toEqual({ ok: false, reason: "name" });
    expect(parseUploadRequest({ ...ok, name: `${"a".repeat(197)}.mp4` })).toEqual({
      ok: false,
      reason: "name",
    });
    expect(parseUploadRequest({ ...ok, name: "clip.avi" })).toEqual({
      ok: false,
      reason: "extension",
    });
  });
});

describe("the size bound", () => {
  const ok = { name: "clip.mp4", type: "video/mp4" };

  it("accepts 1 GiB and 5 GiB, and refuses one byte more", () => {
    expect(parseUploadRequest({ ...ok, bytes: 1024 ** 3 }).ok).toBe(true);
    expect(parseUploadRequest({ ...ok, bytes: 5 * 1024 ** 3 }).ok).toBe(true);
    expect(parseUploadRequest({ ...ok, bytes: 5 * 1024 ** 3 + 1 })).toEqual({
      ok: false,
      reason: "too-large",
    });
  });
});

describe("partCount", () => {
  it("counts 10 MiB parts, the last one shorter", () => {
    expect(PART_SIZE_BYTES).toBe(10 * 1024 * 1024);
    expect(partCount(35 * 1024 * 1024)).toBe(4);
    expect(partCount(10 * 1024 * 1024)).toBe(1);
    expect(partCount(10 * 1024 * 1024 + 1)).toBe(2);
    // 5 GiB stays far below S3's 10,000 parts.
    expect(partCount(MAX_UPLOAD_BYTES)).toBe(512);
  });
});

describe("reelIdOfKey", () => {
  it("finds the reel id in a source key, with or without a prefix", () => {
    expect(reelIdOfKey(sourceKey("dev/", REEL, "mp4"))).toBe(REEL);
    expect(reelIdOfKey(sourceKey("", REEL, "mov"))).toBe(REEL);
  });

  it("is null for anything else", () => {
    expect(reelIdOfKey(`dev/reels/${REEL}/versions/v.json`)).toBeNull();
    expect(reelIdOfKey("dev/reels/not-a-uuid/source/original.mp4")).toBeNull();
  });
});

describe("parseUploadRequest cleanOnly", () => {
  const base = { name: "a.mp4", bytes: 10, type: "video/mp4" };

  it("is false when missing", () => {
    expect(parseUploadRequest(base)).toMatchObject({ ok: true, value: { cleanOnly: false } });
  });

  it("accepts a boolean", () => {
    expect(parseUploadRequest({ ...base, cleanOnly: true })).toMatchObject({
      ok: true,
      value: { cleanOnly: true },
    });
    expect(parseUploadRequest({ ...base, cleanOnly: false })).toMatchObject({
      ok: true,
      value: { cleanOnly: false },
    });
  });

  it("refuses anything else", () => {
    for (const cleanOnly of ["true", 1, null, {}]) {
      expect(parseUploadRequest({ ...base, cleanOnly })).toEqual({
        ok: false,
        reason: "clean-only",
      });
    }
  });
});
