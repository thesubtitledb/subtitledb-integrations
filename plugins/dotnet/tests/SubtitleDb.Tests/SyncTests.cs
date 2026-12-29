using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using SubtitleDb.Core.Sync;
using Xunit;
using Span = (double From, double To);

namespace SubtitleDb.Tests
{
    /// <summary>The SYNCED track: parse and rewrite, line up, and the whole job through ffmpeg.</summary>
    public sealed class SyncTests
    {
        private const string Srt = "\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hello</i>\r\nthere\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nBye\r\n";

        [Fact]
        public void A_retimed_srt_differs_only_in_its_times()
        {
            var doc = SubtitleDoc.Parse(Srt, "srt");
            var moved = doc.Retime(By(1.25)).Stringify();

            Assert.Equal(Srt.Replace("00:00:01,000 --> 00:00:02,500", "00:00:02,250 --> 00:00:03,750").Replace("00:00:03,000 --> 00:00:04,000", "00:00:04,250 --> 00:00:05,250"), moved);
        }

        [Theory]
        [InlineData("srt", "1\n00:00:01,000 --> 00:00:02,000\nOne\n\n", "2\n00:00:03,000 --> 00:00:04,000\nTwo\nmore\n\n", "3\n00:00:05,000 --> 00:00:06,000\nThree\n")]
        [InlineData("srt", "00:00:01,000 --> 00:00:02,000\nNo blank rows\n", "00:00:03,000 --> 00:00:04,000\nTwo\n", "00:00:05,000 --> 00:00:06,000\nThree\n")]
        [InlineData("vtt", "WEBVTT\n\nNOTE kept\n\n", "name\n00:00:03.000 --> 00:00:04.000 line:0\nTwo\n\n", "00:00:05.000 --> 00:00:06.000\nThree\n")]
        [InlineData("ass", "[Events]\nFormat: Layer, Start, End, Text\nDialogue: 0,0:00:01.00,0:00:02.00,One\n", "Dialogue: 0,0:00:03.00,0:00:04.00,Two, more\n", "")]
        public void A_line_taken_out_goes_with_all_its_rows(string format, string before, string line, string after)
        {
            var doc = SubtitleDoc.Parse(before + line + after, format);

            Assert.Equal(before + after, doc.Retime(l => l.From == 3 ? null : l).Stringify());
        }

        [Fact]
        public void An_srt_with_no_blank_rows_and_short_times_is_read_cue_by_cue()
        {
            var doc = SubtitleDoc.Parse("1\n0:0:1,5 --> 0:0:2,0\nOne\n2\n0:01:31,391 --> 0:01:33,0\nTwo\n", "srt");

            Assert.Equal(new[] { (1.5, 2d, "One\n2"), (91.391, 93d, "Two") }, doc.Cues.Select(c => (c.Start, c.End, c.Text)));
            Assert.Equal("1\n00:00:02,500 --> 00:00:03,000\nOne\n2\n00:01:32,391 --> 00:01:34,000\nTwo\n", doc.Retime(By(1)).Stringify());
        }

        [Theory]
        [InlineData("srt", "1\n5003999585967:00:00,000 --> 5003999585967:00:08,000\nFar\n")]
        [InlineData("vtt", "WEBVTT\n\n5003999585967:00:00.000 --> 5003999585967:00:08.000\nFar\n")]
        [InlineData("ass", "[Events]\nFormat: Layer, Start, End, Text\nDialogue: 0,5003999585967:00:00.00,5003999585967:00:08.00,Far\n")]
        public void Hours_have_three_digits_at_most(string format, string text)
        {
            Assert.All(SubtitleDoc.Parse(text, format).Cues, c => Assert.InRange(c.End, 0, 1000 * 3600));
            Assert.Equal(12 * 3600, SubtitleDoc.Parse("1\n12:00:00,000 --> 12:00:01,000\nLate\n", "srt").Cues.Single().Start);
        }

        [Fact]
        public void A_long_row_of_digits_is_read_at_once()
        {
            var watch = Stopwatch.StartNew();
            SubtitleDoc.Parse("1\n" + new string('1', 400_000) + " --> 00:00:02,000\nOne\n", "srt");
            Assert.InRange(watch.Elapsed.TotalSeconds, 0, 5);
        }

