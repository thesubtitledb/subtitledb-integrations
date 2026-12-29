using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace SubtitleDb.Core
{
    /// <summary>A request that reached the API and came back not-OK.</summary>
    public sealed class SubtitleDbException : Exception
    {
        public SubtitleDbException(string message, HttpStatusCode? status = null)
            : base(message)
        {
            Status = status;
        }

        public HttpStatusCode? Status { get; }

        /// <summary>400 and 404 mean "this rung does not apply", not "give up".</summary>
        public bool Fallthrough =>
            Status == HttpStatusCode.NotFound || Status == HttpStatusCode.BadRequest;
    }

    /// <summary>
    /// The SubtitleDB open API. No key and no account, so there is nothing to
    /// configure but the base URL, which exists so a test can point somewhere else.
    /// </summary>
    /// <remarks>
    /// Both hosts hand plugins an <see cref="HttpClient"/> (Jellyfin through
    /// IHttpClientFactory, Emby through IHttpClient's inner one), so this takes one
    /// rather than owning a socket pool of its own.
    /// </remarks>
    public sealed class SubtitleDbClient
    {
        public const string DefaultApiBase = "https://api.thesubtitledb.org";

        private static readonly TimeSpan RetryBase = TimeSpan.FromMilliseconds(300);
        private static readonly TimeSpan MaxBackoff = TimeSpan.FromSeconds(8);

        private const int MaxRedirects = 5;

        /// <summary>The most bytes of one answer that are read, counted after decompression.</summary>
        internal const int MaxBody = 20 * 1024 * 1024;

        /// <summary>Its hosts work together: the API sends a download on to the files host.</summary>
        private const string OurDomain = "thesubtitledb.org";

        private static readonly JsonSerializerOptions Json = new JsonSerializerOptions
        {
            PropertyNameCaseInsensitive = true,
        };

        // The hosts' clients follow a redirect before saying where they landed, which is
        // after the request to somewhere else has been made. Downloads go through one
        // that never follows, so each redirect is checked before it is requested.
        private static readonly Lazy<HttpClient> NoRedirects = new Lazy<HttpClient>(() =>
            new HttpClient(new HttpClientHandler
            {
                AllowAutoRedirect = false,
                AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
            })
            {
                Timeout = TimeSpan.FromSeconds(30),
            });

        private readonly HttpClient _http;
        private readonly HttpClient? _downloads;
        private readonly Random _jitter = new Random();

        /// <param name="http">The host's client, for the API.</param>
        /// <param name="apiBase">The API, when a test points somewhere else.</param>
        /// <param name="client">The plugin's name, for our logs: jellyfin or emby.</param>
        /// <param name="downloads">A client that does not follow redirects, when a test needs one.</param>
        public SubtitleDbClient(
            HttpClient http,
            string? apiBase = null,
            string? client = null,
            HttpClient? downloads = null)
        {
            _http = http ?? throw new ArgumentNullException(nameof(http));
            _downloads = downloads;
            ApiBase = (apiBase ?? DefaultApiBase).TrimEnd('/');
            ClientName = string.IsNullOrWhiteSpace(client) ? "subtitledb-plugin" : client!;
        }

        public string ApiBase { get; }

        /// <summary>Sent as a query parameter, not a header: names the plugin in our logs.</summary>
        public string ClientName { get; }

        /// <summary>The User-Agent a download is made with: the plugin and its version.</summary>
        public string UserAgent => UserAgentFor(ClientName);

        public int Retries { get; set; } = 2;

        /// <summary>
        /// The longest one request may take, first byte to last. The hosts' own clients
        /// wait far longer (Jellyfin's 100 s), and a search that hangs that long looks
        /// like a server that has stopped.
        /// </summary>
        public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(15);

        /// <summary>Delay between attempts. A test sets it to zero.</summary>
        public Func<TimeSpan, CancellationToken, Task> Delay { get; set; } = (d, ct) => Task.Delay(d, ct);

        // The lookup surface: one identifier in, the whole title back as one bundle.
        // tmdb is the headline key; by-imdb sits beside it, first-class and the same
        // bundle shape, because media servers identify content by IMDb id. by-title
        // resolves free text server-side, so no ranked list of titles crosses the wire.
        // Every verb drills to a season or episode when the caller passes the numbers.

        public Task<LookupBundle> ByTmdbAsync(
            long tmdb,
            int? season,
            int? episode,
            string? language,
            int limit,
            int offset,
            CancellationToken cancellationToken)
        {
            return ByTmdbAsync(tmdb, season, episode, null, language, limit, offset, cancellationToken);
        }

        /// <summary>
        /// By TMDB id, with the numbering it is in: "movie" or "tv", which picks the typed
        /// path. TMDB numbers films and shows apart, so one id can be both. A season or
        /// episode means "tv". With neither, the untyped path, kept for existing callers,
        /// prefers the film.
        /// </summary>
        public Task<LookupBundle> ByTmdbAsync(
            long tmdb,
            int? season,
            int? episode,
            string? mediaType,
            string? language,
            int limit,
            int offset,
            CancellationToken cancellationToken)
        {
            var type = mediaType ?? (season.HasValue || episode.HasValue ? "tv" : null);
            var drill = type == "movie" ? string.Empty : Drill(season, episode);
            var typed = type == "movie" || type == "tv" ? type + "/" : string.Empty;
            return GetAsync<LookupBundle>(
                "/v1/by-tmdb/" + typed + tmdb.ToString(CultureInfo.InvariantCulture) + drill,
                PageParameters(language, limit, offset),
                cancellationToken);
        }

        public Task<LookupBundle> ByImdbAsync(
            string imdb,
            int? season,
            int? episode,
            string? language,
            int limit,
            int offset,
            CancellationToken cancellationToken)
        {
            return GetAsync<LookupBundle>(
                "/v1/by-imdb/" + ImdbDigits(imdb) + Drill(season, episode),
                PageParameters(language, limit, offset),
                cancellationToken);
        }

        public Task<LookupBundle> ByTitleAsync(
            string query,
            int? season,
            int? episode,
            string? language,
            int limit,
            int offset,
            CancellationToken cancellationToken)
        {
            // Free text goes in a query parameter, not the path: title text carries
            // dots and slashes a path segment cannot.
            var parameters = PageParameters(language, limit, offset);
            parameters["q"] = query;
            return GetAsync<LookupBundle>(
                "/v1/by-title" + Drill(season, episode), parameters, cancellationToken);
        }

        /// <summary>
        /// Look up the title a single subtitle belongs to, by its <see cref="SubtitleRow.FileId"/>. The bundle carries
        /// that one file in <see cref="LookupBundle.Subtitle"/>, with its download_url.
        /// </summary>
        public async Task<LookupBundle> BySubidAsync(string id, CancellationToken cancellationToken)
        {
            if (!IsFileId(id))
            {
                throw new ArgumentException("not a SubtitleDB id: " + id, nameof(id));
            }

            var bundle = await GetAsync<LookupBundle>("/v1/by-subid/" + id, null, cancellationToken).ConfigureAwait(false);
            if (bundle.Subtitle != null)
            {
                // The host saves the file under this extension.
                bundle.Subtitle.Format = SubtitleFile.Extension(bundle.Subtitle.Format)
                    ?? throw new SubtitleDbException("subtitle " + id + " is in a format that is not known here");
            }

            return bundle;
        }

        /// <summary>A file's code (22 URL-safe characters) or its number, and nothing else.</summary>
        public static bool IsFileId(string? id)
        {
            if (string.IsNullOrEmpty(id) || id!.Trim('0').Length == 0)
            {
                return false;
            }

            return id.All(c => c >= '0' && c <= '9')
                ? id.Length <= 10
                : id.Length == 22 && id.All(c =>
                    (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_');
        }

        /// <summary>The <c>/season/:s[/episode/:e]</c> suffix a series lookup narrows with, or ''.</summary>
        private static string Drill(int? season, int? episode)
        {
            if (!season.HasValue)
            {
                return string.Empty;
            }

            var path = "/season/" + season.Value.ToString(CultureInfo.InvariantCulture);
            return episode.HasValue
                ? path + "/episode/" + episode.Value.ToString(CultureInfo.InvariantCulture)
                : path;
        }

        /// <summary>
        /// Fetch the bytes from a download_url the API published.
        /// </summary>
        /// <remarks>
        /// The URL is used as published rather than rebuilt: it redirects to wherever
        /// the file currently lives, and that address is not ours to store. Only our
        /// own hosts are asked, and each redirect is checked before it is followed, so
        /// a download cannot be turned into a request to somewhere else.
        /// </remarks>
        public async Task<byte[]> DownloadAsync(string url, CancellationToken cancellationToken)
        {
            if (!IsOurs(url))
            {
                throw HostRefused(url);
            }

            byte[] bytes;
            try
            {
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
                {
                    timeout.CancelAfter(Timeout);
                    bytes = await FetchAsync(new Uri(WithClient(url)), timeout.Token).ConfigureAwait(false);
                }
            }
            catch (HttpRequestException err)
            {
                throw new SubtitleDbException("cannot download " + url + ": " + err.Message);
            }
            catch (IOException err)
            {
                // The connection broke off while the body was being read.
                throw new SubtitleDbException("cannot download " + url + ": " + err.Message);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                throw new SubtitleDbException("cannot download " + url + ": timed out");
            }

            var refused = NotASubtitle(bytes);
            if (refused != null)
            {
                // A captive portal or an error page can answer 200 as well. Saved as a
                // subtitle it shows nothing, and the host would say it worked.
                throw new SubtitleDbException(url + " sent " + refused + ", not a subtitle");
            }

            return bytes;
        }

        private SubtitleDbException HostRefused(string url)
        {
            var host = Uri.TryCreate(url, UriKind.Absolute, out var target) ? target.Scheme + "://" + target.Authority : url;
            return new SubtitleDbException("the API address is " + ApiBase + ", so downloads from " + host + " are refused");
        }

        private async Task<byte[]> FetchAsync(Uri next, CancellationToken cancellationToken)
        {
            var http = _downloads ?? NoRedirects.Value;
            for (var hop = 0; hop <= MaxRedirects; hop++)
            {
                using (var request = new HttpRequestMessage(HttpMethod.Get, next))
                {
                    request.Headers.TryAddWithoutValidation("Accept", "*/*");
                    request.Headers.TryAddWithoutValidation("User-Agent", UserAgent);
                    using (var response = await http
                        .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken)
                        .ConfigureAwait(false))
                    {
                        var status = (int)response.StatusCode;
                        var location = response.Headers.Location;
                        if (status >= 300 && status < 400 && location != null)
                        {
                            // The header as sent, resolved against the address asked: on
                            // Linux a relative "/path" parses as an absolute file:// URI.
                            next = new Uri(next, location.OriginalString);
                            if (!IsOurs(next.AbsoluteUri))
                            {
                                throw HostRefused(next.AbsoluteUri);
                            }

                            continue;
                        }

                        if (!response.IsSuccessStatusCode)
                        {
                            throw new SubtitleDbException("download failed: " + status, response.StatusCode);
                        }

                        return await ReadAsync(response.Content, cancellationToken).ConfigureAwait(false);
                    }
                }
            }

            throw new SubtitleDbException("download redirected more than " + MaxRedirects + " times");
        }

        /// <summary>A body, up to <see cref="MaxBody"/>.</summary>
        private static async Task<byte[]> ReadAsync(HttpContent content, CancellationToken cancellationToken)
        {
            using (var stream = await content.ReadAsStreamAsync().ConfigureAwait(false))
            using (var body = new MemoryStream())
            {
                var chunk = new byte[81920];
                int read;
                while ((read = await stream.ReadAsync(chunk, 0, chunk.Length, cancellationToken).ConfigureAwait(false)) > 0)
                {
                    if (body.Length + read > MaxBody)
                    {
                        throw new SubtitleDbException("the answer is larger than " + (MaxBody / 1024 / 1024) + " MB");
                    }

                    body.Write(chunk, 0, read);
                }

                return body.ToArray();
            }
        }

        private static async Task<string> ReadTextAsync(HttpContent content, CancellationToken cancellationToken)
        {
            var body = await ReadAsync(content, cancellationToken).ConfigureAwait(false);
            using (var reader = new StreamReader(new MemoryStream(body)))
            {
                return reader.ReadToEnd();
            }
        }

        /// <summary>
        /// "nothing" for a body that is empty or blank, "a web page" for HTML, and null
        /// for anything else.
        /// </summary>
        internal static string? NotASubtitle(byte[] bytes)
        {
            var start = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
            while (start < bytes.Length && (bytes[start] == ' ' || (bytes[start] >= 9 && bytes[start] <= 13)))
            {
                start++;
            }

            if (start == bytes.Length)
            {
                return "nothing";
            }

            var head = System.Text.Encoding.ASCII
                .GetString(bytes, start, Math.Min(15, bytes.Length - start))
                .ToLowerInvariant();
            return head.StartsWith("<!doctype html", StringComparison.Ordinal)
                || head.StartsWith("<html", StringComparison.Ordinal)
                ? "a web page"
                : null;
        }

        /// <summary>
        /// "subtitledb-jellyfin/0.4.2 (+https://thesubtitledb.org)": the plugin, and the
        /// version every assembly in this build carries.
        /// </summary>
        public static string UserAgentFor(string client)
        {
            var v = typeof(SubtitleDbClient).Assembly.GetName().Version;
            return string.Format(
                CultureInfo.InvariantCulture,
                "subtitledb-{0}/{1}.{2}.{3} (+https://thesubtitledb.org)",
                client,
                v?.Major ?? 0,
                v?.Minor ?? 0,
                Math.Max(v?.Build ?? 0, 0));
        }

        /// <summary>
        /// The download_url with the plugin's name on it, as a lookup carries it, so a
        /// download can be put down to the plugin that made it.
        /// </summary>
        internal string WithClient(string url)
        {
            var hash = url.IndexOf('#');
            var head = hash < 0 ? url : url.Substring(0, hash);
            var tail = hash < 0 ? string.Empty : url.Substring(hash);
            var separator = head.IndexOf('?') < 0 ? "?" : "&";
            return head + separator + "client=" + Uri.EscapeDataString(ClientName) + tail;
        }

        private static Dictionary<string, string?> PageParameters(string? language, int limit, int offset)
        {
            return new Dictionary<string, string?>
            {
                // One code per request. lang does take up to 16 comma separated codes
                // now, but the callers here fan out instead; see Finder.
                { "lang", language },
                { "limit", limit.ToString(CultureInfo.InvariantCulture) },
                // Left off the first page, so its address is the one it always was.
                { "offset", offset > 0 ? offset.ToString(CultureInfo.InvariantCulture) : null },
            };
        }

        internal string BuildUrl(string path, IDictionary<string, string?>? parameters)
        {
            var query = new List<string>();
            if (parameters != null)
            {
                foreach (var pair in parameters)
                {
                    if (string.IsNullOrEmpty(pair.Value))
                    {
                        continue;
                    }

                    query.Add(Uri.EscapeDataString(pair.Key) + "=" + Uri.EscapeDataString(pair.Value!));
                }
            }

            query.Add("client=" + Uri.EscapeDataString(ClientName));
            return ApiBase + path + "?" + string.Join("&", query);
        }

        private async Task<T> GetAsync<T>(
            string path,
            IDictionary<string, string?>? parameters,
            CancellationToken cancellationToken)
        {
            var url = BuildUrl(path, parameters);
            SubtitleDbException? last = null;

            for (var attempt = 0; attempt <= Retries; attempt++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                HttpResponseMessage? response = null;
                var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                try
                {
                    timeout.CancelAfter(Timeout);
                    using (var request = new HttpRequestMessage(HttpMethod.Get, url))
                    {
                        request.Headers.TryAddWithoutValidation("Accept", "application/json");
                        // Our own agent, not the host client's ("Jellyfin-Server/10.11.11").
                        request.Headers.TryAddWithoutValidation("User-Agent", UserAgent);
                        response = await _http
                            .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token)
                            .ConfigureAwait(false);
                    }

                    if (response.IsSuccessStatusCode)
                    {
                        var body = await ReadTextAsync(response.Content, timeout.Token).ConfigureAwait(false);
                        var parsed = JsonSerializer.Deserialize<T>(body, Json);
                        if (parsed == null)
                        {
                            throw new SubtitleDbException("the API sent an empty body");
                        }

                        return parsed;
                    }

                    var status = response.StatusCode;
                    var message = await ErrorMessageAsync(response, timeout.Token).ConfigureAwait(false);

                    // A 4xx other than 429 says the same thing however many times we ask.
                    if ((int)status < 500 && status != (HttpStatusCode)429)
                    {
                        throw new SubtitleDbException(message, status);
                    }

                    last = new SubtitleDbException(message, status);
                    if (attempt < Retries)
                    {
                        await Delay(Backoff(attempt, RetryAfter(response)), cancellationToken)
                            .ConfigureAwait(false);
                    }
                }
                catch (Exception err) when (err is HttpRequestException || err is IOException)
                {
                    // An IOException is a connection that broke off in the body.
                    last = new SubtitleDbException("cannot reach " + ApiBase + ": " + err.Message);
                    if (attempt < Retries)
                    {
                        await Delay(Backoff(attempt, null), cancellationToken).ConfigureAwait(false);
                    }
                }
                catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                {
                    // Ours or the host client's timeout. Either is an API that did not
                    // answer, which is worth another try, not a stack trace.
                    last = new SubtitleDbException("cannot reach " + ApiBase + ": timed out");
                    if (attempt < Retries)
                    {
                        await Delay(Backoff(attempt, null), cancellationToken).ConfigureAwait(false);
                    }
                }
                catch (JsonException err)
                {
                    throw new SubtitleDbException("the API sent something that is not JSON: " + err.Message);
                }
                finally
                {
                    response?.Dispose();
                    timeout.Dispose();
                }
            }

            throw last ?? new SubtitleDbException("request failed");
        }

        private static async Task<string> ErrorMessageAsync(HttpResponseMessage response, CancellationToken cancellationToken)
        {
            try
            {
                var body = await ReadTextAsync(response.Content, cancellationToken).ConfigureAwait(false);
                using (var document = JsonDocument.Parse(body))
                {
                    var root = document.RootElement;
                    if (root.TryGetProperty("message", out var message) && message.ValueKind == JsonValueKind.String)
                    {
                        return message.GetString() ?? string.Empty;
                    }

                    if (root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String)
                    {
                        return error.GetString() ?? string.Empty;
                    }
                }
            }
            catch (JsonException)
            {
                // A body that is not JSON is still an error; the status carries it.
            }

            return "HTTP " + (int)response.StatusCode;
        }

        private static TimeSpan? RetryAfter(HttpResponseMessage response)
        {
            var delta = response.Headers.RetryAfter?.Delta;
            if (delta.HasValue)
            {
                return delta;
            }

            var date = response.Headers.RetryAfter?.Date;
            return date.HasValue ? date.Value - DateTimeOffset.UtcNow : (TimeSpan?)null;
        }

        /// <summary>
        /// Honour Retry-After, else exponential backoff with full jitter. The jitter is
        /// not decoration: a media server scanning a library asks about many files at
        /// once, and un-jittered backoff marches all of them into the next wall together.
        /// </summary>
        private TimeSpan Backoff(int attempt, TimeSpan? retryAfter)
        {
            if (retryAfter.HasValue && retryAfter.Value > TimeSpan.Zero)
            {
                return retryAfter.Value < MaxBackoff ? retryAfter.Value : MaxBackoff;
            }

            var ceiling = TimeSpan.FromTicks(Math.Min(RetryBase.Ticks * (1L << attempt), MaxBackoff.Ticks));
            lock (_jitter)
            {
                return TimeSpan.FromTicks((long)(_jitter.NextDouble() * ceiling.Ticks));
            }
        }

        /// <summary>The API takes either spelling; the digits leave nothing to slip.</summary>
        internal static string ImdbDigits(string? value)
        {
            var text = (value ?? string.Empty).Trim().ToLowerInvariant();
            return text.StartsWith("tt", StringComparison.Ordinal) ? text.Substring(2) : text;
        }

        /// <summary>True for the API host and the files host it redirects to, nothing else.</summary>
        internal bool IsOurs(string url)
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out var target) ||
                !Uri.TryCreate(ApiBase, UriKind.Absolute, out var api))
            {
                return false;
            }

            if (target.Scheme != Uri.UriSchemeHttps && target.Scheme != Uri.UriSchemeHttp)
            {
                return false;
            }

            // Never from https down to http.
            if (string.Equals(target.Host, api.Host, StringComparison.OrdinalIgnoreCase))
            {
                return target.Scheme == Uri.UriSchemeHttps || target.Scheme == api.Scheme;
            }

            // api.thesubtitledb.org redirects to files.thesubtitledb.org. Both are
            // ours; the split exists so a rate limit on one is not sidestepped. A mirror
            // has the one host its address names.
            return target.Scheme == Uri.UriSchemeHttps && IsOurDomain(api.Host) && IsOurDomain(target.Host);
        }

        private static bool IsOurDomain(string host)
        {
            return string.Equals(host, OurDomain, StringComparison.OrdinalIgnoreCase)
                || host.EndsWith("." + OurDomain, StringComparison.OrdinalIgnoreCase);
        }
    }
}
