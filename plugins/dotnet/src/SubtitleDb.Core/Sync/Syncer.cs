using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Span = (double From, double To);

namespace SubtitleDb.Core.Sync
{
    /// <summary>What a sync did.</summary>
    public sealed class SyncOutcome
    {
        /// <summary>The re-timed subtitle, or null when it could not be synced.</summary>
        public byte[]? Bytes { get; set; }

        /// <summary>What it was lined up against, or why it was not.</summary>
        public string Said { get; set; } = string.Empty;

        public Placed? Result { get; set; }
    }

    /// <summary>
    /// The SYNCED track: a copy of a downloaded subtitle, marked while it waits, then
    /// lined up against a text subtitle inside the video or against its speech.
    /// </summary>
    public static class Syncer
    {
        /// <summary>At the start of every cue until the sync is done.</summary>
        public const string Marker = "(syncing) ";

        /// <summary>The track's title in the host's subtitle list, from its file name.</summary>
        public const string Title = "SYNCED - TSDb";

        /// <summary>A file no line of which is off by as much as this, in seconds, is on time.</summary>
        private const double Leave = 0.3;

        private static readonly UTF8Encoding StrictUtf8 = new UTF8Encoding(false, true);

        /// <summary><c>video.SYNCED - TSDb.eng.srt</c> in <paramref name="folder"/>.</summary>
        /// <exception cref="ArgumentException"><paramref name="extension"/> is not a subtitle's.</exception>
        public static string PathFor(string folder, string video, string language, string extension)
        {
            var known = SubtitleFile.Extension(extension)
                ?? throw new ArgumentException("not a subtitle format: " + extension, nameof(extension));
            return Path.Combine(folder, Path.GetFileNameWithoutExtension(video) + "." + Title + "." + SubtitleFile.Language(language) + "." + known);
        }

        /// <summary>The subtitle with <see cref="Marker"/> at the start of every cue, in its own encoding.</summary>
        public static byte[] Marked(byte[] subtitle, string extension)
        {
            var (text, encoding) = Decode(subtitle);
            return encoding.GetBytes(SubtitleDoc.Parse(text, extension).Prefix(Marker).Stringify());
        }

        /// <summary>
        /// UTF-16 by its BOM, UTF-8 when it decodes as UTF-8, else Latin-1, which takes
        /// any byte and gives it back unchanged on the way out.
        /// </summary>
        public static (string Text, Encoding Encoding) Decode(byte[] bytes)
        {
            if (bytes.Length >= 2 && ((bytes[0] == 0xFF && bytes[1] == 0xFE) || (bytes[0] == 0xFE && bytes[1] == 0xFF)))
            {
                var utf16 = bytes[0] == 0xFF ? Encoding.Unicode : Encoding.BigEndianUnicode;
                return (utf16.GetString(bytes), utf16);
            }

            try
            {
                return (StrictUtf8.GetString(bytes), StrictUtf8);
            }
            catch (DecoderFallbackException)
            {
                var latin1 = Encoding.GetEncoding(28591);
                return (latin1.GetString(bytes), latin1);
            }
        }

        /// <summary>
        /// Text subtitle streams to line up against, best first: not forced, in
        /// <paramref name="language"/> first, then the default.
        /// </summary>
        public static IReadOnlyList<ProbeStream> ReferenceTracks(MediaInfo info, string? language) =>
            info.Streams
                .Where(s => s.Type == "subtitle" && !s.IsForced && Ffmpeg.TextCodecs.Contains(s.Codec))
                .OrderByDescending(s => language != null && string.Equals(Languages.ToAlpha3(s.Language), Languages.ToAlpha3(language), StringComparison.OrdinalIgnoreCase))
                .ThenByDescending(s => s.IsDefault)
                .ToList();

        /// <summary>
        /// Reference tracks read at most: a second one only matters when the first is a forced
        /// track nobody flagged.
        /// </summary>
        public const int MaxReferenceTracks = 2;

        /// <summary>The default audio stream, else the first.</summary>
        public static ProbeStream? AudioTrack(MediaInfo info) =>
            info.Streams.Where(s => s.Type == "audio").OrderByDescending(s => s.IsDefault).FirstOrDefault();

