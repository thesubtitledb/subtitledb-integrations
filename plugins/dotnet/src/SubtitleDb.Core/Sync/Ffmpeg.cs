using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Span = (double From, double To);

namespace SubtitleDb.Core.Sync
{
    /// <summary>A stream of a media file, as ffprobe lists it.</summary>
    public sealed class ProbeStream
    {
        public int Index { get; set; }

        /// <summary>audio, subtitle, video.</summary>
        public string Type { get; set; } = string.Empty;

        public string Codec { get; set; } = string.Empty;

        public int Channels { get; set; }

        public string? Language { get; set; }

        public bool IsDefault { get; set; }

        public bool IsForced { get; set; }
    }

    public sealed class MediaInfo
    {
        public double Duration { get; set; }

        /// <summary>The first time in the file, which players show as 0.</summary>
        public double Start { get; set; }

        public IReadOnlyList<ProbeStream> Streams { get; set; } = Array.Empty<ProbeStream>();
    }

    /// <summary>
    /// The host's own ffmpeg and ffprobe, which every media server ships. Only what the
    /// sync needs: the streams, a stretch of one audio stream as 16 kHz mono, and when the
    /// lines of a text subtitle stream are shown.
    /// </summary>
    public sealed class Ffmpeg
    {
        /// <summary>Subtitle codecs that are text: one packet for each line, with its time.</summary>
        public static readonly string[] TextCodecs = { "subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text" };

        /// <summary>
        /// ffmpeg goes by what is in a file and not by its name, and one that is a list has it
        /// open others. So a video is read as one of these. The same as packages/server/src/media.ts.
        /// </summary>
        private const string Films =
            "aac,ac3,aiff,amr,ape,asf,au,av1,avi,caf,dsf,dss,dts,dtshd,dv,eac3,evc,flac,flv,g722,gsm,gxf,"
            + "h264,hevc,iff,ivf,loas,m4v,matroska,mlp,mov,mp3,mpc,mpc8,mpeg,mpegts,mpegvideo,mxf,nsv,nut,"
            + "nuv,obu,ogg,oma,pva,rm,swf,tak,truehd,tta,ty,vc1,vivo,voc,vvc,w64,wav,wtv,wv";

        /// <summary>The lines of a stream are WebVTT, and it is not opened without them.</summary>
        private const string Streams = Films + ",hls,dash,webvtt,live_flv,rtsp,rtp";

        private readonly string _ffmpeg;
        private readonly string _ffprobe;

        public Ffmpeg(string ffmpeg, string ffprobe)
        {
            _ffmpeg = ffmpeg;
            _ffprobe = ffprobe;
        }

        public async Task<MediaInfo> ProbeAsync(string video, CancellationToken cancellationToken)
        {
            var json = await RunAsync(
                _ffprobe,
                new[] { "-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-format_whitelist", Formats(video), video },
                BytesAsync,
                cancellationToken).ConfigureAwait(false);
            return ParseProbe(json);
        }

        /// <summary>What <paramref name="video"/> is read as: a stream too where it is an address or has the name of one.</summary>
        private static string Formats(string video) =>
            video.IndexOf("://", StringComparison.Ordinal) > 0
            || new[] { ".m3u8", ".m3u", ".mpd" }.Any(e => video.EndsWith(e, StringComparison.OrdinalIgnoreCase))
                ? Streams
                : Films;

        internal static MediaInfo ParseProbe(byte[] json)
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            var info = new MediaInfo();
            if (root.TryGetProperty("format", out var format))
            {
                info.Duration = Seconds(Str(format, "duration")) ?? 0;
                info.Start = Seconds(Str(format, "start_time")) ?? 0;
            }

            var streams = new List<ProbeStream>();
            if (root.TryGetProperty("streams", out var list))
            {
                foreach (var s in list.EnumerateArray())
                {
                    var stream = new ProbeStream
                    {
                        Index = s.GetProperty("index").GetInt32(),
                        Type = Str(s, "codec_type") ?? string.Empty,
                        Codec = Str(s, "codec_name") ?? string.Empty,
                        Channels = s.TryGetProperty("channels", out var ch) && ch.ValueKind == JsonValueKind.Number ? ch.GetInt32() : 0,
                    };
                    if (s.TryGetProperty("tags", out var tags))
                    {
                        stream.Language = Str(tags, "language");

                        // Many releases title a forced track so and leave its flag unset.
                        stream.IsForced |= (Str(tags, "title") ?? string.Empty).IndexOf("forced", StringComparison.OrdinalIgnoreCase) >= 0;
                    }

                    if (s.TryGetProperty("disposition", out var disp))
                    {
                        stream.IsDefault = Flag(disp, "default");
                        stream.IsForced |= Flag(disp, "forced");
                    }

                    streams.Add(stream);
                }
            }

