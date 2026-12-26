// The whisper.cpp binding behind packages/subbot: one model, one VAD, no threads, no
// file system. Everything arrives as a typed array and leaves as a JSON string, so
// the worker on the JavaScript side stays a thin message pump.
//
// Why a binding of our own rather than examples/whisper.wasm: that one hides every
// decoding parameter behind full_default. The ones that make a short window cheap
// (audio_ctx, no fallback temperatures, greedy) and the ones that make a cue
// (token timestamps, max_len, no_speech probability) have to be reachable.
#include <emscripten.h>
#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "json.hpp"
#include "ggml.h"
#include "whisper.h"

using json = nlohmann::json;

// whisper.patch: a model in parts, and the encoder's pass by itself.
bool whisper_subbot_more(whisper_context *ctx, whisper_model_loader *loader);
bool whisper_subbot_words(whisper_context *ctx, whisper_model_loader *loader, int first, int n);
bool whisper_subbot_whole(whisper_context *ctx);
bool whisper_subbot_hear(whisper_context *ctx, const float *samples, int n_samples, int audio_ctx);
void whisper_subbot_heard(whisper_context *ctx, bool yes);
void whisper_subbot_stops(whisper_context *ctx, bool (*stop)(void *));
int whisper_subbot_likely(whisper_context *ctx, float *odds);

// rest.js: true when nobody waits for the window any more
extern "C" int subbot_rest(void);

// vad.c
extern "C" bool subbot_vad_load(const uint8_t *file, size_t size);
extern "C" void subbot_vad(const float *pcm, int n, float *likely);

// parakeet.c
extern "C" bool subbot_english_tensor(const char *name, int type, int64_t count, const void *data);
extern "C" bool subbot_english_ready(void);
extern "C" int subbot_english(const float *pcm, int n, bool (*stops)(void *));
extern "C" const float *subbot_english_said(void);

static whisper_context *g_ctx = nullptr;
static std::vector<std::string> g_english; // the tokens of the model that knows English alone
static bool g_vad = false; // it is loaded
static bool g_verbose = false;

// whisper and ggml log every model load and every VAD pass to stderr. On a host page
// that is the console, so they are off unless the worker asks for them.
static void quiet_log(ggml_log_level, const char *text, void *) {
  if (g_verbose) EM_ASM({ if (Module['onLog']) Module['onLog'](UTF8ToString($0)); }, text);
}
static void set_verbose(bool v) { g_verbose = v; }
static void quiet_once() {
  static bool done = false;
  if (done) return;
  done = true;
  whisper_log_set(quiet_log, nullptr);
  ggml_log_set(quiet_log, nullptr);
}

// A model loader straight off the JS typed array. Tensors are copied into place one
// at a time, so the file is never staged whole in the heap on top of the model, and
// the header's thousands of small reads come through a chunk, not a JS call each.
struct JsLoader {
  emscripten::val arr;
  size_t size;
  size_t pos;
  std::vector<uint8_t> chunk;
  size_t chunk_at;
  size_t chunk_len;
};

static void js_copy(const emscripten::val &arr, size_t at, void *out, size_t n) {
  emscripten::val view(emscripten::typed_memory_view(n, static_cast<uint8_t *>(out)));
  view.call<void>("set", arr.call<emscripten::val>("subarray", at, at + n));
}

static size_t js_read(void *ctx, void *out, size_t n) {
  auto *m = static_cast<JsLoader *>(ctx);
  size_t left = m->size - m->pos;
  if (n > left) n = left;
  if (n >= m->chunk.size()) {
    js_copy(m->arr, m->pos, out, n);
  } else {
    if (m->pos < m->chunk_at || m->pos + n > m->chunk_at + m->chunk_len) {
      m->chunk_at = m->pos;
      m->chunk_len = std::min(m->chunk.size(), m->size - m->pos);
      js_copy(m->arr, m->pos, m->chunk.data(), m->chunk_len);
    }
    std::memcpy(out, m->chunk.data() + (m->pos - m->chunk_at), n);
  }
  m->pos += n;
  return n;
}
static bool js_eof(void *ctx) {
  auto *m = static_cast<JsLoader *>(ctx);
  return m->pos >= m->size;
}
static void js_close(void *) {}

static JsLoader js_loader(const emscripten::val &bytes) {
  return JsLoader{bytes, bytes["length"].as<size_t>(), 0, std::vector<uint8_t>(1 << 20), 0, 0};
}

