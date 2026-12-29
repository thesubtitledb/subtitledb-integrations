using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;
using Span = (double From, double To);

namespace SubtitleDb.Core.Sync
{
    /// <summary>One subtitle cue, times in seconds.</summary>
    public sealed class Cue
    {
        public Cue(double start, double end, string text)
        {
            Start = start;
            End = end;
            Text = text;
        }

        public double Start { get; }

        public double End { get; }

        public string Text { get; }
    }

    public enum SubtitleFormat
    {
        Srt,
        Vtt,
        Ass,
    }

    /// <summary>
    /// SRT, WebVTT and ASS/SSA. Keeps the original lines so a re-timed file differs only in
    /// its timestamps; the BOM and line endings are kept too.
    /// </summary>
    public sealed class SubtitleDoc
    {
        private static readonly Regex SrtTs = new Regex(@"([0-9]{1,3}):([0-9]{1,2}):([0-9]{1,2})[,.]([0-9]{1,3})", RegexOptions.CultureInvariant);
        private static readonly Regex VttTs = new Regex(@"(?:([0-9]{1,3}):)?([0-9][0-9]):([0-9][0-9])\.([0-9]{3})", RegexOptions.CultureInvariant);
        private static readonly Regex AssTs = new Regex(@"([0-9]{1,3}):([0-9][0-9]):([0-9][0-9])\.([0-9][0-9])", RegexOptions.CultureInvariant);

        /// <summary>Styling, and how ASS writes a new line and a space.</summary>
        private static readonly Regex Style = new Regex(@"\{[^{}]*\}|<[^<>]*>|\\[Nnh]|\s", RegexOptions.CultureInvariant);

        /// <summary>What is heard and not said: "[door slams]", "(sighs)", a song after its note.</summary>
        private static readonly Regex Noise = new Regex(@"\[[^\[\]]*\]|\([^()]*\)|（[^（）]*）|[♪♫#].*", RegexOptions.CultureInvariant);

        /// <summary>The file's rows, null for one that was taken out.</summary>
        private readonly string?[] _lines;
        private readonly int[] _timingLines;
        private readonly int _assStart;
        private readonly int _assEnd;
        private readonly int _assText;

        private SubtitleDoc(SubtitleFormat format, Cue[] cues, string?[] lines, int[] timingLines, string newline, bool bom, int assStart = 1, int assEnd = 2, int assText = 9)
        {
            Format = format;
            Cues = cues;
            _lines = lines;
            _timingLines = timingLines;
            Newline = newline;
            Bom = bom;
            _assStart = assStart;
            _assEnd = assEnd;
            _assText = assText;
        }

        public SubtitleFormat Format { get; }

        public IReadOnlyList<Cue> Cues { get; }

        public string Newline { get; }

        public bool Bom { get; }

        public static SubtitleFormat DetectFormat(string text)
        {
            var head = text.Length > 2000 ? text.Substring(0, 2000) : text;
            if (Regex.IsMatch(head, "^﻿?WEBVTT"))
            {
                return SubtitleFormat.Vtt;
            }

            if (Regex.IsMatch(head, @"^\[Script Info\]", RegexOptions.Multiline) || Regex.IsMatch(text, @"^\[Events\]", RegexOptions.Multiline))
            {
                return SubtitleFormat.Ass;
            }

            return SubtitleFormat.Srt;
        }

        /// <summary>The format from the extension when it names one, else from the text.</summary>
        public static SubtitleDoc Parse(string text, string? extension = null)
        {
            var format = (extension ?? string.Empty).TrimStart('.').ToLowerInvariant() switch
            {
                "srt" => SubtitleFormat.Srt,
                "vtt" => SubtitleFormat.Vtt,
                "ass" or "ssa" => SubtitleFormat.Ass,
                _ => DetectFormat(text),
            };

            var bom = text.StartsWith("﻿", StringComparison.Ordinal);
            if (bom)
            {
                text = text.Substring(1);
            }

            var newline = text.Contains("\r\n") ? "\r\n" : "\n";
            var lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            return format == SubtitleFormat.Ass ? ParseAss(lines, newline, bom) : ParseSrtOrVtt(lines, format, newline, bom);
        }

