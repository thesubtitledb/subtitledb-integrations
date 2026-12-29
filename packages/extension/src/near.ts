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

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).hostname : '');

/**
 * What a video's worker may read there. "*": all, for a page that is there itself. A host: the
 * one its player plays from already, as Stremio's does from this computer. "": nothing.
 */
export function allowedNear(origin: string, video: HTMLVideoElement): string {
  const page = hostOf(origin);
  if (page && isNear(page)) return '*';
  const host = video.readyState > 0 ? hostOf(video.currentSrc) : '';
  return host && isNear(host) ? host : '';
}

/** `ask`, but for what is in the viewer's network and not `allowed`. */
export function farFetch(allowed: string, ask: typeof fetch): typeof fetch {
  const refuse = (url: string) => {
    const { protocol, hostname } = new URL(url);
    if (!/^https?:$/.test(protocol) || allowed === '*' || hostname === allowed) return;
    if (isNear(hostname)) throw new TypeError(`${hostname} is in the viewer's own network`);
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
