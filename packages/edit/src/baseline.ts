import type { FontPairId } from "./font-pairs.ts";
import { type Preset, cleanWord } from "./preset.ts";
import type { CaptionItem, Edit, EditInputs } from "./schema.ts";
import type { Transcript, Word } from "./transcript.ts";

// A spoken number: digits, maybe with a decimal point or thousands commas.
const NUMBER = /^\d[\d.,]*$/;

// The words of the transcript as caption units: a number with the unit after
// it, a month with its day number (either order); every other word alone.
function units(words: readonly Word[], preset: Preset): Word[][] {
  const cleaned = words.map((word) => cleanWord(word.text, preset).toLowerCase());
  const out: Word[][] = [];
  let index = 0;
  while (index < words.length) {
    let size = 1;
    const here = cleaned[index]!;
    const next = cleaned[index + 1];
    if (next !== undefined) {
      if (NUMBER.test(here) && preset.units.includes(next)) size = 2;
      else if (preset.months.includes(here) && NUMBER.test(next)) size = 2;
      else if (NUMBER.test(here) && preset.months.includes(next)) size = 2;
    }
    out.push(words.slice(index, index + size));
    index += size;
  }
  return out;
}

// Units grouped into the sets shown together: a new group at a pause of the
// preset's length or after its maximum number of units.
function groups(list: Word[][], preset: Preset): Word[][][] {
  const out: Word[][][] = [];
  for (const unit of list) {
    const last = out.at(-1);
    const previous = last?.at(-1)?.at(-1);
    const pause = previous ? unit[0]!.start - previous.end : 0;
    if (
      !last ||
      last.length >= preset.caption.groupMaxUnits ||
      pause >= preset.caption.groupPauseSeconds
    ) {
      out.push([unit]);
    } else {
      last.push(unit);
    }
  }
  return out;
}

// The automatic first version, from the preset alone (no AI): the footage
// over the whole reel (no cut-out), one caption per word or unit, starting
// on its own word and ending on the last word of its group. No positions
// (the layout engine sets them: `placeEdit`), no accents, transitions or sounds.
// `captions: false` (a clean only reel) leaves the captions track empty.
export function baselineEdit(
  transcript: Transcript,
  { inputs, duration, fontPair }: { inputs: EditInputs; duration: number; fontPair: FontPairId },
  preset: Preset,
  { captions: withCaptions = true }: { captions?: boolean } = {},
): Edit {
  const captions: CaptionItem[] = [];
  const captionGroups = withCaptions ? groups(units(transcript.words, preset), preset) : [];
  for (const group of captionGroups) {
    const last = group.at(-1)!.at(-1)!;
    for (const unit of group) {
      captions.push({
        id: `c${unit[0]!.id.toLowerCase()}`,
        start: { word: unit[0]!.id },
        end: { word: last.id, edge: "end" },
        words: unit.map((word) => word.id),
      });
    }
  }
  const whole = { start: { reel: "start" as const }, end: { reel: "end" as const } };
  return {
    format: 1,
    preset: preset.id,
    font_pair: fontPair,
    duration: Math.round(duration * 1000) / 1000,
    inputs,
    tracks: {
      footage: [{ id: "footage", ...whole }],
      captions,
      overlays: [],
      transitions: [],
      sounds: [],
    },
  };
}