        /// <summary>
        /// Start and end of the lines somebody speaks, in order. A line on screen for half a
        /// minute is a logo or a wrong end, and a file with mostly noises is told by them.
        /// </summary>
        public IReadOnlyList<Span> Spoken()
        {
            var cues = Cues
                .Select(c => (c.Start, c.End, Text: Style.Replace(c.Text, " ").Trim()))
                .Where(c => c.Text.Length > 0 && c.End > c.Start && c.End - c.Start < 30)
                .OrderBy(c => c.Start)
                .ToList();
            var said = cues.Where(c => Noise.Replace(c.Text, string.Empty).Any(x => x != '-' && !char.IsWhiteSpace(x))).ToList();
            return OneAtATime((said.Count * 2 > cues.Count ? said : cues).Select(c => (c.Start, c.End)));
        }

        /// <summary>
        /// Lines in order, of which one is on at a time: signs and songs are drawn in layers, by
        /// the syllable or picture by picture, which makes hundreds of cues of one line, and
        /// captions that roll stay on under the next.
        /// </summary>
        internal static IReadOnlyList<Span> OneAtATime(IEnumerable<Span> cues)
        {
            var lines = new List<Span>();
            var before = 0d;
            foreach (var (from, to) in cues)
            {
                var k = lines.Count - 1;

                // Less than a second after the one before: a part of the same line.
                if (k >= 0 && from - before < 0.9995)
                {
                    lines[k] = (lines[k].From, Math.Max(lines[k].To, to));
                }
                else
                {
                    if (k >= 0)
                    {
                        lines[k] = (lines[k].From, Math.Min(lines[k].To, from));
                    }

                    lines.Add((from, to));
                }

                before = from;
            }

            return lines;
        }

        /// <summary>
        /// A copy with every cue where <paramref name="put"/> says, text untouched, and without
        /// those it answers null for.
        /// </summary>
        public SubtitleDoc Retime(Func<Span, Span?> put)
        {
            var lines = (string?[])_lines.Clone();
            var cues = new List<Cue>();
            var timing = new List<int>();
            for (var i = 0; i < Cues.Count; i++)
            {
                if (put((Cues[i].Start, Cues[i].End)) is { } at)
                {
                    cues.Add(new Cue(at.From, at.To, Cues[i].Text));
                    timing.Add(_timingLines[i]);
                }
                else
                {
                    TakeOut(lines, _timingLines[i], i + 1 < _timingLines.Length ? _timingLines[i + 1] : lines.Length);
                }
            }

            return new SubtitleDoc(Format, cues.ToArray(), lines, timing.ToArray(), Newline, Bom, _assStart, _assEnd, _assText);
        }

        /// <summary>A copy with <paramref name="prefix"/> at the start of every cue's text.</summary>
        public SubtitleDoc Prefix(string prefix)
        {
            var lines = (string?[])_lines.Clone();
            var cues = new Cue[Cues.Count];
            for (var i = 0; i < cues.Length; i++)
            {
                var c = Cues[i];
                var li = _timingLines[i];
                if (Format == SubtitleFormat.Ass)
                {
                    if (_assText >= 0)
                    {
                        // Insert after the comma that opens the Text field, so tags stay valid.
                        var at = 9;
                        for (var f = 0; f < _assText && at >= 0; f++)
                        {
                            at = lines[li]!.IndexOf(',', at);
                            at = at < 0 ? -1 : at + 1;
                        }

                        if (at >= 0)
                        {
                            lines[li] = lines[li]!.Insert(at, prefix);
                        }
                    }
                }
                else if (li + 1 < lines.Length && !string.IsNullOrWhiteSpace(lines[li + 1]))
                {
                    lines[li + 1] = prefix + lines[li + 1];
                }

                cues[i] = new Cue(c.Start, c.End, prefix + c.Text);
            }

            return new SubtitleDoc(Format, cues, lines, _timingLines, Newline, Bom, _assStart, _assEnd, _assText);
        }

