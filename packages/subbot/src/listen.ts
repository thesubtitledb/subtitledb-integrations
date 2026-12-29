/**
 * The ears alone: any stretch of a film's sound, and where somebody speaks in it. For auto
 * sync, which listens the way SubBot does and has no use for the rest of it.
 */
export type { SourceSpec } from './asr/protocol.js';
export type { Piece } from './audio/fed.js';
export { RATE } from './audio/resample.js';
export { SubbotError, UNPLAYABLE } from './errors.js';
export type { Plan } from './players.js';
export { planFor, sourceOf } from './players.js';
export type { Ask, Spawn, WorkerLike } from './workers.js';
export { AsrWorker, AudioWorker, LOAD_MS, spawnFrom } from './workers.js';
