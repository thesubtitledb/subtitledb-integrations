/**
 * What SubBot has for a server, where there is no page and no player: its workers, and how a
 * window of the sound is cut and becomes lines. For `@subtitledb/server`.
 */
export { MODELS, modelUrl } from './asr/models.js';
export { RATE } from './audio/resample.js';
export { pickSound } from './audio/soundtrack.js';
export type { Cue } from './cues.js';
export { held } from './cues.js';
export { EARLY, goesOn, IDENTIFY_WORDS, says, staysRight, toAsk, wordCount } from './match.js';
export { LIVE, SEAM } from './schedule.js';
export { cuesToVtt, formatTimestamp } from './vtt.js';
export type { Heard, Stretch } from './window.js';
export {
  cutWindow,
  divides,
  englishFirst,
  halves,
  linesFrom,
  OTHER,
  oddsOf,
  optionsFor,
  partOf,
  speechIn,
  together,
} from './window.js';
export type { Spawn, WorkerLike } from './workers.js';
export { AsrWorker } from './workers.js';
