/** Stands in for the auto sync chunk. See engine.mjs. */
export const calls = [];

const answer = (text) => ({ status: 'moved', text, format: 'vtt', offsetMs: 1, rate: 1 });

export async function runSync(req, deps) {
  calls.push({ req, deps });
  return answer('one of ours');
}

export async function syncFile(req, deps) {
  calls.push({ req, deps });
  return answer('one of the page');
}
