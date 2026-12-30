using System;
using System.Collections.Generic;
using System.Linq;
using Span = (double From, double To);

namespace SubtitleDb.Core.Sync
{
    /// <summary>A stretch of the film, and where somebody speaks in it. All times are in seconds.</summary>
    public sealed class Heard
    {
        public Heard(double from, double to, IReadOnlyList<Span> speech)
        {
            From = from;
            To = to;
            Speech = speech;
        }

        public double From { get; }

        public double To { get; }

        public IReadOnlyList<Span> Speech { get; }
    }

    /// <summary>
    /// Where a file belongs: film time = rate * file time + shift, each shift in force from
    /// a time of the film on.
    /// </summary>
    public sealed class Placed
    {
        public Placed(double rate, IReadOnlyList<(double From, double Shift)> parts, double sure, double strange, IReadOnlyList<Span> open)
        {
            Rate = rate;
            Parts = parts;
            Sure = sure;
            Strange = strange;
            Open = open;
        }

        public double Rate { get; }

        public IReadOnlyList<(double From, double Shift)> Parts { get; }

        /// <summary>The chance that a line is right, to 0.3 s.</summary>
        public double Sure { get; }

        /// <summary>The chance that no shift at any speed is right: another film, or another cut of it.</summary>
        public double Strange { get; }

        /// <summary>Where to listen next, the best window first. Empty when nothing is left open.</summary>
        public IReadOnlyList<Span> Open { get; }

        /// <summary>
        /// A line of the file where it is on the film. Null in a scene that this film does
        /// not have, or when it is over before the film starts.
        /// </summary>
        public Span? Put(Span line)
        {
            for (var k = Parts.Count - 1; k >= 0; k--)
            {
                var at = (Rate * line.From) + Parts[k].Shift;
                if (k > 0 && at < Parts[k].From)
                {
                    continue;
                }

                var over = at + (Rate * (line.To - line.From));
                return (k + 1 < Parts.Count && at >= Parts[k + 1].From) || over <= 0 ? null : (at, over);
            }

            return null;
        }
    }

    /// <summary>
    /// Finds where a subtitle file belongs on a film from a few stretches of it. The same as
    /// packages/autosync/src/align.ts, which says why it is done this way: a change to one
    /// goes into both, and plugins/shared/sync-cases.json holds them to the same answers.
    /// </summary>
    public sealed class Aligner
    {
        /// <summary>How far a file is looked for, either way.</summary>
        private const int Reach = 300;

        /// <summary>Between two shifts that are looked at.</summary>
        private const double Step = 0.1;
        private const int Half = 3000;
        private const int Size = (2 * Half) + 1;

        /// <summary>Shifts closer than this are the same one.</summary>
        private const double Near = 0.3;

        // A second of speech under a line, and a second of any line.
        private const double Spoken = 2.11;
        private const double Shown = -1.49;

        // How often no shift is right, the shift changes between two stretches, and what is
        // heard has nothing to do with the lines.
        private const double NoShift = 0.3;
        private const double Cut = 0.01;
        private const double Odd = 0.15;

        /// <summary>Less speech than this in a stretch, and it is left out.</summary>
        private const double Quiet = 1;

        /// <summary>So much likelier than a shift at random, and a stretch tells by itself where it belongs.</summary>
        private const double Clear = 10;

        /// <summary>So sure of its side of a cut, and a stretch counts for that side.</summary>
        private const double Side = 0.9;

        /// <summary>Stretches that tell nothing in one place before it is left at that.</summary>
        private const int Tries = 3;

        /// <summary>Stretches that have to tell the same before a file is moved.</summary>
        private const int Proof = 3;

        /// <summary>
        /// Speech that starts from 0.6 s before the start of a line to 0.6 s after it, by
        /// 0.2 s: for a line that follows another at once, after 0.3 s and after 1.2 s.
        /// </summary>
        private static readonly double[][] Starts =
        {
            new[] { -1.37, -1.15, -0.34, 2.94, 0.56, -1.09 },
            new[] { 0.72, 0.5, 1.37, 3.96, 0.93, 0.08 },
            new[] { 1.19, -0.05, 0.82, 3.75, 2.37, 0.68 },
        };