        [Fact]
        public async Task A_film_that_gives_far_too_long_a_time_as_its_length_is_no_trouble()
        {
            var speech = MadeUp.Film(60);
            var lines = MadeUp.LinesFor(speech);
            var found = await Search.RunAsync(lines, 1e12, stretches => Task.FromResult(MadeUp.Hear(speech, stretches)), Limits.ForLines(lines, 1e12));
            Assert.True(found.Sure > 0.99);
        }

        [Fact]
        public async Task A_list_of_other_files_is_no_video()
        {
            var dir = Scratch();
            Run("ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=d=3", Path.Combine(dir, "part.wav"));
            var video = Path.Combine(dir, "film.mkv");
            File.WriteAllText(video, "ffconcat version 1.0\nfile part.wav\nduration 3\n");

            var err = await Assert.ThrowsAsync<IOException>(() => new Ffmpeg("ffmpeg", "ffprobe").ProbeAsync(video, CancellationToken.None));
            Assert.DoesNotContain("part.wav", err.Message, StringComparison.Ordinal);
        }

        [Theory]
        [InlineData("call.g722", "-ar", "16000", "-ac", "1")]
        [InlineData("clip.swf", "-ar", "44100", "-c:a", "mp3")]
        [InlineData("stream.m3u8", "-c:a", "aac", "-hls_time", "2")]
        public async Task Sound_formats_and_streams_are_read(string name, params string[] how)
        {
            var video = Path.Combine(Scratch(), name);
            Run("ffmpeg", new[] { "-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=d=6" }.Concat(how).Append(video).ToArray());

            var info = await new Ffmpeg("ffmpeg", "ffprobe").ProbeAsync(video, CancellationToken.None);
            Assert.Equal("audio", Assert.Single(info.Streams).Type);
        }

        [Fact]
        public void One_line_is_on_at_a_time_however_many_cues_draw_it()
        {
            string Row(double from, double to) => $"Dialogue: 0,{SubtitleDoc.FormatAssTime(from)},{SubtitleDoc.FormatAssTime(to)},x\n";
            var sign = Enumerable.Range(0, 100).Select(i => Row(1 + (0.04 * i), 1.04 + (0.04 * i)));
            var rows = sign.Append(Row(1, 5)).Append(Row(8, 12)).Append(Row(10, 14));

            Assert.Equal(new[] { (1d, 5d), (8, 10), (10, 14) }, SubtitleDoc.Parse("[Events]\nFormat: Layer, Start, End, Text\n" + string.Concat(rows)).Spoken());
        }

        [Fact]
        public void Sounds_and_songs_are_not_spoken_unless_there_is_little_else()
        {
            string Line(int i, string text) => $"{i}\n00:00:0{i},000 --> 00:00:0{i},900\n{text}\n\n";
            var noises = Line(1, "[door slams]") + Line(2, "{\\an8}\u266a La la\nla") + Line(3, "- (sighs)");

            Assert.Equal(new[] { 4d, 5, 6, 7 }, SubtitleDoc.Parse(noises + Line(4, "Hi") + Line(5, "<i>[laughs] No</i>") + Line(6, "What?") + Line(7, "So.")).Spoken().Select(l => l.From));
            Assert.Equal(new[] { 1d, 2, 3, 4 }, SubtitleDoc.Parse(noises + Line(4, "Hi")).Spoken().Select(l => l.From));
        }

        [Fact]
        public void The_mark_opens_every_cue_and_nothing_else()
        {
            var marked = SubtitleDoc.Parse(Srt, "srt").Prefix(Syncer.Marker).Stringify();

            Assert.Contains("\r\n(syncing) <i>Hello</i>\r\nthere\r\n", marked, StringComparison.Ordinal);
            Assert.Contains("\r\n(syncing) Bye\r\n", marked, StringComparison.Ordinal);
            Assert.Equal(2, CountOf(marked, "(syncing)"));
        }

