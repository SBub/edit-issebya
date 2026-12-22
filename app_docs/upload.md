# Upload

**Specifications:**

- specs/issue-36-adw-849f9390-sdlc_planner-resumable-multipart-footage-upload.md

## Overview

Footage goes from the browser straight to R2 as a multipart upload in 10 MiB parts
(`PART_SIZE_BYTES`), up to 5 GiB (`MAX_UPLOAD_BYTES`, a product bound, not an R2 limit: 10 MiB parts
allow 10,000 parts). An interrupted upload resumes after a reload from the parts storage already
holds, and the owner can cancel one while it runs. The studio's server never sees the file's bytes:
it only creates, signs, lists, completes and aborts.

## How it works

### Browser

- `apps/studio/src/lib/uploader.ts`: `createUploader` builds a headless `@uppy/core` 6.3.0 with
  `@uppy/aws-s3` 6.3.0 (no Uppy UI; `UploadForm.tsx` draws its own progress bar). It is created per
  upload inside the component, never at module load, and closed when the form goes away. A
  finished upload reports 100 before the page goes to the reel, because Uppy's total progress is
  throttled (500 ms, trailing) and its own 100 can arrive after `upload()` resolves.
- The plugin runs in `companionEndpoint` mode pointed at `UPLOAD_ENDPOINT` (`/studio/api/uploads`,
  `apps/studio/src/lib/upload.ts`), with `shouldUseMultipart: true`, a fixed `getChunkSize`
  (`PART_SIZE_BYTES`: R2 requires every part but the last to be the same size), `allowedMetaFields:
["bytes", "cleanOnly"]` (the create request carries the file's size and the Clean only choice as
  the string `"true"` or `"false"`) and `limit: 1`.
- Parts go one at a time, each `PUT` straight to its own signed storage URL. A failed part request
  (a network error or a 5xx) is retried on its own by Uppy's built-in policy, three retries with
  backoff, and only that part is sent again.
- `start` resolves to `finished` (with the reel id read from the completed key), `cancelled` or
  `failed`. `cancel` calls Uppy's `cancelAll`, which sends the abort request.

### Upload dialog

The **+** on the reels list opens `UploadDialog.tsx`, a native `<dialog>` with `UploadForm.tsx`
(owner, 2026-11-03):

- **Close** is the photo dialog's cross (`apps/studio/src/components/CloseButton.tsx`, used by both
  dialogs): a plain X inline SVG (`aria-hidden`) in `text-ink`, no background or shape, an opacity
  fade on hover, a 40x40 tap target, `aria-label` and `title` `Close`, at the top right of the
  header. Escape and the backdrop close the dialog too.
- The clip is chosen in a drop zone (`data-testid="upload-drop"`): a `<label>` for the input, a
  large square area with a 2px dashed `border-line` on black (`bg-surface`), an upload icon, the
  prompt (`upload-prompt`) "Drop a video here or click to choose" ("Tap to choose a video" on a
  coarse pointer, a phone, which never drags files) and a muted line with `CLIP_LIMITS` ("MP4, MOV,
  M4V or WebM, up to 5 GB"). The accept list is `CLIP_ACCEPT` in `apps/studio/src/lib/upload.ts`.
  The native `<input type="file" id="clip">` stays inside the zone, visually hidden (`sr-only`)
  and named `Clip` (`aria-label`): a click or tap anywhere in the zone opens the picker through
  the label, and Enter or Space on the focused input does too; its focus ring is drawn on the zone
  (`has-[input:focus-visible]`).
- A drop goes through `useFileDrop` (`FileDrop.tsx`) and `decideDrop` (`file-drop.ts`) with
  `CLIP_ACCEPT`, as the photo library's does, but it only chooses the clip (the Upload button still
  starts it). While a file is dragged over it the zone is `data-drop="over"`: the dashed border and
  the prompt turn accent ("Drop to choose this video") on `bg-raised`, the adapted form of
  `DROP_ZONE_OVER` (the zone already has a dashed border, so it colours that instead of adding an
  outline). A non-video says the existing "Pick an MP4, MOV, M4V or WebM clip up to 5 GB", more
  than one file says `TOO_MANY_FILES` ("One file at a time, for now"), both in `upload-status`;
  a drop while uploading is ignored. Choosing a clip clears either message.