        /// <summary>
        /// Lines <paramref name="subtitle"/> up with <paramref name="video"/>: against a
        /// text subtitle inside it when <paramref name="withTracks"/>, then against its
        /// speech when <paramref name="withAudio"/>. Bytes is null when neither was sure.
        /// </summary>
        public static async Task<SyncOutcome> RunAsync(
            Ffmpeg ffmpeg,
            string video,
            byte[] subtitle,
            string extension,
            string? language,
            bool withTracks,
            bool withAudio,
            CancellationToken cancellationToken)
        {
            var (text, encoding) = Decode(subtitle);
            var doc = SubtitleDoc.Parse(text, extension);
            var lines = doc.Spoken();
            if (lines.Count == 0)
            {
                return new SyncOutcome { Said = "the subtitle has no cues" };
            }

            var info = await ffmpeg.ProbeAsync(video, cancellationToken).ConfigureAwait(false);
            if (info.Duration <= 0)
            {
                return new SyncOutcome { Said = "the video does not say how long it is" };
            }

            var said = new List<string>();
            if (withTracks)
            {
                var tracks = ReferenceTracks(info, language);
                if (tracks.Count == 0)
                {
                    said.Add("no text subtitle in the video");
                }

                foreach (var track in tracks.Take(MaxReferenceTracks))
                {
                    // Of the first stretches, all of which a whole track would have lines in.
                    int read = 0, some = 0;
                    async Task<IReadOnlyList<Heard>> Hear(IReadOnlyList<Span> stretches)
                    {
                        // A forced track nobody flagged, or one of a part of the film.
                        if (some * 3 < read * 2)
                        {
                            return Array.Empty<Heard>();
                        }

                        var heard = await ffmpeg.LinesAsync(video, info, track, stretches, cancellationToken).ConfigureAwait(false);
                        if (read == 0)
                        {
                            read = heard.Count;
                            some = heard.Count(h => h.Speech.Count > 0);
                        }

                        return heard;
                    }

                    var limits = Limits.ForLines(lines, info.Duration);
                    var found = await Search.RunAsync(lines, info.Duration, Hear, limits).ConfigureAwait(false);
                    var against = "subtitle stream " + track.Index + (track.Language != null ? " (" + track.Language + ")" : string.Empty);
                    if (some * 3 < read * 2)
                    {
                        said.Add(against + " has lines in " + some + " of " + read + " places");
                    }
                    else if (found.Sure >= limits.Enough)
                    {
                        return Done(subtitle, doc, encoding, found, against);
                    }
                    else
                    {
                        said.Add(against + Unsure(found, limits));
                    }
                }
            }

            if (withAudio)
            {
                var audio = AudioTrack(info);
                if (audio == null)
                {
                    said.Add("no audio");
                }
                else
                {
                    async Task<IReadOnlyList<Heard>> Hear(IReadOnlyList<Span> stretches)
                    {
                        var heard = new List<Heard>();
                        foreach (var (from, to) in stretches)
                        {
                            var pcm = await ffmpeg.AudioAsync(video, audio, from, to - from, cancellationToken).ConfigureAwait(false);
                            cancellationToken.ThrowIfCancellationRequested();
                            var speech = Silero.Speech(pcm).Select(s => (from + s.From, from + s.To)).ToList();
                            heard.Add(new Heard(from, from + ((double)pcm.Length / Silero.SampleRate), speech));
                        }

                        return heard;
                    }

                    var limits = new Limits();
                    var found = await Search.RunAsync(lines, info.Duration, Hear, limits).ConfigureAwait(false);
                    if (found.Sure >= limits.Enough)
                    {
                        return Done(subtitle, doc, encoding, found, "the audio");
                    }

                    said.Add("the audio" + Unsure(found, limits));
                }
            }

            return new SyncOutcome { Said = string.Join(", ", said) };
        }

        private static string Unsure(Placed found, Limits limits) =>
            string.Format(
                CultureInfo.InvariantCulture,
                found.Strange >= limits.Sure ? " is of another film or cut ({0:0.00})" : " matched with confidence {1:0.00}",
                found.Strange,
                found.Sure);

        private static SyncOutcome Done(byte[] subtitle, SubtitleDoc doc, Encoding encoding, Placed found, string against)
        {
            var off = 0d;
            var moved = doc.Retime(line =>
            {
                var at = found.Put(line);
                off = Math.Max(off, at == null ? Leave : Math.Abs(at.Value.From - line.From));
                return at;
            });
            var onTime = off < Leave;
            var shifts = found.Parts.Select((p, i) => string.Format(
                CultureInfo.InvariantCulture, i > 0 ? "{0:0.00} s from {1} on" : "{0:0.00} s", p.Shift, SubtitleDoc.FormatVttTime(p.From)));
            return new SyncOutcome
            {
                Bytes = onTime ? subtitle : encoding.GetBytes(moved.Stringify()),
                Result = found,
                Said = string.Format(
                    CultureInfo.InvariantCulture,
                    onTime ? "lined up against {0}: already on time, confidence {4:0.00}" : "lined up against {0}: shift {1}, speed {2:0.00000}, {3} lines taken out, confidence {4:0.00}",
                    against,
                    string.Join(", ", shifts),
                    found.Rate,
                    doc.Cues.Count - moved.Cues.Count,
                    found.Sure),
            };
        }
    }
}