        [Fact]
        public void Ass_is_retimed_and_marked_in_its_own_fields()
        {
            var ass = "[Script Info]\nTitle: x\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
                + "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an8}One, two\n";
            var doc = SubtitleDoc.Parse(ass, "ass");
            var output = doc.Prefix(Syncer.Marker).Retime(l => (l.From * 2, l.To * 2)).Stringify();

            Assert.Equal("{\\an8}One, two", doc.Cues[0].Text);
            Assert.Contains("Dialogue: 0,0:00:02.00,0:00:04.00,Default,,0,0,0,,(syncing) {\\an8}One, two", output, StringComparison.Ordinal);
        }

        [Fact]
        public void Vtt_keeps_its_cue_settings()
        {
            var vtt = "WEBVTT\n\n00:01.000 --> 00:02.000 align:start\nHi\n";
            var output = SubtitleDoc.Parse(vtt).Retime(By(1)).Stringify();

            Assert.Contains("00:00:02.000 --> 00:00:03.000 align:start", output, StringComparison.Ordinal);
        }

        [Fact]
        public void A_latin1_file_comes_back_byte_for_byte()
        {
            var latin1 = Encoding.GetEncoding(28591);
            var bytes = latin1.GetBytes("1\n00:00:01,000 --> 00:00:02,000\nCaf\u00e9 cr\u00e8me\n");
            var (text, encoding) = Syncer.Decode(bytes);

            Assert.Contains("Caf\u00e9", text, StringComparison.Ordinal);
            Assert.Equal(bytes, encoding.GetBytes(SubtitleDoc.Parse(text, "srt").Stringify()));
        }

        [Fact]
        public void The_synced_file_is_named_so_the_host_shows_its_title()
        {
            Assert.Equal(
                Path.Combine("/m", "The Thing (2011).SYNCED - TSDb.eng.srt"),
                Syncer.PathFor("/m", "/media/The Thing (2011).mp4", "eng", "SRT"));
        }

        [Fact]
        public void Only_a_known_extension_and_language_become_part_of_the_name()
        {
            Assert.Throws<ArgumentException>(() => Syncer.PathFor("/m", "/media/Film.mkv", "eng", "srt/../../x.txt"));
            Assert.Equal(
                Path.Combine("/m", "Film.SYNCED - TSDb.und.srt"),
                Syncer.PathFor("/m", "/media/Film.mkv", "../../x", "srt"));
        }

        /// <summary>
        /// The browser's auto sync is the same code in TypeScript. Its tests write these answers,
        /// for a made-up film and its lines spoiled in several ways.
        /// </summary>
        [Fact]
        public async Task The_answers_are_those_of_the_browsers_auto_sync()
        {
            foreach (var c in SharedCases.Load("sync-cases.json").GetProperty("cases").EnumerateArray())
            {
                double Get(string name, double other) => c.TryGetProperty(name, out var v) ? v.GetDouble() : other;
                var cut = c.TryGetProperty("cut", out var x) ? (At: x[0].GetDouble(), For: x[1].GetDouble()) : (At: double.PositiveInfinity, For: 0);
                double At(double t) => ((t > cut.At ? t + cut.For : t) - Get("shift", 0)) / Get("rate", 1);
                var minutes = Get("minutes", 60);
                var speech = MadeUp.Film(minutes);
                var lines = MadeUp.LinesFor(c.TryGetProperty("other", out var seed) ? MadeUp.Film(60, seed.GetUInt32()) : speech)
                    .Where((_, i) => i % (int)Get("every", 1) == 0)
                    .Select(l => (At(l.From), At(l.To)))
                    .ToList();

                // The browser's limits, or the plugin's own.
                var length = Get("length", 10);
                var limits = c.TryGetProperty("patient", out _) ? new Limits { Length = length } : new Limits { Length = length, First = 2, Least = 0, WithCuts = 0, Most = 20, Closer = 14, Sure = 0.97, Enough = 0.95 };
                Placed Some(int pieces)
                {
                    var aligner = new Aligner(lines, true);
                    var from = Enumerable.Range(0, pieces).Select(i => i * minutes * 60 / pieces);
                    MadeUp.Hear(speech, from.Select(t => (t, t + length)).ToList()).ToList().ForEach(aligner.Add);
                    return aligner.Place();
                }

                var found = c.TryGetProperty("pieces", out var n)
                    ? Some(n.GetInt32())
                    : await Search.RunAsync(lines, minutes * 60, stretches => Task.FromResult(MadeUp.Hear(speech, stretches)), limits);

                var answer = c.GetProperty("answer");
                double[] Numbers(JsonElement e) => new[] { "rate", "sure", "strange" }.Select(n => e.GetProperty(n).GetDouble())
                    .Concat(e.GetProperty("parts").EnumerateArray().SelectMany(p => new[] { p[0].GetDouble(), p[1].GetDouble() })).ToArray();
                var given = new[] { found.Rate, found.Sure, found.Strange }.Concat(found.Parts.SelectMany(p => new[] { p.From, p.Shift })).ToArray();
                var why = c.GetProperty("why").GetString() + ": " + string.Join(" ", given);
                Assert.True(Numbers(answer).Length == given.Length && Numbers(answer).Zip(given, (a, b) => Math.Abs(a - b)).Max() < 1e-5, why);
            }
        }