        /// <summary>Back into the document's own format, rewriting only timing lines.</summary>
        public string Stringify()
        {
            var lines = (string?[])_lines.Clone();
            for (var i = 0; i < Cues.Count; i++)
            {
                var li = _timingLines[i];
                var c = Cues[i];
                var old = lines[li]!;
                if (Format == SubtitleFormat.Ass)
                {
                    var parts = old.Substring(9).Split(',');
                    parts[_assStart] = FormatAssTime(c.Start);
                    parts[_assEnd] = FormatAssTime(c.End);
                    lines[li] = old.Substring(0, 9) + string.Join(",", parts);
                }
                else if (Format == SubtitleFormat.Vtt)
                {
                    var arrow = old.IndexOf("-->", StringComparison.Ordinal);
                    var rest = VttTs.Replace(old.Substring(arrow + 3), string.Empty, 1).TrimStart();
                    lines[li] = $"{FormatVttTime(c.Start)} --> {FormatVttTime(c.End)}" + (rest.Length > 0 ? " " + rest : string.Empty);
                }
                else
                {
                    lines[li] = $"{FormatSrtTime(c.Start)} --> {FormatSrtTime(c.End)}";
                }
            }

            return (Bom ? "﻿" : string.Empty) + string.Join(Newline, lines.Where(l => l != null));
        }

        public static string FormatSrtTime(double t)
        {
            var (h, m, s, ms) = Split(t);
            return string.Format(CultureInfo.InvariantCulture, "{0:00}:{1:00}:{2:00},{3:000}", h, m, s, ms);
        }

        public static string FormatVttTime(double t)
        {
            var (h, m, s, ms) = Split(t);
            return string.Format(CultureInfo.InvariantCulture, "{0:00}:{1:00}:{2:00}.{3:000}", h, m, s, ms);
        }

        public static string FormatAssTime(double t)
        {
            var total = Math.Max(0, Round(t * 100));
            return string.Format(
                CultureInfo.InvariantCulture,
                "{0}:{1:00}:{2:00}.{3:00}",
                total / 360000,
                total % 360000 / 6000,
                total % 6000 / 100,
                total % 100);
        }

        private static (long H, long M, long S, long Ms) Split(double t)
        {
            var total = Math.Max(0, Round(t * 1000));
            return (total / 3600000, total % 3600000 / 60000, total % 60000 / 1000, total % 1000);
        }

        private static long Round(double x) => (long)Math.Floor(x + 0.5);

        /// <summary>
        /// Takes the cue out whose times are in row <paramref name="at"/>, before those of the
        /// next one: in ASS that row, else also its text up to the blank row after it, and its
        /// number or name before it.
        /// </summary>
        private void TakeOut(string?[] lines, int at, int next)
        {
            var from = at;
            var to = at;
            if (Format != SubtitleFormat.Ass)
            {
                bool Blank(int i) => i < 0 || string.IsNullOrWhiteSpace(lines[i]);
                if (!Blank(at - 1) && (lines[at - 1]!.Trim().All(char.IsDigit) || (Blank(at - 2) && !lines[at - 1]!.StartsWith("WEBVTT", StringComparison.Ordinal))))
                {
                    from--;
                }

                while (to < next - 1 && !Blank(to))
                {
                    to++;
                }
            }

            for (var i = from; i <= to; i++)
            {
                lines[i] = null;
            }
        }