        /// <summary>A line that ends from 0.6 s before speech gives way to a pause to 1.2 s after it, by 0.3 s.</summary>
        private static readonly double[] Ends = { 0.11, 1.02, 1.68, 0.95, -0.29, -0.42 };

        /// <summary>The speeds a file can have against the film, and how often that is. A thousandth is less than a second in a short film, where a few stretches take chance for it: only a long one shows it.</summary>
        private static readonly (double Rate, double Often)[] Rates =
        {
            (1, 0.9),
            (1.001, 0.0003),
            (1 / 1.001, 0.0003),
            (25 / 23.976, 0.015),
            (23.976 / 25, 0.015),
            (25 / 24d, 0.01),
            (24 / 25d, 0.01),
        };

        /// <summary>Half of the files are on time, most others are a little off, a few by minutes.</summary>
        private static readonly double[] Prior = MakePrior();

        private readonly List<(Span At, double[] Starts)> _lines = new List<(Span At, double[] Starts)>();
        private readonly List<(Heard H, double[][] Likely)> _heard = new List<(Heard H, double[][] Likely)>();
        private readonly bool _part;

        /// <summary>The speeds that are still in question.</summary>
        private (double Rate, double Often)[] _rates = Rates;

        /// <param name="lines">Start and end of each line, as the file has them.</param>
        /// <param name="part">They may be only a part of what is said.</param>
        public Aligner(IEnumerable<Span> lines, bool part = false)
        {
            _part = part;
            var before = double.NegativeInfinity;
            foreach (var at in lines.OrderBy(l => l.From))
            {
                var pause = at.From - before;
                before = Math.Max(before, at.To);
                _lines.Add((at, Starts[pause < 0.3 ? 0 : pause < 1.2 ? 1 : 2]));
            }
        }

        /// <summary>Stretches come in any order. One where nobody speaks tells nothing: lines are shown over songs and signs too.</summary>
        public void Add(Heard h)
        {
            if (h.Speech.Sum(s => s.To - s.From) < Quiet)
            {
                return;
            }

            var i = _heard.FindIndex(x => x.H.From > h.From);
            _heard.Insert(i < 0 ? _heard.Count : i, (h, _rates.Select(r => Likelihood(h, r.Rate)).ToArray()));
        }

