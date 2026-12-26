/**
 * SubBot: on-device subtitle transcription for SubtitleDB.
 *
 * `runTranscription` is the engine contract from `@subtitledb/core`: a request built
 * by the session on a synthetic select, WebVTT back when the whole file is done,
 * cues on the element's own track from the first seconds in between.
 * `warmTranscription` is its optional `warm`: called when the row is offered, it gets
 * the engine ready without downloading anything heavy.
 */
import type { Identified, TranscribeRequest } from '@subtitledb/core';
import { type RunDeps, Subbot } from './subbot.js';

export type { Quality, TierModels } from './asr/models.js';
export {
  audioCtxFor,
  DEFAULT_MODELS_URL,
  MODEL_BYTES,
  MODELS,
  modelUrl,
} from './asr/models.js';
export type {
  Answer,
  AsrOptions,
  FromAsr,
  FromAudio,
  SourceSpec,
  ToAsr,
  ToAudio,
} from './asr/protocol.js';
export type { Cue, Segment, Tier } from './cues.js';
export { CueStore, segmentsToCues } from './cues.js';
export type { SubbotErrorCode } from './errors.js';
export { SubbotError } from './errors.js';
export { IDENTIFY_WORDS, wordCount } from './match.js';
export type { Plan } from './players.js';
export { planFor } from './players.js';
export { TrackRenderer } from './render.js';
export type { Span, Window, WindowPlan } from './schedule.js';
export { Intervals, LIVE, nextWindow, phrase, QUALITY, qualityWorkers } from './schedule.js';
export type { RunDeps, SubbotState } from './subbot.js';
export { Subbot, tiersFor, warmTranscription } from './subbot.js';
export { cuesToVtt, formatTimestamp } from './vtt.js';
export { dropWarm, takeWarm, WARM_TTL_MS, warmUp } from './warm.js';
export type { Ask, Spawn, WorkerLike } from './workers.js';
export { AsrWorker, AudioWorker, spawnFrom } from './workers.js';

export function runTranscription(
  req: TranscribeRequest,
  deps: RunDeps,
): Promise<{ text: string; format: 'vtt'; identified?: Identified }> {
  return new Subbot(req, deps).run();
}