        [Theory]
        [InlineData("film.mkv", "srt", "100")]
        [InlineData("film.mp4", "mov_text", "0")]
        public async Task A_subtitle_is_lined_up_against_a_text_track_inside_the_video(string name, string codec, string start)
        {
            var dir = Scratch();
            var lines = MadeUp.LinesFor(MadeUp.Film(20));
            var reference = Path.Combine(dir, "ref.srt");
            File.WriteAllText(reference, Srts(lines));

            // First a forced track nobody flagged: a line here and there, read and passed over.
            var forced = Path.Combine(dir, "forced.srt");
            File.WriteAllText(forced, Srts(lines.Where((_, i) => i % 60 == 0)));
            var video = Path.Combine(dir, name);
            Run("ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-i", forced, "-i", reference,
                "-map", "0", "-map", "1", "-map", "2", "-t", "1200", "-c:a", "aac", "-c:s", codec,
                "-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=eng", "-output_ts_offset", start, video);
            var ffmpeg = new Ffmpeg("ffmpeg", "ffprobe");

            // The file is 3.2 s late, and has a scene of 30 s that the video does not have.
            var late = lines.Select(l => l.From < 600 ? (l.From + 3.2, l.To + 3.2) : (l.From + 33.2, l.To + 33.2)).ToList();
            var extra = Enumerable.Range(0, 5).Select(i => (605d + (5 * i), 608d + (5 * i))).ToList();
            var file = Encoding.UTF8.GetBytes(Srts(late.Concat(extra).OrderBy(l => l.Item1)));
            var outcome = await Syncer.RunAsync(ffmpeg, video, file, "srt", "eng", true, false, CancellationToken.None);

            Assert.True(outcome.Bytes != null, outcome.Said);

            // To the hundredth it depends on the ffmpeg that wrote the video.
            Assert.StartsWith("lined up against subtitle stream 2 (eng): shift -3.", outcome.Said, StringComparison.Ordinal);
            Assert.Contains("5 lines taken out", outcome.Said, StringComparison.Ordinal);
            var synced = SubtitleDoc.Parse(Encoding.UTF8.GetString(outcome.Bytes!), "srt").Cues;
            Assert.Equal(lines.Count, synced.Count);
            Assert.All(synced.Zip(lines, (a, b) => a.Start - b.From), off => Assert.InRange(off, -0.2, 0.2));

            // One that is on time comes back as it was.
            var right = Encoding.UTF8.GetBytes(Srts(lines));
            var same = await Syncer.RunAsync(ffmpeg, video, right, "srt", "eng", true, false, CancellationToken.None);
            Assert.Same(right, same.Bytes);
            Assert.StartsWith("lined up against subtitle stream 2 (eng): already on time", same.Said, StringComparison.Ordinal);

            // And one of another film does not come back.
            var other = await Syncer.RunAsync(ffmpeg, video, Encoding.UTF8.GetBytes(Srts(MadeUp.LinesFor(MadeUp.Film(20, 9)))), "srt", "eng", true, false, CancellationToken.None);
            Assert.Null(other.Bytes);
            Assert.Matches("^subtitle stream 1 .eng. has lines in . of 12 places, subtitle stream 2 .eng. is of another film or cut", other.Said);
        }