        /// <summary>The answer after all that was added so far.</summary>
        public Placed Place()
        {
            var rates = _rates;
            var likely = rates.Select((_, r) => _heard.Select(x => x.Likely[r]).ToArray()).ToArray();
            var fits = likely.Select(Forward).ToArray();
            var none = Math.Log(NoShift);
            var logs = fits.Select((f, r) => f.Log + Math.Log(rates[r].Often)).ToArray();
            var top = Math.Max(logs.Max(), none);
            var total = logs.Sum(l => Math.Exp(l - top)) + Math.Exp(none - top);
            var chance = logs.Select(l => Math.Exp(l - top) / total).ToArray();
            var best = Array.IndexOf(logs, logs.Max());
            var rate = rates[best].Rate;

            // A speed that is out of the question has no say in where a stretch belongs.
            var shifts = fits.Select((f, r) => r == best || chance[r] > 1e-3 ? Backward(likely[r], f.Ahead) : null).ToArray();
            var found = shifts[best]!.Select(a => Around(a, (Array.IndexOf(a, a.Max()) - Half) * Step).Middle).ToArray();

            // Another speed may put a stretch at the same place in the file: that is no doubt.
            double Mass(int k, double shift)
            {
                var t = (_heard[k].H.From + _heard[k].H.To) / 2;
                var sum = 0d;
                for (var r = 0; r < rates.Length; r++)
                {
                    if (shifts[r] is { } a)
                    {
                        sum += chance[r] * Around(a[k], t - (rates[r].Rate * (t - shift) / rate)).Mass;
                    }
                }

                return sum;
            }

            var sure = 0d;
            var count = 0;
            for (var k = 0; k < found.Length; k++)
            {
                var within = _lines.Count(l => (rate * l.At.To) + found[k] > _heard[k].H.From && (rate * l.At.From) + found[k] < _heard[k].H.To);
                count += within;

                // Next to a cut, which side a stretch is on is a question of where the cut is.
                var sides = new List<double> { found[k] };
                foreach (var j in new[] { k - 1, k + 1 })
                {
                    if (j >= 0 && j < found.Length && sides.All(x => Math.Abs(x - found[j]) > 2 * Near))
                    {
                        sides.Add(found[j]);
                    }
                }

                sure += within * sides.Sum(x => Mass(k, x));
            }

            sure /= Math.Max(1, count);

            // Only stretches that tell by themselves where they belong make a part; the rest follow.
            var tells = found.Select((shift, k) => Around(likely[best][k], shift).Peak).ToArray();
            var alone = tells.Select(x => x >= Clear).ToArray();
            var clear = new List<(double From, double To, double Shift)>();
            for (var k = 0; k < found.Length; k++)
            {
                // On either side of a cut there are two shifts to choose from, and little decides.
                var before = k > 0 ? Array.LastIndexOf(alone, true, k - 1) : -1;
                var after = Array.IndexOf(alone, true, k + 1);
                var last = before < 0 ? found[k] : found[before];
                var next = after < 0 ? found[k] : found[after];
                if (alone[k] || (k > 0 && Math.Abs(last - next) > Near && tells[k] > 1 && Mass(k, found[k]) > Side))
                {
                    clear.Add((_heard[k].H.From, _heard[k].H.To, found[k]));
                }
            }

            var parts = new List<(double From, double Shift)>();
            var cuts = new List<Span>();
            for (var k = 0; k < clear.Count; k++)
            {
                if (k == 0)
                {
                    parts.Add((0, clear[k].Shift));
                }
                else if (Math.Abs(clear[k - 1].Shift - clear[k].Shift) > Near)
                {
                    cuts.Add((clear[k - 1].To, clear[k].From));
                    parts.Add(((clear[k - 1].To + clear[k].From) / 2, clear[k].Shift));
                }
            }

            if (parts.Count == 0)
            {
                parts.Add((0, found.FirstOrDefault()));
            }

            // A speed that is as far behind as this is not looked at again.
            var left = Enumerable.Range(0, rates.Length).Where(r => logs[r] > logs[best] - 25).ToArray();
            _rates = left.Select(r => rates[r]).ToArray();
            for (var k = 0; k < _heard.Count; k++)
            {
                _heard[k] = (_heard[k].H, left.Select(r => _heard[k].Likely[r]).ToArray());
            }

            return new Placed(rate, parts, sure, Math.Exp(none - top) / total, Open(rate, parts, clear, cuts));
        }

        private static double[] MakePrior()
        {
            var p = new double[Size];
            var near = 0d;
            for (var m = 0; m < Size; m++)
            {
                near += Math.Exp(-Math.Abs(m - Half) * (Step / 8));
            }

            for (var m = 0; m < Size; m++)
            {
                var off = Math.Abs(m - Half) * Step;
                p[m] = (off < 0.35 ? 0.5 / 7 : 0) + (0.3 * Math.Exp(-off / 8) / near) + (0.2 / Size);
            }

            return p;
        }

        /// <summary>JavaScript's Math.round, half up, so that both land on the same shift.</summary>
        private static int Round(double x) => (int)Math.Floor(x + 0.5);

