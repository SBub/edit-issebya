import { expect, test } from "@playwright/test";
import { e2eStorageRoot, fakeStorage } from "@edit-issebya/storage";
import { createTestUser, deleteTestUser, signInLink } from "../test-support/fixtures.ts";
import { seedPipelineCache } from "../test-support/pipeline-cache.ts";
import { localSupabaseAdmin } from "../test-support/local-supabase.ts";
import { jobsOf, stepLines } from "../test-support/rows.ts";
import { claimableJobIds, runWorkerOnce } from "../test-support/worker.ts";

// Clean only (app_docs/upload.md, app_docs/pipeline.md): the owner ticks a box
// at upload and the reel is only cleaned, with nothing added.

const CLIP = new URL("../../../fixtures/footage/short-speech.mp4", import.meta.url).pathname;
const CACHE_PREFIX = `e2e-${crypto.randomUUID()}/`;

const admin = localSupabaseAdmin();
const storage = fakeStorage({
  root: e2eStorageRoot(new URL(".", import.meta.url).pathname),
  uploadUrlBase: "",
});
let owner: { id: string; email: string };
const keys: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const leftover = await claimableJobIds(admin);
  if (leftover.length > 0) {
    throw new Error(
      `claimable jobs already on the local stack (a crashed run or a connected dev worker): ${leftover.join(", ")}`,
    );
  }
  owner = await createTestUser(admin, "clean-only");
});

test.afterAll(async () => {
  for (const key of keys) await storage.delete(key);
  if (owner) await deleteTestUser(admin, owner.id);
});

async function uploadClip(page: import("@playwright/test").Page, clean: boolean): Promise<string> {
  await page.getByRole("button", { name: "Upload a reel" }).click();
  const box = page.getByLabel("Clean only: cut pauses and speed up, nothing added");
  // Unchecked by default.
  await expect(box).not.toBeChecked();
  if (clean) await box.check();
  await page.getByLabel("Clip").setInputFiles(CLIP);
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await expect(page).toHaveURL(
    /\/studio\/reels\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    { timeout: 20_000 },
  );
  return new URL(page.url()).pathname.split("/").pop()!;
}

test("a clean only upload saves the flag, runs no decide and saves version 1 without captions", async ({
  page,
  baseURL,
}) => {
  await page.goto(await signInLink(admin, owner.email, baseURL!));
  const reelId = await uploadClip(page, true);
  const { data: reel } = await admin
    .from("reels")
    .select("clean_only, source_key")
    .eq("id", reelId)
    .single();
  expect(reel!.clean_only).toBe(true);
  keys.push(reel!.source_key as string);

  keys.push(...(await seedPipelineCache(storage, CACHE_PREFIX)));
  // No AI script: a decide or hook call would fail the job.
  const worker = await runWorkerOnce({ R2_KEY_PREFIX: CACHE_PREFIX });
  expect(worker.code, worker.output).toBe(0);
  expect((await jobsOf(admin, reelId)).map((job) => job.status)).toEqual(["done"]);
  const names = (await stepLines(admin, reelId)).map((line) => line.name);
  expect(names).toContain("first_version");
  expect(names).not.toContain("decide");

  const { data: versions } = await admin
    .from("versions")
    .select("number, model, r2_key")
    .eq("reel_id", reelId);
  expect(versions).toHaveLength(1);
  expect(versions![0]).toMatchObject({ number: 1, model: null });
  const key = versions![0]!.r2_key as string;
  keys.push(key);
  const edit = JSON.parse(new TextDecoder().decode((await storage.get(key))!));
  expect(edit.tracks.captions).toEqual([]);
  expect(edit.tracks.overlays).toEqual([]);

  // The controls that change the edit are not there; the preview and Export are.
  await page.goto(`/studio/reels/${reelId}`);
  await expect(page.locator('[data-realtime="ready"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('section[aria-labelledby="versions-heading"]')).toBeVisible();
  await expect(page.getByTestId("start-over")).toHaveCount(0);
  await expect(page.getByTestId("font-pair-picker")).toHaveCount(0);
  await expect(page.getByTestId("edit-toggle")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Export" })).toBeVisible();

  // The same page with the flag off (followed live through Realtime) shows
  // them, so the absence above is the flag's doing, not the owner edit flag
  // being off (`E2E_MOCK_FLAGS` turns it on in playwright.config.ts).
  await admin.from("reels").update({ clean_only: false }).eq("id", reelId);
  await expect(page.getByTestId("edit-toggle")).toHaveCount(1, { timeout: 10_000 });
  await expect(page.getByTestId("start-over")).toHaveCount(1);
  await expect(page.getByTestId("font-pair-picker")).toHaveCount(1);
});

test("a normal upload leaves the flag off and keeps the editing controls", async ({
  page,
  baseURL,
}) => {
  await page.goto(await signInLink(admin, owner.email, baseURL!));
  const reelId = await uploadClip(page, false);
  const { data: reel } = await admin
    .from("reels")
    .select("clean_only, source_key")
    .eq("id", reelId)
    .single();
  expect(reel!.clean_only).toBe(false);
  keys.push(reel!.source_key as string);
  await expect(page.locator('[data-realtime="ready"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("start-over")).toHaveCount(1);
  await expect(page.getByTestId("font-pair-picker")).toHaveCount(1); // The queued process job is never run here: remove it, so no later spec's
  // guard on claimable jobs sees it.
  const { error } = await admin.from("jobs").delete().eq("reel_id", reelId);
  expect(error).toBeNull();
});
