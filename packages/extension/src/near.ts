/**
 * Addresses of the viewer's own network and computer. The extension may read every address, so
 * what a page or a playlist names there is not fetched for it: a page on the internet has no
 * business with the viewer's router.
 */

/** Private, shared, loopback and link-local. */
const NEAR_V4 =
  /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./;
const NEAR_V6 = /^(?:::1?$|f[cd]|fe[89ab])/;
/** An IPv4 address in an IPv6 one, as a URL writes it. */
const V4_IN_V6 = /^(?:::ffff:|64:ff9b::)([\da-f]{1,4}):([\da-f]{1,4})$/;
const NEAR_NAME = /(?:^|\.)(?:localhost|local|lan|internal|home\.arpa)$/;

/** `hostname` as a URL has it: numbers in every notation are an IPv4 address there by now. */
export function isNear(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  if (h.includes(':')) {
    const m = V4_IN_V6.exec(h);
    if (!m) return NEAR_V6.test(h);
    const [a, b] = [m[1], m[2]].map((x) => Number.parseInt(x as string, 16)) as [number, number];
    return NEAR_V4.test(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
  }
  if (/^[\d.]+$/.test(h)) return NEAR_V4.test(h);
  return !h.includes('.') || NEAR_NAME.test(h);
}

/** Not for a blob:, which has no host. */
export const near = (url: string): boolean => {
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  return host !== '' && isNear(host);
};

/** Longest that a server may take to answer, in ms. */
const ANSWER_MS = 10_000;
/** A no is good for so long, in ms: the server may only have been off. */
const NO_MS = 60_000;
/** What each server was found to do, or is being asked. */
const known = new Map<string, Promise<boolean>>();

/**
 * Whether the server lets the page read it. To be asked by the content script: there the request
 * carries the page's origin and the browser checks the answer as it does for the page. In Chrome
 * the page's service worker, which can answer in the name of any server, does not get to see it.
 * In Firefox it probably does, so there a page that forges answers is not found out.
 */
function lets(url: string, ask: typeof fetch): Promise<boolean> {
  const { origin } = new URL(url);
  let answer = known.get(origin);
  if (!answer) {
    answer = asked(url, ask);
    known.set(origin, answer);
    void answer.then((yes) => yes || setTimeout(() => known.delete(origin), NO_MS));
  }
  return answer;
}

async function asked(url: string, ask: typeof fetch): Promise<boolean> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ANSWER_MS);
  try {
    await ask(url, {
      mode: 'cors',
      credentials: 'omit',
      headers: { range: 'bytes=0-0' },
      signal: stop.signal,
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    // It is enough that it answered.
    stop.abort();
  }
}

/**
 * What a video's worker may read there. "*": all, for a page that is there itself. "": nothing.
 * Else the origins of the servers that its player reads from already, as Stremio's does from
 * this computer, and that let the page do so: the video's own, and those of `read`, playlists
 * whose answer the page got to see.
 */
export async function allowedNear(
  origin: string,
  video: Pick<HTMLVideoElement, 'currentSrc' | 'readyState'>,
  read: string[],
  ask: typeof fetch = fetch,
): Promise<string> {
  if (near(origin)) return '*';
  const from = video.readyState > 0 ? [video.currentSrc, ...read] : read;
  const urls = new Map(from.filter(near).map((url) => [new URL(url).origin, url]));
  const servers = await Promise.all(
    [...urls].map(async ([origin, url]) => ((await lets(url, ask)) ? origin : '')),
  );
  return servers.filter(Boolean).join(' ');
}

/**
 * `ask`, but for what is in the viewer's network and not `allowed`. It goes by the name: a public
 * one that leads to a private address is not noticed.
 */
export function farFetch(allowed: string, ask: typeof fetch): typeof fetch {
  const servers = allowed.split(' ');
  const refuse = (url: string) => {
    if (!/^https?:/.test(url) || allowed === '*' || !near(url)) return;
    const { origin } = new URL(url);
    if (!servers.includes(origin)) throw new TypeError(`${origin} is in the viewer's own network`);
  };
  return async (input, init) => {
    refuse(
      input instanceof Request ? input.url : String(new URL(input, globalThis.location?.href)),
    );
    const res = await ask(input, init);
    // It was sent on. Where to is known only now, but at least nothing of it is read.
    if (res.redirected) {
      try {
        refuse(res.url);
      } catch (err) {
        void res.body?.cancel();
        throw err;
      }
    }
    return res;
  };
}
