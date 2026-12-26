/**
 * An end to waiting for a connection that stays open and brings nothing: Chrome itself has
 * none. A phone that changed networks leaves such ones, and a proxy that hangs.
 */

/** Longest without a byte, once some came. */
const SILENT_MS = 30_000;
/** Longest without an answer, and then without its first byte: a proxy may read all of it first. */
const UNHEARD_MS = 60_000;
/** The same where those were slow to come: up to three times what the slowest one took. */
const SLOW_MS = 120_000;
const LOOK_MS = 1_000;

let asked = 0;
let slowest = 0;
/** The requests of this worker that wait for something: their place in line, and how long. */
const waits = new Set<{ place: number; quiet: number }>();

/**
 * `fetch`, or `ask`, given up when the connection is silent, before the first byte or later.
 * What is asked for `again` is not given the longer time for it.
 *
 * A request may have to wait for those from before it, so what they bring counts for it too.
 * The time is counted in looks: to a computer that slept, or a worker that was busy, what came
 * meanwhile is brought before the next one.
 */
export async function limitedFetch(
  url: string,
  init?: RequestInit,
  again = false,
  ask: typeof fetch = fetch,
): Promise<Response> {
  // A file of the page's own: there is no connection, and it may be too large to read here.
  if (url.startsWith('blob:')) return ask(url, init);
  const n = ++asked;
  const wait = { place: n, quiet: 0 };
  const stop = new AbortController();
  let begun = false;
  const heard = async <T>(p: Promise<T>): Promise<T> => {
    const first = Math.max(again ? SILENT_MS : UNHEARD_MS, Math.min(3 * slowest, SLOW_MS));
    const ms = begun ? SILENT_MS : first;
    let look: ReturnType<typeof setInterval> | undefined;
    const silent = new Promise<never>((_, reject) => {
      look = setInterval(() => {
        wait.quiet += LOOK_MS;
        if (wait.quiet < ms) return;
        const [where] = url.split('?');
        reject(new Error(`${where} brought nothing for ${ms / 1000} seconds`));
        stop.abort();
      }, LOOK_MS);
    });
    wait.quiet = 0;
    waits.add(wait);
    try {
      const got = await Promise.race([p, silent]);
      if (!begun) slowest = Math.max(slowest, wait.quiet);
      for (const other of waits) if (other.place > n) other.quiet = 0;
      return got;
    } finally {
      clearInterval(look);
      waits.delete(wait);
    }
  };
  // Chrome's cache joins it to the one that is silent while another worker still waits for that.
  const own: RequestInit = again ? { cache: 'reload' } : {};
  const res = await heard(ask(url, { ...own, ...init, signal: stop.signal }));
  // At the host it was sent on to, it may have come after others.
  if (res.redirected) wait.place = ++asked;
  const reader = res.body?.getReader();
  if (!reader) return res;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(to) {
      const { done, value } = await heard(reader.read());
      begun = true;
      if (done) to.close();
      else to.enqueue(value);
    },
    cancel: () => stop.abort(),
  });
  const { status, headers } = res;
  return Object.defineProperties(new Response(body, { status, headers }), {
    url: { value: res.url },
    redirected: { value: res.redirected },
  });
}
