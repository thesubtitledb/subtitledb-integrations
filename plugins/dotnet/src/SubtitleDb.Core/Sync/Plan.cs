using System;
using System.Collections.Generic;
using System.Linq;
using Span = (double From, double To);

namespace SubtitleDb.Core.Sync
{
    /// <summary>
    /// Which stretches of a film to listen to: those where lines start after a pause, since
    /// speech that starts there fits one shift and few others. The same as
    /// packages/autosync/src/plan.ts.
    /// </summary>
    internal sealed class Plan
    {
        private const double Bin = 0.5;

        /// <summary>A pause that long before a line, and the start of the line can be heard.</summary>
        private const double Pause = 0.3;

        /// <summary>Shorter than this many stretches, it is a clip.</summary>
        private const int Clip = 20;

        /// <summary>The ends first: when both have the same shift there is no cut between them, and no wrong speed.</summary>
        private static readonly double[] Places =
        {
            0.06, 0.94, 0.5, 0.28, 0.72, 0.17, 0.83, 0.39, 0.61, 0.11, 0.89, 0.33, 0.67, 0.22, 0.78, 0.44,
        };

        private readonly double _length;
        private readonly double _end;

        /// <summary>Lines that start after a pause, and seconds with a line on, before each half second.</summary>
        private readonly double[] _starts;
        private readonly double[] _shown;

        /// <summary>A clip of a few minutes is cut into stretches with no gaps between, to hear all of it.</summary>
        private readonly int _step;

        public Plan(IReadOnlyList<Span> lines, double duration, double length)
        {
            _length = length;
            _step = duration < Clip * length ? (int)(length / Bin) : 1;

            // What comes after the last line is the credits.
            _end = Math.Min(duration, lines.Skip(lines.Count - 20).Select(l => l.To).Append(length).Max() + length);

            // Not to the end of the film: a file can give any length as its own.
            var n = (int)Math.Ceiling(_end / Bin);
            _starts = new double[n + 1];
            _shown = new double[n + 1];
            void Add(double[] sums, double t, double by)
            {
                var i = Math.Floor(t / Bin) + 1;
                if (i > 0 && i <= n)
                {
                    sums[(int)i] += by;
                }
            }

            var before = 0d;
            foreach (var (a, b) in lines)
            {
                if (a - before >= Pause)
                {
                    Add(_starts, a, 1);
                }

                for (var t = Math.Max(a, before); t < b; t += Bin)
                {
                    Add(_shown, t, Math.Min(Bin, b - t));
                }

                before = Math.Max(before, b);
            }

            for (var i = 1; i <= n; i++)
            {
                _starts[i] += _starts[i - 1];
                _shown[i] += _shown[i - 1];
            }
        }

        /// <summary>
        /// Where in <paramref name="within"/> the stretch starts that tells most and was not
        /// listened to yet: its lines that start after a pause, and some quiet beside them.
        /// Null when no line is left.
        /// </summary>
        public double? Pick(Span within, IReadOnlyList<Span> taken)
        {
            var wide = (int)(_length / Bin);

            // The best stretch, and the last of those right after it that tell as much.
            int best = -1, same = -1;
            var most = 0d;
            var last = Math.Min((int)Math.Floor(within.To / Bin), _starts.Length - 1) - wide;
            for (var i = (int)Math.Ceiling(Math.Max(0, within.From / Bin) / _step) * _step; i <= last; i += _step)
            {
                var t = i * Bin;
                if (taken.Any(x => t < x.To && t + _length > x.From))
                {
                    continue;
                }

                var share = (_shown[i + wide] - _shown[i]) / _length;
                var tells = _starts[i + wide] - _starts[i + 1] + (4 * Math.Min(share, Math.Max(0, 1 - share)));
                if (tells > most + 1e-6)
                {
                    most = tells;
                    best = same = i;
                }
                else if (tells > most - 1e-6 && i == same + _step)
                {
                    same = i;
                }
            }

            // A line by itself is taken in the middle: it may be early as well as late.
            return best < 0 ? null : (best + ((same - best) / 2 / _step * _step)) * Bin;
        }

        /// <summary>The <paramref name="n"/>th stretch of the film: near its place, where the lines tell most.</summary>
        public double? Stretch(int n, IReadOnlyList<Span> taken)
        {
            var place = Places[n % Places.Length] * _end;
            for (var reach = Math.Max(2 * _length, _end / 12); ; reach *= 2)
            {
                var from = Math.Max(0, place - reach);
                var to = Math.Min(_end, place + reach);
                var at = Pick((from, to), taken);
                if (at != null || (from <= 0 && to >= _end))
                {
                    return at;
                }
            }
        }
    }
}
