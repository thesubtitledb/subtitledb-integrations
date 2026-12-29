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
const near = (url: string) => {
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  return host !== '' && isNear(host);
};

/**
 * What a video's worker may read there. "*": all, for a page that is there itself. "": nothing.
 * Else the page's origin and, with their ports, the hosts its player reads from already, as
 * Stremio's does from this computer: the video's own, and those of `read`, playlists whose
 * answer the page got to see.
 */
export function allowedNear(origin: string, video: HTMLVideoElement, read: string[]): string {
  if (near(origin)) return '*';
  const from = video.readyState > 0 ? [video.currentSrc, ...read] : read;
  const hosts = new Set(from.filter(near).map((url) => new URL(url).host));
  return hosts.size ? [origin, ...hosts].join(' ') : '';
}

/**
 * `ask`, but for what is in the viewer's network and not `allowed`. A page's service worker can
 * answer in the name of any host, so a host is also to say itself that the page may read it.
 *
 * It goes by the name: a public one that leads to a private address is not noticed.
 */
export function farFetch(allowed: string, ask: typeof fetch): typeof fetch {
  const [page, ...hosts] = allowed.split(' ');
  const guarded = (url: string) => /^https?:/.test(url) && allowed !== '*' && near(url);
  const refuse = (url: string) => {
    throw new TypeError(`${new URL(url).host} is in the viewer's own network`);
  };
  return async (input, init) => {
    const to =
      input instanceof Request ? input.url : String(new URL(input, globalThis.location?.href));
    if (guarded(to) && !hosts.includes(new URL(to).host)) refuse(to);
    const res = await ask(input, init);
    // It may have been sent on. Where to is known only now, but at least nothing of it is read.
    const from = res.url || to;
    if (!guarded(from)) return res;
    const who = res.headers.get('access-control-allow-origin') ?? '';
    // With host access the browser does not ask that itself, and shows the header. Where it did ask,
    // the answer is of type "cors" and the header is left out.
    const open = res.type === 'cors' || ['*', page, globalThis.location?.origin].includes(who);
    if (open && hosts.includes(new URL(from).host)) return res;
    void res.body?.cancel();
    return refuse(from);
  };
}
