import type { SupabaseClient } from "@supabase/supabase-js";
import type { KindRunners } from "./job-kinds.ts";

// A "clean only" reel (reels.clean_only, set at upload): cut and sped up by
// the retime, with nothing added. No components (no hook or curator call) and
// no captions, for good (app_docs/pipeline.md).

// The reel's flag. A failed read throws, so the job fails and retries: reading
// it as false would let a clean only reel get captions and a decide call (or a
// Start over, relayout or owner edit change it), and reading it as true would
// leave a normal reel bare, so a read problem never decides either way. A reel
// row that is not there is false: its deletion stops the job anyway (`gone`),
// and there is nothing left to add to.
export async function readCleanOnly(db: SupabaseClient, reelId: string): Promise<boolean> {
  const { data, error } = await db
    .from("reels")
    .select("clean_only")
    .eq("id", reelId)
    .maybeSingle<{ clean_only: boolean }>();
  if (error) throw new Error(`clean only flag not read: ${error.message}`);
  return data?.clean_only === true;
}

// What a `process` job does after the pipeline's fixed steps: the first version
// (without captions on a clean only reel), then the decide step, which a clean
// only reel never runs.
export async function finishProcess({
  cleanOnly,
  firstVersion,
  decide,
}: {
  cleanOnly: boolean;
  firstVersion: (captions: boolean) => Promise<void>;
  decide: () => Promise<void>;
}): Promise<void> {
  await firstVersion(!cleanOnly);
  if (!cleanOnly) await decide();
}

// The kinds that would add something to a reel: Start over (components), a
// re-layout and the owner's edit (both change the current version). The studio
// hides their buttons on a clean only reel; a job that arrives anyway is a
// no-op that finishes without writing a version, never a failure.
export function guardCleanOnly(
  runners: KindRunners,
  cleanOnly: boolean,
  log: (line: string) => void = console.log,
): KindRunners {
  if (!cleanOnly) return runners;
  const skip = (kind: string) => async () => {
    log(`clean only reel: ${kind} job skipped, nothing is added`);
  };
  return {
    ...runners,
    start_over: skip("start_over"),
    relayout: skip("relayout"),
    owner_edit: skip("owner_edit"),
  };
}