- Once a clip is chosen (picked or dropped) the zone shows its name (`upload-chosen`) and size
  (`formatBytes`) with "Choose another"; a click anywhere in the zone picks another, and a
  cancelled picker keeps the chosen clip. The white **Upload** button, the progress bar, Cancel
  and the messages work as before; the form uploads the chosen clip.

The zone is square: the corner rule (`app_docs/studio-reel-layout.md`, Corner radius) leaves only
the six listed elements and track items rounded.

### Design change from the spec

The spec planned three server actions plus one parts route, four parallel parts and custom retry
delays. `@uppy/aws-s3` in Companion mode speaks a fixed HTTP protocol, so the studio implements that
protocol itself as route handlers (no Companion server), and parts are sent sequentially with Uppy's
default retries. The routes under `apps/studio/src/app/api/uploads/s3/multipart/`, JSON only:

- `POST` (create): validates name, size, `video/` type and extension (`mp4`, `mov`, `m4v`, `webm`)
  through `parseUploadRequest` in `upload.ts`, creates the multipart upload, inserts the `uploading`
  reel with `source_key` and `source_upload_id` through the user's own client (aborting the upload
  if the insert fails) and answers the key and upload id.
- `GET [uploadId]`: lists the parts storage already holds (the `key` query parameter Uppy sends is
  ignored).
- `DELETE [uploadId]` (abort): storage drops the parts, then `fail_upload` marks the reel `failed`.
- `GET [uploadId]/[partNumber]`: signs one part URL (`PART_URL_SECONDS`, 900 seconds) for the reel
  row's key.
- `POST [uploadId]/complete`: assembles the object, then calls `finish_upload` with the size
  storage reports.

The logic lives in `apps/studio/src/lib/upload-server.ts`; `apps/studio/src/lib/upload-routes.ts`
is the shared request and response glue (per-request dependencies, JSON body only when the content
type is `application/json`, `Cache-Control: no-store` answers).

### Ownership

Every route reads the session. After create, the reel is looked up by `source_upload_id` through
the user's own client, so RLS returns only the caller's reel; the key and upload id come from that
row, never from the browser. Another user's reel and a missing one get the same `404 not-found`; a
signed-out caller gets `401`. Sign, list and abort need the reel still `uploading`.

### Database

`supabase/migrations/20261101212954_multipart_upload.sql`:

- `reels.source_upload_id`: checked format (`^[A-Za-z0-9._~-]+$`, at most 1024 characters), unique
  where set, insertable by `authenticated` under the existing uploading-only insert policy.
- `finish_upload(p_reel_id, p_bytes)` is idempotent: the owner's `uploading` reel becomes
  `uploaded` with its size and one `process` job is queued; a second call (a retried complete)
  returns that same job and inserts nothing. The row lock queues two concurrent calls. A `failed`
  reel, another owner's reel and a call without a user fail the same way.
- `fail_upload(p_reel_id)` marks the caller's `uploading` reel `failed` (already `failed` is a
  no-op). The reel stays as `failed`, since `authenticated` has no delete on `reels`.
- Both are `security definer`, executable by `authenticated` only. The size `finish_upload` records
  comes from storage (`head` after assembling), never from the browser.
- `supabase/migrations/20261101233625_storage_records.sql` replaced `finish_upload`: in the same
  transaction it also records the raw footage's `source` row in `stored_files` (step `upload`, the
  size from storage), once; a repeated call records nothing more. See `app_docs/storage.md`.

### Clean only

`UploadForm.tsx` has a checkbox, "Clean only: cut pauses and speed up, nothing added", unchecked by
default and disabled while uploading (`data-testid="upload-clean-only"`). The create route turns the
uploader's metadata into a boolean `cleanOnly`; `parseUploadRequest` accepts a boolean (missing is
`false`, anything else is refused with `clean-only`) and `createUpload` writes `reels.clean_only`.
`supabase/migrations/*_reels_clean_only.sql` adds `clean_only boolean not null default false` and
grants `authenticated` insert on that column only: the flag is fixed at upload and no update grant
exists. A resumed upload keeps the flag of the reel it resumes; the checkbox is not read again. What
a clean only reel is and does: `app_docs/pipeline.md`, "Clean only".