        /// <summary>
        /// Forward over the stretches: each shift lasts, or changes to any other. Log is the
        /// logarithm of how well one speed explains all that was heard.
        /// </summary>
        private static (double Log, double[][] Ahead) Forward(double[][] likely)
        {
            var ahead = new double[likely.Length][];
            var log = 0d;
            var stay = 0d;
            for (var k = 0; k < likely.Length; k++)
            {
                var a = ahead[k] = new double[Size];
                var sum = 0d;
                for (var m = 0; m < Size; m++)
                {
                    a[m] = (k > 0 ? (stay * ahead[k - 1][m]) + (Cut / Size) : Prior[m]) * likely[k][m];
                    sum += a[m];
                }

                log += Math.Log(sum);
                stay = (1 - Cut) / sum;
            }

            return (log, ahead);
        }

        /// <summary>And back: for each stretch, how likely every shift is given all of them. Takes over <paramref name="ahead"/>.</summary>
        private static double[][] Backward(double[][] likely, double[][] ahead)
        {
            var back = Enumerable.Repeat(1d, Size).ToArray();
            for (var k = ahead.Length - 1; k >= 0; k--)
            {
                var a = ahead[k];
                var sum = 0d;
                var all = 0d;
                for (var m = 0; m < Size; m++)
                {
                    a[m] *= back[m];
                    sum += a[m];
                    back[m] *= likely[k][m];
                    all += back[m];
                }

                // Kept near 1: after a hundred stretches it would not fit in a number.
                var stay = (1 - Cut) * Size / all;
                for (var m = 0; m < Size; m++)
                {
                    a[m] /= sum;
                    back[m] = (stay * back[m]) + Cut;
                }
            }

            return ahead;
        }

        /// <summary>The weight of <paramref name="a"/> within <see cref="Near"/> of a shift, the middle of that weight, and its highest value.</summary>
        private static (double Mass, double Middle, double Peak) Around(double[] a, double shift)
        {
            double mass = 0, peak = 0, sum = 0;
            var from = (int)Math.Max(0, Math.Ceiling(((shift - Near) / Step) - 1e-6) + Half);
            var to = (int)Math.Min(Size - 1, Math.Floor(((shift + Near) / Step) + 1e-6) + Half);
            for (var m = from; m <= to; m++)
            {
                mass += a[m];
                peak = Math.Max(peak, a[m]);
                sum += a[m] * ((m - Half) * Step);
            }

            return (mass, mass > 0 ? sum / mass : shift, peak);
        }

