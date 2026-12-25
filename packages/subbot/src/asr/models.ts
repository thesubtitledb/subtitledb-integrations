/**
 * The models, by tier, and where they come from.
 *
 * q8_0 on purpose: on single-thread WASM it is the fastest quantisation measured
 * (with ggml's own products tiny 0.4x realtime and base 0.8x, against 0.5x and 1.1x for
 * q5_1 and 0.8x and 1.9x for f16; with ours 0.1x and 0.18x), and it is within a point of
 * f16 on accuracy. The Cloudflare Pages tree cannot hold files this size, so by default
 * they come from the whisper.cpp mirror on HuggingFace; `assets.models` points at a
 * self-hosted copy.
 */
export const DEFAULT_MODELS_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';

export type Quality = 'fast' | 'balanced' | 'best';

export interface TierModels {
  /** The model behind the first cues and the lead ahead of the playhead. */
  live: string;
  /** The model that re-does every window in the background, or null to skip it. */
  quality: string | null;
}

export const MODELS: Record<Quality, TierModels> = {
  fast: { live: 'tiny-q8_0', quality: null },
  balanced: { live: 'tiny-q8_0', quality: 'base-q8_0' },
  best: { live: 'base-q8_0', quality: 'small-q8_0' },
};

/** Approximate download sizes, for the loading dialog before Content-Length arrives. */
export const MODEL_BYTES: Record<string, number> = {
  'tiny-q8_0': 43_550_000,
  'tiny.en-q8_0': 43_550_000,
  'base-q8_0': 81_770_000,
  'base.en-q8_0': 81_770_000,
  'small-q8_0': 264_000_000,
};

/**
 * Where things are in a model's file, for a first visit to take them in the order a first
 * line needs them: `head`, the end of what tells about the rest, `words`, the rows of its
 * table of words, of `row` bytes each, and `ears`, the half that listens. A file of another
 * size is taken as it comes.
 */
export interface Layout {
  size: number;
  head: number;
  words: number;
  row: number;
  ears: number;
}

const LAYOUTS: Record<string, Layout> = {
  'tiny-q8_0': {
    size: 43_537_433,
    head: 1_260_641,
    words: 3_564_739,
    row: 408,
    ears: 34_865_131,
  },
  'base-q8_0': {
    size: 81_768_585,
    head: 1_490_017,
    words: 4_562_115,
    row: 544,
    ears: 59_735_739,
  },
};

export function layoutOf(url: string): Layout | null {
  return LAYOUTS[/\/ggml-([\w.-]+)\.bin$/.exec(url)?.[1] ?? ''] ?? null;
}

export function modelUrl(name: string, base = DEFAULT_MODELS_URL): string {
  if (/^https?:/.test(name)) return name;
  return `${base.replace(/\/?$/, '/')}ggml-${name}.bin`;
}

/**
 * Silence the model hears after a window, in frames of 20 ms. It was trained on thirty
 * seconds with quiet at the end, and cut off right after the last word it goes on making
 * words up. Measured on three films with the small model: word error rate 54% with none,
 * 50% with 24, 45% with 48, 43% with 96, 44% with 160.
 */
export const ROOM = 96;

/** Encoder context for a window: the model's 30 s is 1500 frames, scaled and rounded, and the room after it. */
export function audioCtxFor(seconds: number): number {
  return Math.min(1500, Math.ceil((1500 * seconds) / 30 / 8) * 8 + ROOM);
}