### Resume

`apps/studio/src/lib/upload-resume.ts` keeps one record in `localStorage` (`studio_upload_resume`:
reel id, key, upload id, file name, size, last modified), written as soon as the multipart upload
exists; a malformed record reads as none and is cleared. After a reload the form says "An upload of
`<name>` was interrupted. Pick the same file to resume". When the picked file matches
(`matchesResume`: same name, size and modified time), Uppy is given `{ key, uploadId }`, lists the
stored parts and sends only the missing ones. Any other file starts a fresh upload. The record is
cleared on finish and on cancel, and also when a resumed attempt fails (the upload finished
elsewhere or was cancelled), so the next attempt starts over ("Pick the file again to start
over"). Deleting a reel (`DeleteReelButton`) clears the record when it names that reel: this tab
through `clearResumeFor` and the `RESUME_CHANGED` window event, which the upload form also listens
to (the storage event skips the tab that wrote it). A resumed attempt whose routes answer
`404 not-found` (the reel is gone or no longer uploading, `resumeIsGone`) clears the record and
starts the same file fresh at once, with no message and no exception captured. The bytes are never
kept: a browser cannot read a picked file after a reload.

### Storage

- `packages/storage/src/storage.ts`: the `Storage` interface's multipart methods
  `createMultipartUpload`, `signUploadPart`, `listUploadParts`, `completeMultipartUpload` (answers
  `"missing"` when the upload is gone; complete then checks whether the object already exists, a
  lost earlier answer) and `abortMultipartUpload`, with `isUploadId`, `isPartNumber` and
  `MAX_PART_NUMBER` (10000). The single-object `signUpload` is gone.
- The R2 implementation uses the S3 multipart commands.
- The fake (`packages/storage/src/fake.ts`) keeps an unfinished upload under
  `<root>/.multipart/<uploadId>/` (`meta.json` with its key, one `<n>.part` per part), checks each
  part's ETag and assembles the object on complete. That folder is invisible to `list()`.

### Mock route

Under `E2E_MOCK_STORAGE=true` (exactly) the studio's fake signs part URLs to
`http://localhost:$STUDIO_PORT/studio/api/e2e-storage-mock/<key>?uploadId=..&partNumber=n`
(`mockPartUrlBase` in `apps/studio/src/lib/storage.ts`, port 3001 without `STUDIO_PORT`): the
studio's own origin, so a part goes cross-origin and never through the landing page's forwarding,
as a part goes to R2 in production. Do not sign part URLs to the landing page's origin: the dev
forwarding proxy now and then leaves its reused connection to the studio unusable after a 10 MiB
body, and the next upload request on it (a sign or the complete) is answered 400, which Uppy does
not retry. Download links (`signDownload`) stay same-origin paths. That route's `PUT` accepts
upload parts only (answering the part's quoted MD5 as its `ETag`, exposed to the browser, as R2
does) and there is no single-object `PUT`; the `PUT` and its `OPTIONS` preflight answer CORS for
any origin (Uppy sends no credentials), as the bucket's CORS policy does. Every method answers 404
unless the flag is exactly `"true"`. The
route is left out of the `apps/studio/src/proxy.ts` matcher because proxy buffers a body only up to
10 MB and a part is 10 MiB.

### Event

`studio_footage_uploaded` (`reel_id`, `app`) fires once, after complete succeeds, from
`UploadForm.tsx`; never after a cancel (`app_docs/measurement.md`).

## Owner steps

Not done by the pipeline and not verified by it, any more than real network drops are:

1. R2 bucket CORS allowing `PUT` from the studio origins, with `ETag` in `ExposeHeaders`. Listing
   and completing go through the studio's routes, so the browser only PUTs to R2. Without the
   exposed `ETag` Uppy cannot read a part's ETag and every complete fails.
2. A lifecycle rule aborting incomplete multipart uploads after 3 days, for each key prefix in use.

## Testing

- Unit (`yarn test`): `packages/storage/src/r2.test.ts` and `fake.test.ts` (the multipart cases),
  `apps/studio/src/lib/upload-server.test.ts`, `upload-resume.test.ts`, `upload.test.ts`, and
  `apps/studio/src/app/api/e2e-storage-mock/[...key]/route.test.ts` (the part `PUT`).
- DB (`yarn turbo run test:db --filter=./apps/studio`): `apps/studio/db-tests/rls.test.ts` covers
  `finish_upload` (one job, idempotent repeat, refused for another owner, no user or a bad size),
  `fail_upload`, `source_upload_id` (owner-only read, malformed or reused value refused) and
  `clean_only` (owner insert, default false, never updated).
- Unit: `upload.test.ts` also checks that `CLIP_ACCEPT` offers every accepted extension and that
  `CLIP_LIMITS` states `MAX_UPLOAD_BYTES`.
- E2E: `apps/studio/e2e/reels.spec.ts` checks the dialog: the drop zone (dashed, black, square)
  with its prompt and limits line, the over state on a drag, a dropped non-video and a drop of two
  files refused with their messages, a dropped clip's name and size in the zone, and the Close
  cross (by role and name, no text, `title`, an `aria-hidden` SVG). `upload.spec.ts`,
  `multipart-upload.spec.ts` and `footage-refusal.spec.ts` pick through `setInputFiles` on the
  hidden input labelled `Clip` and check the chosen name in the zone.
- E2E: `apps/studio/e2e/clean-only.spec.ts`: the checkbox is unchecked by default; a clean only
  upload stores `clean_only`, the worker runs no `decide` step and saves version 1 with empty
  captions and overlays, and the reel page has no Start over, font pair picker or Edit; a normal
  upload stores `false` and keeps them. `upload.test.ts` and `upload-server.test.ts` cover
  `cleanOnly`.
- E2E: `apps/studio/e2e/multipart-upload.spec.ts`, five tests through the mock route: a 35 MiB clip
  goes up in four 10 MiB parts with a progress bar; one failed part is sent again alone and the
  upload completes; after a reload the same file sends only the missing parts; another user and a
  signed-out caller cannot sign, list, complete or abort; cancel leaves the reel `failed` with no
  parts and no job. A reel an earlier test left `uploading` is skipped when a test picks its own
  uploading reel.
- E2E, the same spec, two tests with their own user: a reel interrupted at part 3 is deleted from
  the list (the record is gone at once), and the same file then uploads with no failure; the same
  interruption with the reel set to `failed` (the resume answers `404 not-found`) starts the file
  fresh with no message and no exception captured.
- Unit: `upload-resume.test.ts` covers `clearResumeFor` (its own reel only, a store that throws) and
  `resumeIsGone` (the 404 `not-found` answer only).

## Rules

- Never send file bytes to the studio's server; the browser PUTs parts straight to storage. The
  mock route is R2's double, inert unless `E2E_MOCK_STORAGE` is exactly `"true"`.
- Complete is idempotent: a repeated complete leaves one reel and one `process` job.
- Every route checks the session and finds the reel by `source_upload_id` through RLS, taking the
  key and upload id from the row, never from the browser.
- Never call `finish_upload` with a size the browser reported; the size comes from storage.
- Never use `@uppy/golden-retriever`'s file store for footage; resume keeps only the record.
- Never keep a resume record for a deleted reel: deleting a reel clears it, and a resume answered
  `404 not-found` starts the same file fresh, with no failure shown.
- Keep a fixed part size: every part but the last the same size.
- Do not add Uppy UI packages; the uploader stays headless.
- Never go to the reel after a finished upload before the bar shows 100.
- Never let the owner change `clean_only` after the upload: no update grant, no control.
- Keep the native file input in the DOM, inside the drop zone and labelled `Clip`; never replace it
  with a script-only picker. A drop only chooses the clip; it never starts the upload.

## Notes

- Bucket CORS, the lifecycle rule and real network drops are outside what the pipeline verifies
  (see Owner steps).