// Every so often in a window the worker sees to its messages, if it said that it can wait for
// that: then it calls what follows `bring` as a promise.
static const double REST_MS = 10;
static bool g_rests = false;
static double g_rested = 0;
static bool stops(void *) {
  if (!g_rests || emscripten_get_now() - g_rested < REST_MS) return false;
  const bool stop = subbot_rest();
  g_rested = emscripten_get_now();
  return stop;
}

// The English model's file: what is told of it, of which the tokens are wanted, then where
// each tensor is, then those.
static bool load_english(JsLoader &m) {
  auto number = [&](size_t size) {
    uint64_t v = 0;
    js_read(&m, &v, size);
    return v;
  };
  auto text = [&] {
    std::string s(number(8), 0);
    js_read(&m, s.data(), s.size());
    return s;
  };
  static const int sizes[] = {1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8};
  struct Tensor {
    std::string name;
    ggml_type type;
    int64_t count;
    size_t at;
  };
  m.pos = 8;
  std::vector<Tensor> tensors(number(8));
  std::vector<std::string> tokens;
  for (uint64_t left = number(8); left; left--) {
    const bool wanted = text() == "tokenizer.ggml.tokens";
    uint64_t type = number(4), n = 1;
    if (type == 9) type = number(4), n = number(8);
    for (; n; n--) {
      if (type != 8) number(sizes[type]);
      else if (std::string s = text(); wanted) tokens.push_back(s);
    }
  }
  for (Tensor &t : tensors) {
    t.name = text(), t.count = 1;
    for (uint64_t n = number(4); n; n--) t.count *= number(8);
    t.type = ggml_type(number(4)), t.at = number(8);
  }
  const size_t start = (m.pos + 31) & ~size_t(31);
  std::vector<uint8_t> data;
  for (const Tensor &t : tensors) {
    data.resize(ggml_row_size(t.type, t.count));
    m.pos = start + t.at;
    js_read(&m, data.data(), data.size());
    if (!subbot_english_tensor(t.name.c_str(), t.type, t.count, data.data())) return false;
  }
  if (!subbot_english_ready() || tokens.empty()) return false;
  tokens[0].clear(); // stands for what it has no letters for
  for (std::string &t : tokens)
    if (t.rfind("\u2581", 0) == 0) t.replace(0, 3, " ");
  g_english = tokens;
  return true;
}

static bool load_model(const emscripten::val &bytes, bool flash_attn) {
  quiet_once();
  if (g_ctx) {
    whisper_free(g_ctx);
    g_ctx = nullptr;
  }
  JsLoader m = js_loader(bytes);
  char kind[4] = {};
  js_read(&m, kind, 4);
  if (!std::memcmp(kind, "GGUF", 4)) return load_english(m);
  m.pos = 0;
  whisper_model_loader loader{&m, js_read, js_eof, js_close};
  whisper_context_params cp = whisper_context_default_params();
  cp.use_gpu = false;
  cp.flash_attn = flash_attn;
  g_ctx = whisper_init_with_params(&loader, cp);
  if (g_ctx) whisper_subbot_stops(g_ctx, stops);
  return g_ctx != nullptr;
}

// A model may come in parts: load_model takes the file up to its second tensor, load_more
// whole tensors of it, load_words rows of the words' table from either end.
static bool load_more(const emscripten::val &bytes) {
  JsLoader m = js_loader(bytes);
  whisper_model_loader loader{&m, js_read, js_eof, js_close};
  return g_ctx && whisper_subbot_more(g_ctx, &loader);
}
static bool load_words(int first, int n, const emscripten::val &bytes) {
  JsLoader m = js_loader(bytes);
  whisper_model_loader loader{&m, js_read, js_eof, js_close};
  return g_ctx && whisper_subbot_words(g_ctx, &loader, first, n);
}
static bool whole() { return !g_english.empty() || (g_ctx && whisper_subbot_whole(g_ctx)); }

static bool load_vad(const emscripten::val &bytes) {
  const std::vector<uint8_t> file = emscripten::convertJSArrayToNumberVector<uint8_t>(bytes);
  g_vad = subbot_vad_load(file.data(), file.size());
  return g_vad;
}

static bool is_multilingual() { return g_ctx && whisper_is_multilingual(g_ctx); }