        /// <summary>
        /// For every shift, how much likelier the stretch is there than at a shift taken at
        /// random. In a file of few lines most shifts have none in the stretch, which tells
        /// nothing: a shift that has one is then compared with the others that do. The same
        /// goes for a file that may be a part.
        /// </summary>
        private double[] Likelihood(Heard h, double rate)
        {
            // Two spans overlap by an amount that rises, stays and falls with the shift between
            // them, in straight pieces. Only the bends are written down; two sums over them
            // give the amount for every shift at once.
            var o = new double[Size];
            var bends = new double[Size + 1];
            var within = new int[Size + 1];
            double level = 0, slope = 0;

            void Add(int m, double by)
            {
                if (m >= 0 && m < Size)
                {
                    o[m] += by;
                }
            }

            void Count(double from, int by) => within[(int)Math.Min(Size, Math.Max(0, Math.Ceiling(from / Step) + Half))] += by;

            void Bend(double shift, double by)
            {
                var at = (shift / Step) + Half;
                if (at < 0)
                {
                    level -= by * at;
                    slope += by;
                }
                else if (at < Size)
                {
                    var i = (int)at;
                    bends[i] += by * (1 - (at - i));
                    bends[i + 1] += by * (at - i);
                }
            }

            void Overlap(double from, double to, double c0, double c1, double by)
            {
                Bend(from - c1, by);
                Bend(from - c0, -by);
                Bend(to - c1, -by);
                Bend(to - c0, by);
            }

            foreach (var (at, starts) in _lines)
            {
                var c0 = at.From * rate;
                var c1 = at.To * rate;
                if (c1 < h.From - Reach)
                {
                    continue;
                }

                if (c0 > h.To + Reach)
                {
                    break;
                }

                Overlap(h.From, h.To, c0, c1, Shown * Step);
                Count(h.From - c1, 1);
                Count(h.To - c0, -1);
                for (var k = 0; k < h.Speech.Count; k++)
                {
                    var (from, to) = h.Speech[k];
                    Overlap(from, to, c0, c1, Spoken * Step);

                    // Speech that was already going on when the stretch began has no start in it.
                    if (from >= h.From + 0.15)
                    {
                        var m = Round((from - c0) / Step) + Half + 6;
                        for (var i = 0; i < 12; i++)
                        {
                            Add(m - i, starts[i / 2]);
                        }
                    }

                    // Speech that gives way to a pause, in the stretch.
                    if (to <= h.To - 0.15 && (k + 1 == h.Speech.Count || h.Speech[k + 1].From - to >= 0.6))
                    {
                        var m = Round((to - c1) / Step) + Half - 6;
                        for (var i = 0; i < 18; i++)
                        {
                            Add(m + i, Ends[i / 3]);
                        }
                    }
                }
            }

            for (var m = 0; m < Size; m++)
            {
                o[m] += level;
                slope += bends[m];
                level += slope;
                within[m] += m > 0 ? within[m - 1] : 0;
            }

            var max = o.Max();
            double sum = 0, some = 0;
            var n = 0;
            for (var m = 0; m < Size; m++)
            {
                o[m] = Math.Exp(o[m] - max);
                sum += o[m];
                if (within[m] != 0)
                {
                    some += o[m];
                    n++;
                }
            }

            // Thousands of lines at one time, and those shifts may be left with nothing.
            // Before its first line and after its last any file has none, so those shifts do not count.
            var start = Math.Max(-Reach, h.From - (rate * (_lines.Count > 0 ? _lines[_lines.Count - 1].At.To : 0)));
            var end = Math.Min(Reach, h.To - (rate * (_lines.Count > 0 ? _lines[0].At.From : 0)));
            var few = some > 0 && (_part || n * Step < (end - start) / 2);
            var mean = few ? some / n : sum / Size;
            for (var m = 0; m < Size; m++)
            {
                o[m] = few && within[m] == 0 ? 1 : Odd + ((1 - Odd) * o[m] / mean);
            }

            return o;
        }

        /// <summary>Where the file could still go another way than it seems.</summary>
        private IReadOnlyList<Span> Open(double rate, List<(double From, double Shift)> parts, List<(double From, double To, double Shift)> clear, List<Span> cuts)
        {
            if (clear.Count == 0)
            {
                return Array.Empty<Span>();
            }

            var first = clear[0].From;
            var last = clear[clear.Count - 1].To;
            var start = (rate * _lines[0].At.From) + parts[0].Shift;
            var end = (rate * _lines[_lines.Count - 1].At.To) + parts[parts.Count - 1].Shift;
            int Tried(double a, double b) => _heard.Count(x => x.H.From >= a && x.H.From < b);

            // Past the last stretch that fits there may be a cut: when others there do not fit,
            // or when nothing was heard in the last quarter. The same before the first.
            bool Far(double a, double b)
            {
                var n = Tried(a, b);
                return n < Tries && (n > 0 || b - a > (end - start) / 4);
            }

            if (Far(last, end))
            {
                return new Span[] { ((last + end) / 2, end), (last, end) };
            }

            if (Far(start, first))
            {
                return new Span[] { (start, (start + first) / 2), (start, first) };
            }

            // Two may agree by chance.
            if (cuts.Count == 0 && clear.Count < Proof)
            {
                var (a, b) = clear.Select((c, k) => (k > 0 ? clear[k - 1].To : start, c.From))
                    .Append<Span>((last, end))
                    .OrderByDescending(g => g.To - g.From)
                    .First();
                return new Span[] { (a + ((b - a) / 3), b - ((b - a) / 3)), (a, b) };
            }

            foreach (var (a, b) in cuts)
            {
                var third = (b - a) / 3;
                if (third > 10 && Tried(a, b) < Tries)
                {
                    return new Span[] { (a + third, b - third), (a, b) };
                }
            }

            return Array.Empty<Span>();
        }
    }
}