        [Fact]
        public async Task A_subtitle_is_lined_up_against_the_speech()
        {
            // Sintel's excerpt and its subtitle, as it is and two seconds late.
            var srt = File.ReadAllText(Media.Path("sintel-excerpt.en.srt"));
            var late = SubtitleDoc.Parse(srt, "srt").Retime(By(2)).Stringify();
            async Task<Placed> Sync(string file)
            {
                var outcome = await Syncer.RunAsync(new Ffmpeg("ffmpeg", "ffprobe"), Media.Path("sintel-excerpt.mkv"), Encoding.UTF8.GetBytes(file), "srt", "eng", false, true, CancellationToken.None);
                Assert.True(outcome.Bytes != null, outcome.Said);
                return outcome.Result!;
            }

            // The two seconds put in come back out, whatever the file's own small lead.
            var own = (await Sync(srt)).Parts.Single().Shift;
            Assert.InRange(own, -0.5, 0.5);
            Assert.InRange((await Sync(late)).Parts.Single().Shift - own, -2.1, -1.9);
        }

        [Fact]
        public async Task A_track_with_nothing_in_its_centre_channel_is_heard()
        {
            var video = Path.Combine(Scratch(), "stereo.mkv");
            Run("ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=d=2", "-af", "pan=5.1|FL=c0|FR=c0", "-c:a", "ac3", video);
            var ffmpeg = new Ffmpeg("ffmpeg", "ffprobe");
            var audio = Syncer.AudioTrack(await ffmpeg.ProbeAsync(video, CancellationToken.None))!;

            Assert.Equal(6, audio.Channels);
            Assert.Contains(await ffmpeg.AudioAsync(video, audio, 0, 2, CancellationToken.None), x => Math.Abs(x) > 0.01);
        }

        [Fact]
        public async Task A_cancelled_sync_does_not_wait_for_what_its_program_left_behind()
        {
            var windows = OperatingSystem.IsWindows();
            var program = Path.Combine(Scratch(), windows ? "slow.cmd" : "slow.sh");
            File.WriteAllText(program, windows ? "@ping -n 30 127.0.0.1\r\n" : "#!/bin/sh\nsleep 30\ntrue\n");
            if (!windows)
            {
                Run("chmod", "+x", program);
            }

            using var soon = new CancellationTokenSource(500);
            var watch = Stopwatch.StartNew();

            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => new Ffmpeg(program, program).ProbeAsync("video.mkv", soon.Token));
            Assert.InRange(watch.Elapsed.TotalSeconds, 0, 15);
        }

