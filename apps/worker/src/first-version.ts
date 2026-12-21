import { randomUUID } from "node:crypto";
import {
  type EditInputs,
  ISSEBYA_PRESET,
  type VersionBlobs,
  type VersionRows,
  baselineEdit,
  build,
  headTrackSchema,
  pickVariants,
  placeEdit,
  saveVersion,
  transcriptSchema,
  type FontPairId,
} from "@edit-issebya/edit";
import type { Storage } from "@edit-issebya/storage";
import { editMeasurer } from "./edit-measurer.ts";
import { engineRecordLine } from "./engine-record.ts";
import { cacheKey } from "./pipeline/fingerprint.ts";
import { reelOf } from "./queue.ts";
import { type StepContext, recordHit, runInProcessStep, stepClock } from "./step-runner.ts";

export const STEP = "first_version";

const NO_CHOICES = {
  accents: [],
  questions: [],
  big_words: [],
  visuals: [],
  lists: [],
  word_fixes: [],
};

export interface FirstVersionRun {
  ctx: StepContext;
  storage: Storage;
  rows: VersionRows;
  blobs: VersionBlobs;
  keyPrefix: string;
  // Every pipeline step's fingerprint, from runPipeline.
  fingerprints: Record<string, string>;
  // The reel owner's font pair (`font-pair-store.ts`): the version is set in it.
  fontPair: FontPairId;
  // False for a clean only reel: version 1 has an empty captions track.
  captions?: boolean;
  newId?: () => string;
  // Where the engine record is logged, one line per version.
  log?: (line: string) => void;
}

// The pipeline outputs version 1 is built from, by producer.
function firstVersionInputs(fingerprints: Record<string, string>): EditInputs {
  const fp = (step: string) => {
    const value = fingerprints[step];
    if (!value) throw new Error(`${STEP}: no fingerprint for ${step}`);
    return value;
  };
  return {
    footage: { step: "retime", fingerprint: fp("retime"), file: "source.mp4" },
    transcript: { step: "retime", fingerprint: fp("retime"), file: "transcript.json" },
    head_track: { step: "head_track", fingerprint: fp("head_track"), file: "head-track.json" },
  };
}

// After the fixed steps: the automatic version 1, built from the issebya
// preset alone (no AI) and placed by the layout engine with no choices
// (captions only), so the reel has something to play. A reel that already
// has a version (a retried job) keeps it: a hit, nothing written. Failed
// layout checks are stored on the row, never fatal; the engine record is
// saved with the version and logged in one line.
export async function saveFirstVersion({
  ctx,
  storage,
  rows,
  blobs,
  keyPrefix,
  fingerprints,
  fontPair,
  captions = true,
  newId = randomUUID,
  log = console.log,
}: FirstVersionRun): Promise<void> {
  const now = stepClock(ctx);
  const started = now();
  const reelId = reelOf(ctx.job);
  if ((await rows.current(reelId)) !== null) {
    await recordHit(ctx, {
      name: STEP,
      summary: "first version kept, reused",
      wallMs: Math.max(0, Math.round(now() - started)),
    });
    return;
  }
  const inputs = firstVersionInputs(fingerprints);
  await runInProcessStep(ctx, {
    name: STEP,
    async work() {
      const read = async (ref: EditInputs["footage"]) => {
        const key = cacheKey(keyPrefix, ref.step, ref.fingerprint, ref.file);
        const bytes = await storage.get(key);
        if (!bytes) throw new Error(`${STEP}: input missing: ${key}`);
        return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      };
      const transcript = transcriptSchema.parse(await read(inputs.transcript));
      const headTrack = headTrackSchema.parse(await read(inputs.head_track));
      const retime = (await read({ ...inputs.transcript, file: "retime.json" })) as {
        durationSeconds?: unknown;
      };
      if (typeof retime.durationSeconds !== "number") {
        throw new Error(`${STEP}: retime.json has no durationSeconds`);
      }
      const baseline = baselineEdit(
        transcript,
        { inputs, duration: retime.durationSeconds, fontPair },
        ISSEBYA_PRESET,
        { captions },
      );
      const measurer = await editMeasurer(fontPair);
      const { tracks, record } = placeEdit(
        baseline,
        NO_CHOICES,
        pickVariants(NO_CHOICES),
        transcript,
        headTrack,
        ISSEBYA_PRESET,
        measurer,
      );
      const edit = { ...baseline, tracks };
      const { checks } = build(edit, transcript, headTrack, ISSEBYA_PRESET, measurer, {
        engineRecord: record,
      });
      ctx.signal.throwIfAborted();
      const saved = await saveVersion(
        { rows, blobs, keyPrefix, newId },
        {
          reelId,
          parentId: null,
          restoredFromId: null,
          request: null,
          model: null,
          promptVersion: null,
          changeSummary: captions
            ? "automatic first version from the issebya style"
            : "clean only first version: cut and sped up, nothing added",
          checks,
          engineRecord: record,
          edit,
        },
      );
      log(engineRecordLine(reelId, saved.number, record));
      return { what: `version ${saved.number} saved`, sizeBytes: saved.bytes };
    },
  });
}