// Where somebody speaks in a stretch of 16 kHz mono PCM, in seconds: from where it is
// likely to where it has been unlikely for a tenth of a second, with a margin at either end.
static std::string vad(const emscripten::val &audio) {
  if (!g_vad) return "{\"error\":\"no vad model\"}";
  const int piece = 512, pause = 1600, least = 4000, margin = 960;
  const std::vector<float> pcm = emscripten::convertJSArrayToNumberVector<float>(audio);
  std::vector<float> likely((pcm.size() + piece - 1) / piece);
  subbot_vad(pcm.data(), pcm.size(), likely.data());
  const int all = likely.size() * piece;
  json out = json::array();
  int start = -1, stop = -1;
  auto say = [&](int to) {
    if (to - start > least) out.push_back({std::max(0, start - margin) / 16000.0f, std::min(all, to + margin) / 16000.0f});
    start = stop = -1;
  };
  for (int at = 0; at < all; at += piece) {
    const float p = likely[at / piece];
    if (p >= 0.35f) {
      if (start < 0) start = at;
      stop = -1;
    } else if (p < 0.2f && start >= 0) {
      if (stop < 0) stop = at;
      if (at - stop >= pause) say(stop);
    }
  }
  if (start >= 0) say(all);
  return out.dump(-1, ' ', false, json::error_handler_t::replace);
}

static std::string g_pending_lang;

static void on_progress(whisper_context *, whisper_state *, int progress, void *) {
  EM_ASM({ if (Module['onProgress']) Module['onProgress']($0); }, progress);
}

// Ends a window the decoder does not end itself: past `max_chars`, which is more than
// anybody says in the time, or where whisper.cpp stops it without a result. Characters and
// not tokens: a second of Thai takes twice the tokens of a second of English.
struct Stop {
  int max_chars;
  bool hit;
};
static void stop_at(whisper_context *ctx, whisper_state *, const whisper_token_data *tokens, int n,
                    float *logits, void *user) {
  Stop *stop = static_cast<Stop *>(user);
  const whisper_token eot = whisper_token_eot(ctx);
  int chars = 0;
  for (int i = 0; i < n; i++) {
    if (tokens[i].id >= eot) continue;
    for (const char *c = whisper_token_to_str(ctx, tokens[i].id); *c; c++) chars += (*c & 0xC0) != 0x80;
  }
  const bool long_enough = stop->max_chars && chars >= stop->max_chars;
  if (!long_enough && n < whisper_n_text_ctx(ctx) / 2 - 5) return;
  stop->hit = true;
  std::fill(logits, logits + whisper_n_vocab(ctx), -INFINITY);
  logits[eot] = 0;
}

// What the English model says of a window. A new line starts after a pause of a second; at the
// end of a sentence the page cuts for itself. One it is not sure of comes back `cut` at its
// start, as nothing: 70 of 72 windows in another language are, and 13 of 231 in English films.
static std::string write_english(const std::vector<float> &pcm, double off) {
  const double sure = 0.7, pause = 1;
  const int n = subbot_english(pcm.data(), pcm.size(), stops);
  if (n < 0) return "{\"error\":\"the window is too long, or was given up\"}";
  const auto *said = reinterpret_cast<const float(*)[4]>(subbot_english_said());
  json lines = json::array();
  double all = 0, line = 0, end = 0;
  for (int i = 0; i < n; i++) {
    const std::string &word = g_english[size_t(said[i][0])];
    double t0 = said[i][1] + off, t1 = said[i][2] + off;
    // A full stop comes when the next sentence does.
    if (i && std::ispunct(static_cast<unsigned char>(word[0]))) t0 = t1 = end;
    if (!i || (word[0] == ' ' && t0 - end > pause)) {
      lines.push_back({{"t0", t0}, {"text", ""}, {"nsp", 0}, {"tokens", json::array()}});
      line = 0;
    }
    json &s = lines.back();
    s["tokens"].push_back({{"text", word}, {"t0", t0}, {"t1", t1}, {"p", said[i][3]}});
    s["text"] = s["text"].get<std::string>() + word;
    all += std::log(said[i][3]), line += std::log(said[i][3]);
    s["t1"] = t1, s["p"] = std::exp(line / s["tokens"].size());
    end = t1;
  }
  json out = {{"lang", "en"}, {"segments", lines}};
  if (n && std::exp(all / n) < sure) out = {{"lang", ""}, {"segments", json::array()}, {"cut", off}};
  return out.dump(-1, ' ', false, json::error_handler_t::replace);
}

