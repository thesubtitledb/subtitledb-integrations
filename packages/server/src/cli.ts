#!/usr/bin/env node
/** The command line: `subtitledb sync`, `identify` and `transcribe`. */
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { identify, type Model, sync, transcribe } from './index.js';

const HELP = `subtitledb sync <film> <subtitle> [-o file]      put a subtitle file in time with a film
subtitledb identify <film>                       tell which film or episode a file is
subtitledb transcribe <film> [-o file]           write a subtitle file from the sound

  -o, --output <file>    where to write the subtitle, instead of the screen
  -m, --model <name>     tiny, base, small or parakeet (English alone); base if not given
  -l, --language <code>  the language that is spoken, en say; heard if not given
  -w, --workers <n>      how many cores to use
`;

/** One line that is written over, where somebody watches. */
const show = (text: string) => {
  if (process.stderr.isTTY) process.stderr.write(`\r\x1b[K${text}`);
};
const share = (what: string) => (done: number, all: number) =>
  show(all ? `${what} ${Math.floor((100 * done) / all)}%` : what);

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      model: { type: 'string', short: 'm' },
      language: { type: 'string', short: 'l' },
      workers: { type: 'string', short: 'w' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, film, subtitle] = positionals;
  const { output, language } = values;
  const wants = { sync: 3, identify: 2, transcribe: 2 }[command ?? ''];
  if (values.help || !film || positionals.length !== wants) {
    (values.help ? process.stdout : process.stderr).write(HELP);
    return values.help ? 0 : 2;
  }
  const options = {
    language,
    model: values.model as Model | undefined,
    workers: values.workers ? Number(values.workers) : undefined,
    onDownload: share('Downloading the model'),
  };
  const write = (text: string, encoding: BufferEncoding = 'utf8') =>
    output ? writeFile(output, text, encoding) : process.stdout.write(text, encoding);

  if (command === 'identify') {
    const { error, ...found } = await identify(film, options);
    show('');
    if (error) throw error;
    console.log(JSON.stringify(found, null, 2));
    return found.status === 'found' ? 0 : 1;
  }
  if (command === 'sync') {
    const { status, text, encoding, error, ...how } = await sync(film, subtitle as string, {
      language,
    });
    if (error) throw error;
    const right = status === 'moved' || status === 'on-time';
    if (right) await write(text, encoding);
    console.error(JSON.stringify({ status, ...how }));
    return right ? 0 : 1;
  }
  const format = output?.toLowerCase().endsWith('.vtt') ? 'vtt' : 'srt';
  const onProgress = share('Writing');
  const { status, text, error } = await transcribe(film, { ...options, format, onProgress });
  show('');
  if (error) throw error;
  if (status === 'silent') throw new Error('nobody speaks in it');
  await write(text);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    show('');
    console.error(`subtitledb: ${e instanceof Error ? e.message : e}`);
    process.exitCode = String(e?.code).startsWith('ERR_PARSE_ARGS') ? 2 : 1;
  },
);