            info.Streams = streams;
            return info;
        }

        /// <summary>
        /// <paramref name="seconds"/> of audio from <paramref name="start"/>, 16 kHz mono.
        /// From 5 channels up only the centre one, where films put the dialogue: mixed
        /// down with music and effects, Silero found a third of the speech on the bench.
        /// Where the stream has no sound there is silence: it may begin after the picture.
        /// </summary>
        public async Task<float[]> AudioAsync(string video, ProbeStream stream, double start, double seconds, CancellationToken cancellationToken)
        {
            IEnumerable<string> Args(bool centre) => new[]
            {
                "-nostdin", "-v", "error",

                // Or the first sound of a recording that has none at its start is put there.
                "-dts_delta_threshold", "100000",
                "-ss", start.ToString("0.###", CultureInfo.InvariantCulture),
                "-t", seconds.ToString("0.###", CultureInfo.InvariantCulture),
                "-format_whitelist", Formats(video), "-i", video,
                "-map", "0:" + stream.Index.ToString(CultureInfo.InvariantCulture),
            }
            .Concat(new[] { "-af", (centre ? "pan=mono|c0=FC," : string.Empty) + "aresample=16000:async=1:first_pts=0" })
            .Concat(new[] { "-ac", "1", "-f", "s16le", "-" });

            var pcm = Array.Empty<byte>();
            if (stream.Channels >= 5)
            {
                try
                {
                    pcm = await RunAsync(_ffmpeg, Args(true), BytesAsync, cancellationToken).ConfigureAwait(false);
                }
                catch (IOException)
                {
                    // A layout with no centre channel; the plain mix will do.
                }
            }

            // Nothing at all in the centre: some old films have their stereo in a 5.1 track.
            if (pcm.All(b => b == 0))
            {
                pcm = await RunAsync(_ffmpeg, Args(false), BytesAsync, cancellationToken).ConfigureAwait(false);
            }

            // Longer than asked: the sound went from stereo to 5.1 in here, as in recordings, and
            // the filter began its clock again. Nothing after that is where it belongs.
            if (pcm.Length > (seconds + 0.5) * 2 * Silero.SampleRate)
            {
                return Array.Empty<float>();
            }

            var o = new float[pcm.Length / 2];
            for (var i = 0; i < o.Length; i++)
            {
                o[i] = (short)(pcm[2 * i] | (pcm[(2 * i) + 1] << 8)) / 32768f;
            }

            return o;
        }

        /// <summary>
        /// When lines of a text subtitle stream are shown in these stretches of the video. Only
        /// the stretches are read, and all by one ffprobe: it lists the packets of every stream,
        /// so it stops at the end of a stretch even when this one has no line for an hour.
        /// </summary>
        public async Task<IReadOnlyList<Heard>> LinesAsync(string video, MediaInfo info, ProbeStream stream, IReadOnlyList<Span> stretches, CancellationToken cancellationToken)
        {
            // A line may have begun some seconds before the stretch, and a packet may come late.
            string At(double t) => Math.Max(0, t + info.Start).ToString("0.###", CultureInfo.InvariantCulture);
            var packets = await RunAsync(
                _ffprobe,
                new[]
                {
                    "-v", "error", "-read_intervals", string.Join(",", stretches.Select(s => At(s.From - 5) + "%" + At(s.To + 1))),
                    "-show_entries", "packet=stream_index,pts_time,duration_time,size", "-of", "csv=p=0", "-format_whitelist", Formats(video), video,
                },
                output => RowsAsync(output, stream.Index.ToString(CultureInfo.InvariantCulture) + ","),
                cancellationToken).ConfigureAwait(false);
            var lines = SubtitleDoc.OneAtATime(packets
                .Select(row => row.Split(','))

                // In MP4 a packet of two bytes is the pause between two lines.
                .Where(p => p.Length > 3 && !(stream.Codec == "mov_text" && p[3] == "2"))
                .Select(p => (From: Seconds(p[1]) - info.Start, For: Seconds(p[2])))
                .Where(l => l.From != null && l.For > 0)
                .Select(l => (From: l.From!.Value, To: l.From.Value + l.For!.Value))
                .OrderBy(l => l.From));
            return stretches.Select(s => new Heard(
                s.From,
                s.To,
                lines.Where(l => l.To > s.From && l.From < s.To).Select(l => (Math.Max(l.From, s.From), Math.Min(l.To, s.To))).ToList())).ToList();
        }