// Transcribe one stretch of 16 kHz mono PCM. Options, all optional:
//   heard           bool, subbot_hear was given this window last, or it came back with `wait`
//   language        "en", "auto" (default auto on a multilingual model, and for a language
//                   it does not know)
//   translate       bool, to English
//   audio_ctx       encoder context, 0 = the full 1500 (30 s). 1500 * seconds / 30
//                   makes a short window cost what it is worth.
//   max_len         max characters per segment, 0 = whisper's own segmentation
//   token_timestamps bool
//   single_segment  bool
//   no_context      bool, default true: every window stands alone
//   temperature     float, default 0
//   fallback        bool, default false: no temperature fallbacks, one pass
//   beam            int, 0 = greedy
//   best_of         int, greedy candidates, default 1
//   prompt          string, initial prompt
//   no_speech_thold float, default 0.6
//   max_chars       int, 0 = no limit
//   time_offset     seconds added to every timestamp in the result
//
// With words still to come only English is written, and any other language comes back with
// `wait` and its name. A single segment the limits ended has `cut` next to its lines: the
// second its last whole line ends at, or it starts at when there is none. What came after
// that is left out. A window that sounds more like another language than `language` has
// `likely`: which one, and how many times likelier it is.
static std::string write(const std::vector<float> &pcm, json o) {
  if (o.is_discarded()) o = json::object();
  if (!g_english.empty()) return write_english(pcm, o.value("time_offset", 0.0));
  if (!g_ctx) return "{\"error\":\"no model\"}";
  // whisper.cpp would answer with the window before.
  if (pcm.empty()) return "{\"lang\":\"\",\"segments\":[]}";

  int beam = o.value("beam", 0);
  whisper_full_params p = whisper_full_default_params(
      beam > 1 ? WHISPER_SAMPLING_BEAM_SEARCH : WHISPER_SAMPLING_GREEDY);
  p.n_threads = 1;
  p.print_realtime = false;
  p.print_progress = false;
  p.print_timestamps = false;
  p.print_special = false;
  p.translate = o.value("translate", false);
  p.no_context = o.value("no_context", true);
  p.single_segment = o.value("single_segment", false);
  p.token_timestamps = o.value("token_timestamps", false);
  p.max_len = o.value("max_len", 0);
  p.split_on_word = o.value("split_on_word", true);
  p.audio_ctx = std::min(o.value("audio_ctx", 0), whisper_n_audio_ctx(g_ctx));
  p.temperature = o.value("temperature", 0.0f);
  p.temperature_inc = o.value("fallback", false) ? 0.2f : 0.0f;
  p.no_speech_thold = o.value("no_speech_thold", 0.6f);
  p.suppress_nst = o.value("suppress_nst", true);
  p.greedy.best_of = o.value("best_of", 1);
  p.beam_search.beam_size = beam > 1 ? beam : 1;
  p.progress_callback = on_progress;
  Stop stop{o.value("max_chars", 0), false};
  p.logits_filter_callback = stop_at;
  p.logits_filter_callback_user_data = &stop;

  g_pending_lang = o.value("language", std::string("auto"));
  if (!is_multilingual()) g_pending_lang = "en";
  else if (whisper_lang_id(g_pending_lang.c_str()) < 0) g_pending_lang = "auto";
  p.language = g_pending_lang.c_str();
  p.detect_language = false;

  std::string prompt = o.value("prompt", std::string());
  if (!prompt.empty()) p.initial_prompt = prompt.c_str();

  double off = o.value("time_offset", 0.0);

  json out;
  whisper_subbot_heard(g_ctx, o.value("heard", false));
  if (!whole()) {
    if (g_pending_lang == "auto") {
      p.detect_language = true;
      if (whisper_full(g_ctx, p, pcm.data(), pcm.size()) == 0) g_pending_lang = whisper_lang_str(whisper_full_lang_id(g_ctx));
      p.detect_language = false;
      p.language = g_pending_lang.c_str();
      whisper_subbot_heard(g_ctx, true);
    }
    if (g_pending_lang != "en") return json{{"wait", true}, {"lang", g_pending_lang}}.dump();
  }
  int rc = whisper_full(g_ctx, p, pcm.data(), pcm.size());
  if (rc != 0) {
    out["error"] = "whisper_full failed";
    out["rc"] = rc;
    return out.dump(-1, ' ', false, json::error_handler_t::replace);
  }
  int lang_id = whisper_full_lang_id(g_ctx);
  out["lang"] = lang_id >= 0 ? whisper_lang_str(lang_id) : "";
  float odds = 1;
  const int likely = whisper_subbot_likely(g_ctx, &odds);
  if (is_multilingual() && likely != lang_id) out["likely"] = {whisper_lang_str(likely), std::min(odds, 1e6f)};
  // One segment holds the whole window. It is cut into lines here, where the model wrote
  // a timestamp: whisper's own way of cutting drops what comes after the last one, to be
  // heard again in another pass, and words come out twice.
  json segs = json::array();
  const whisper_token beg = whisper_token_beg(g_ctx), eot = whisper_token_eot(g_ctx);
  int n = whisper_full_n_segments(g_ctx);
  for (int i = 0; i < n; i++) {
    const double last = whisper_full_get_segment_t1(g_ctx, i) / 100.0;
    double t0 = whisper_full_get_segment_t0(g_ctx, i) / 100.0, psum = 0;
    std::string text;
    json toks = json::array();
    int pc = 0;
    auto line = [&](double t1) {
      if (pc) {
        json s = {{"t0", t0 + off}, {"t1", t1 + off}, {"text", text},
                  {"nsp", whisper_full_get_segment_no_speech_prob(g_ctx, i)}, {"p", std::exp(psum / pc)}};
        if (p.token_timestamps) s["tokens"] = toks;
        segs.push_back(s);
      }
      text.clear();
      toks = json::array();
      psum = pc = 0;
      t0 = t1;
    };
    const int nt = whisper_full_n_tokens(g_ctx, i);
    // Timestamps count from where the pass that wrote them starts.
    const double pass = nt ? t0 - (whisper_full_get_token_data(g_ctx, i, 0).tid - beg) * 0.02 : 0;
    for (int t = 0; t < nt; t++) {
      whisper_token_data d = whisper_full_get_token_data(g_ctx, i, t);
      if (p.single_segment && d.id >= beg) line(pass + (d.id - beg) * 0.02);
      if (d.id >= eot) continue;  // special and timestamp tokens
      const char *word = whisper_full_get_token_text(g_ctx, i, t);
      text += word;
      psum += d.plog;
      pc++;
      if (p.token_timestamps)
        toks.push_back({{"text", word}, {"t0", d.t0 / 100.0 + off}, {"t1", d.t1 / 100.0 + off}, {"p", d.p}});
    }
    if (stop.hit && p.single_segment && n == 1) out["cut"] = t0 + off;
    else line(last);
  }
  out["segments"] = segs;
  return out.dump(-1, ' ', false, json::error_handler_t::replace);
}

