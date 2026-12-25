/**
 * Chunk entry: auto sync, which puts a subtitle file in time with the film.
 *
 * Fetched when a file is to be compared, never on attach. It listens with SubBot's worker
 * and engine, `subbot-worker` and `subbot.wasm`, without the speech model.
 */
export { runSync, syncFile } from '@subtitledb/autosync';