        [Fact]
        public async Task A_video_with_nothing_to_line_up_against_gives_no_file()
        {
            var dir = Scratch();
            var video = Path.Combine(dir, "silent.mkv");
            Run("ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "60", "-c:a", "flac", video);

            var outcome = await Syncer.RunAsync(new Ffmpeg("ffmpeg", "ffprobe"), video, Encoding.UTF8.GetBytes(Srts(MadeUp.LinesFor(MadeUp.Film(1)))), "srt", "eng", true, true, CancellationToken.None);

            Assert.Null(outcome.Bytes);
            Assert.Contains("no text subtitle in the video", outcome.Said, StringComparison.Ordinal);
        }

        [Fact]
        public async Task A_failing_ffmpeg_is_an_error_not_a_quiet_nothing()
        {
            await Assert.ThrowsAsync<IOException>(() => Syncer.RunAsync(
                new Ffmpeg("ffmpeg", "ffprobe"), "/no/such/video.mkv", Encoding.UTF8.GetBytes(Srt), "srt", "eng", true, true, CancellationToken.None));
        }

        [Fact]
        public void A_track_titled_forced_is_never_the_reference_and_the_language_comes_first()
        {
            var info = Ffmpeg.ParseProbe(Encoding.UTF8.GetBytes(
                "{\"format\":{\"start_time\":\"1.400000\",\"duration\":\"100.5\"},\"streams\":["
                + "{\"index\":0,\"codec_type\":\"audio\",\"codec_name\":\"eac3\",\"channels\":6,\"disposition\":{\"default\":1}},"
                + "{\"index\":1,\"codec_type\":\"subtitle\",\"codec_name\":\"subrip\",\"tags\":{\"language\":\"eng\",\"title\":\"English (Forced)\"}},"
                + "{\"index\":2,\"codec_type\":\"subtitle\",\"codec_name\":\"hdmv_pgs_subtitle\",\"tags\":{\"language\":\"eng\"}},"
                + "{\"index\":3,\"codec_type\":\"subtitle\",\"codec_name\":\"subrip\",\"tags\":{\"language\":\"spa\"},\"disposition\":{\"default\":1}},"
                + "{\"index\":4,\"codec_type\":\"subtitle\",\"codec_name\":\"subrip\",\"tags\":{\"language\":\"eng\"}}]}"));

            Assert.Equal((1.4, 100.5), (info.Start, info.Duration));
            Assert.Equal(6, Syncer.AudioTrack(info)!.Channels);
            Assert.Equal(new[] { 4, 3 }, Syncer.ReferenceTracks(info, "en").Select(s => s.Index));
        }

        [Fact]
        public void Arguments_survive_quoting()
        {
            Assert.Equal("plain", Ffmpeg.Quote("plain"));
            Assert.Equal("\"a b\"", Ffmpeg.Quote("a b"));
            Assert.Equal("\"say \\\"hi\\\"\"", Ffmpeg.Quote("say \"hi\""));
            Assert.Equal("\"c:\\dir with space\\\\\"", Ffmpeg.Quote("c:\\dir with space\\"));
            Assert.Equal("\"\"", Ffmpeg.Quote(string.Empty));
        }

        private static Func<Span, Span?> By(double seconds) => l => (l.From + seconds, l.To + seconds);

        private static string Srts(IEnumerable<Span> lines) =>
            string.Concat(lines.Select((l, i) => $"{i + 1}\n{SubtitleDoc.FormatSrtTime(l.From)} --> {SubtitleDoc.FormatSrtTime(l.To)}\nLine {i}\n\n"));

        private static int CountOf(string text, string part) => (text.Length - text.Replace(part, string.Empty).Length) / part.Length;

        private static string Scratch()
        {
            var dir = Path.Combine(Path.GetTempPath(), "tsdb-sync-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            return dir;
        }

        private static void Run(string program, params string[] args)
        {
            var info = new ProcessStartInfo(program) { UseShellExecute = false, RedirectStandardError = true };
            foreach (var a in args)
            {
                info.ArgumentList.Add(a);
            }

            using var p = Process.Start(info)!;
            var err = p.StandardError.ReadToEnd();
            p.WaitForExit();
            Assert.True(p.ExitCode == 0, program + ": " + err);
        }

        /// <summary>
        /// A made-up film: when somebody speaks, and the lines that were written for it. The same
        /// numbers as packages/autosync/test/film.ts, on every run.
        /// </summary>
        private static class MadeUp
        {
            public static List<Span> Film(double minutes, uint seed = 1)
            {
                var r = Random(seed);
                var speech = new List<Span>();
                for (var t = 20d; t < (minutes * 60) - 30;)
                {
                    var length = 0.8 + (r() * 3.2);
                    speech.Add((t, t + length));
                    t += length + (r() < 0.55 ? 0.25 + (r() * 0.6) : r() < 0.85 ? 1.3 + (r() * 4) : 10 + (r() * 25));
                }

                return speech;
            }

            /// <summary>A little early or late, and on screen longer than the words.</summary>
            public static List<Span> LinesFor(IEnumerable<Span> speech)
            {
                var r = Random(2);
                return speech.Select(s => (s.From - 0.1 + (r() * 0.25), s.To + 0.1 + (r() * 0.6))).ToList();
            }

            public static IReadOnlyList<Heard> Hear(List<Span> speech, IReadOnlyList<Span> stretches) =>
                stretches.Select(h => new Heard(h.From, h.To, speech
                    .Where(s => s.To > h.From && s.From < h.To)
                    .Select(s => (Math.Max(s.From, h.From), Math.Min(s.To, h.To)))
                    .ToList())).ToList();

            private static Func<double> Random(uint seed) => () =>
            {
                seed = unchecked((seed * 1664525) + 1013904223);
                return seed / 4294967296d;
            };
        }
    }
}