// In three steps, as the one in the middle may be a promise: the window, what to do with it,
// and what came of that.
static std::vector<float> g_pcm;
static std::string g_text;
static void bring(const emscripten::val &audio, const std::string &opts_json, bool rests) {
  g_pcm = emscripten::convertJSArrayToNumberVector<float>(audio);
  g_text = opts_json;
  g_rests = rests;
  g_rested = emscripten_get_now();
}
extern "C" EMSCRIPTEN_KEEPALIVE void subbot_write(void) {
  g_text = write(g_pcm, json::parse(g_text, nullptr, false));
  g_rests = false;
}
// What the encoder has to do for a window, of `audio_ctx`: all that needs neither the decoder
// nor the words. True when it was not stopped.
extern "C" EMSCRIPTEN_KEEPALIVE void subbot_hear(void) {
  const int ctx = json::parse(g_text).value("audio_ctx", 0);
  const bool heard = g_ctx && !g_pcm.empty() && whisper_subbot_hear(g_ctx, g_pcm.data(), g_pcm.size(), std::min(ctx, whisper_n_audio_ctx(g_ctx)));
  g_text = heard ? "true" : "false";
  g_rests = false;
}
static std::string came() { return g_text; }

static std::string info() {
  json o = {{"version", whisper_version()},
            {"loaded", g_ctx != nullptr},
            {"vad", g_vad},
            {"multilingual", is_multilingual()},
            {"n_audio_ctx", g_ctx ? whisper_n_audio_ctx(g_ctx) : 0},
            {"system", whisper_print_system_info()}};
  return o.dump(-1, ' ', false, json::error_handler_t::replace);
}

static void free_all() {
  if (g_ctx) whisper_free(g_ctx);
  g_ctx = nullptr;
  g_vad = false;
}

EMSCRIPTEN_BINDINGS(subbot) {
  emscripten::function("load_model", &load_model);
  emscripten::function("load_more", &load_more);
  emscripten::function("load_words", &load_words);
  emscripten::function("whole", &whole);
  emscripten::function("load_vad", &load_vad);
  emscripten::function("vad", &vad);
  emscripten::function("bring", &bring);
  emscripten::function("came", &came);
  emscripten::function("info", &info);
  emscripten::function("free_all", &free_all);
  emscripten::function("set_verbose", &set_verbose);
}
