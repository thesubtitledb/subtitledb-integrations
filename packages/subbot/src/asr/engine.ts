import { limitedFetch } from '../silence.js';

/** `d(a, b)`: four products of the bytes `a` and `b`, summed by relaxed SIMD's dot product. */
const DOT = 'AGFzbQEAAAABBwFgAn9/AX8DAgEABwUBAWQAAAoWARQAIAD9DyAB/Q9BAP0R/ZMC/RsACw==';

/**
 * Which build of the engine a browser gets; what is in each is in `wasm/multiply.h`. That
 * dot product is one instruction on newer processors, and a browser may read its second
 * factor as signed or as unsigned. The engine works with either, as long as no sum is cut
 * short, which is what older x86 processors do.
 */
export function buildFor(dot: ((a: number, b: number) => number) | null, arm: boolean): string {
  const signed = dot?.(127, -127) === -4 * 127 * 127 && dot(-127, -127) === 4 * 127 * 127;
  const unsigned = dot?.(127, 255) === 4 * 127 * 255 && dot(-127, 255) === -4 * 127 * 255;
  if (signed || unsigned) return 'subbot-relaxed.wasm';
  return arm ? 'subbot-bytes.wasm' : 'subbot.wasm';
}

/** The engine for this browser, next to the plain one at `url`. */
export async function engineUrl(url: string): Promise<string> {
  let dot: ((a: number, b: number) => number) | null = null;
  try {
    const module = Uint8Array.from(atob(DOT), (c) => c.charCodeAt(0));
    const { instance } = await WebAssembly.instantiate(module);
    dot = instance.exports.d as (a: number, b: number) => number;
  } catch {
    // No relaxed SIMD.
  }
  // Nothing says so, but what is not a number has its sign set on x86 and not on ARM.
  const nan = new Float32Array([Number.POSITIVE_INFINITY - Number.POSITIVE_INFINITY]);
  const arm = new Uint8Array(nan.buffer)[3] === 127;
  return url.replace(/subbot\.wasm$/, buildFor(dot, arm));
}

/**
 * The engine at `url`, compiled as it comes. Chromium keeps what it made of it, so the next
 * run starts on fast code, but it goes by the answer itself: the time limit is on a copy.
 */
export async function engineAt(url: string, again?: boolean): Promise<WebAssembly.Module> {
  let answer = new Response();
  const copy = await limitedFetch(url, {}, again, async (...request) => {
    answer = await fetch(...request);
    return answer.clone();
  });
  if (!answer.ok) throw new Error(`${url} answered ${answer.status}`);
  const engine = WebAssembly.compileStreaming(answer);
  engine.catch(() => {});
  const bytes = await copy.arrayBuffer();
  // Not every host says what kind of file it is.
  return engine.catch(() => WebAssembly.compile(bytes));
}