        private static double? SrtTime(string s)
        {
            var m = SrtTs.Match(s);
            if (!m.Success)
            {
                return null;
            }

            return (Num(m.Groups[1]) * 3600) + (Num(m.Groups[2]) * 60) + Num(m.Groups[3]) + (Num(m.Groups[4].Value.PadRight(3, '0')) / 1000);
        }

        private static double? VttTime(string s)
        {
            var m = VttTs.Match(s);
            if (!m.Success)
            {
                return null;
            }

            var h = m.Groups[1].Success ? Num(m.Groups[1]) : 0;
            return (h * 3600) + (Num(m.Groups[2]) * 60) + Num(m.Groups[3]) + (Num(m.Groups[4]) / 1000);
        }

        private static double? AssTime(string s)
        {
            var m = AssTs.Match(s);
            if (!m.Success)
            {
                return null;
            }

            return (Num(m.Groups[1]) * 3600) + (Num(m.Groups[2]) * 60) + Num(m.Groups[3]) + (Num(m.Groups[4]) / 100);
        }

        private static double Num(Group g) => Num(g.Value);

        private static double Num(string s) => double.Parse(s, NumberStyles.None, CultureInfo.InvariantCulture);

        private static SubtitleDoc ParseSrtOrVtt(string[] lines, SubtitleFormat format, string newline, bool bom)
        {
            var cues = new List<Cue>();
            var timing = new List<int>();
            Func<string, double?> time = format == SubtitleFormat.Vtt ? VttTime : SrtTime;
            for (var i = 0; i < lines.Length; i++)
            {
                var line = lines[i];
                var arrow = line.IndexOf("-->", StringComparison.Ordinal);
                if (arrow < 0)
                {
                    continue;
                }

                var start = time(line.Substring(0, arrow));
                var end = time(line.Substring(arrow + 3));
                if (start == null || end == null)
                {
                    continue;
                }

                // Some files have no blank rows.
                var text = new List<string>();
                for (var j = i + 1; j < lines.Length && lines[j].Trim().Length > 0 && !lines[j].Contains("-->"); j++)
                {
                    text.Add(lines[j]);
                }

                cues.Add(new Cue(start.Value, end.Value, string.Join("\n", text)));
                timing.Add(i);
            }

            return new SubtitleDoc(format, cues.ToArray(), lines, timing.ToArray(), newline, bom);
        }

        private static SubtitleDoc ParseAss(string[] lines, string newline, bool bom)
        {
            var cues = new List<Cue>();
            var timing = new List<int>();
            int startField = 1, endField = 2, textField = 9;
            var inEvents = false;
            for (var i = 0; i < lines.Length; i++)
            {
                var line = lines[i];
                if (line.StartsWith("[", StringComparison.Ordinal))
                {
                    inEvents = line.StartsWith("[Events]", StringComparison.OrdinalIgnoreCase);
                    continue;
                }

                if (!inEvents)
                {
                    continue;
                }

                if (line.StartsWith("Format:", StringComparison.OrdinalIgnoreCase))
                {
                    var fields = line.Substring(7).Split(',').Select(f => f.Trim().ToLowerInvariant()).ToList();
                    startField = Math.Max(0, fields.IndexOf("start"));
                    endField = Math.Max(0, fields.IndexOf("end"));
                    textField = fields.IndexOf("text");
                    continue;
                }

                if (!line.StartsWith("Dialogue:", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var parts = line.Substring(9).Split(',');
                var start = startField < parts.Length ? AssTime(parts[startField]) : null;
                var end = endField < parts.Length ? AssTime(parts[endField]) : null;
                if (start == null || end == null)
                {
                    continue;
                }

                var text = textField >= 0 && textField < parts.Length ? string.Join(",", parts.Skip(textField)).Trim() : string.Empty;
                cues.Add(new Cue(start.Value, end.Value, text));
                timing.Add(i);
            }

            return new SubtitleDoc(SubtitleFormat.Ass, cues.ToArray(), lines, timing.ToArray(), newline, bom, startField, endField, textField);
        }
    }
}