        /// <summary>Runs a program and returns what <paramref name="read"/> made of its output; IOException when it fails.</summary>
        private static async Task<T> RunAsync<T>(string program, IEnumerable<string> args, Func<Stream, Task<T>> read, CancellationToken cancellationToken)
        {
            var info = new ProcessStartInfo(program, string.Join(" ", args.Select(Quote)))
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                RedirectStandardInput = false,
                CreateNoWindow = true,
            };

            using var process = new Process { StartInfo = info };
            try
            {
                process.Start();
            }
            catch (Exception err) when (!(err is OperationCanceledException))
            {
                throw new IOException(program + " did not start: " + err.Message, err);
            }

            try
            {
                // Low priority: this runs beside playback, and a stutter costs more than a slower sync.
                process.PriorityClass = ProcessPriorityClass.BelowNormal;
            }
            catch (Exception)
            {
                // Not allowed here; it runs at the normal priority.
            }

            var cancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using (cancellationToken.Register(() =>
            {
                Kill(process);
                cancelled.TrySetResult(true);
            }))
            {
                // Not waited for once it is cancelled: a program may leave another one behind
                // that keeps its output open.
                var errors = process.StandardError.ReadToEndAsync();
                var reading = read(process.StandardOutput.BaseStream);
                await Task.WhenAny(Task.WhenAll(reading, errors), cancelled.Task).ConfigureAwait(false);
                cancellationToken.ThrowIfCancellationRequested();
                var output = await reading.ConfigureAwait(false);
                await errors.ConfigureAwait(false);
                process.WaitForExit();
                if (process.ExitCode != 0)
                {
                    var said = errors.Result.Trim();
                    throw new IOException(Path.GetFileName(program) + " exited " + process.ExitCode.ToString(CultureInfo.InvariantCulture)
                        + (said.Length > 0 ? ": " + said.Split('\n').Last().Trim() : string.Empty));
                }

                return output;
            }
        }

        private static async Task<byte[]> BytesAsync(Stream output)
        {
            var bytes = new MemoryStream();
            await output.CopyToAsync(bytes).ConfigureAwait(false);
            return bytes.ToArray();
        }

        /// <summary>The rows that begin with <paramref name="start"/>. A film has thousands of others for each second.</summary>
        private static async Task<List<string>> RowsAsync(Stream output, string start)
        {
            var rows = new List<string>();
            using var reader = new StreamReader(output, Encoding.ASCII);
            while (await reader.ReadLineAsync().ConfigureAwait(false) is { } row)
            {
                if (row.StartsWith(start, StringComparison.Ordinal))
                {
                    rows.Add(row);
                }
            }

            return rows;
        }

        /// <summary>One argument quoted the way both the Windows C runtime and .NET on Linux split them.</summary>
        internal static string Quote(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"', '\\' }) < 0)
            {
                return arg;
            }

            var sb = new StringBuilder("\"");
            var slashes = 0;
            foreach (var c in arg)
            {
                if (c == '\\')
                {
                    slashes++;
                    continue;
                }

                sb.Append('\\', c == '"' ? (slashes * 2) + 1 : slashes);
                slashes = 0;
                sb.Append(c);
            }

            sb.Append('\\', slashes * 2);
            return sb.Append('"').ToString();
        }

        private static void Kill(Process process)
        {
            try
            {
                if (!process.HasExited)
                {
                    process.Kill();
                }
            }
            catch (Exception)
            {
                // Gone already.
            }
        }

        private static string? Str(JsonElement e, string name) =>
            e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

        /// <summary>A number as ffprobe writes it, null for "N/A".</summary>
        private static double? Seconds(string? s) =>
            double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var t) ? t : null;

        private static bool Flag(JsonElement e, string name) =>
            e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.GetInt32() != 0;
    }
}
