using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Span = (double From, double To);

namespace SubtitleDb.Core.Sync
{
    /// <summary>
    /// How much of a film is looked at, and how sure it has to be. Nobody waits for the file
    /// here, and a wrong one is worse than none: more is heard than in a browser, and it has
    /// to be surer.
    /// </summary>
    public sealed class Limits
    {
        /// <summary>Seconds of a stretch.</summary>
        public double Length { get; set; } = 10;

        /// <summary>Stretches asked for together, until there are <see cref="Least"/>. After that each depends on those before it.</summary>
        public int First { get; set; } = 4;

        public int Least { get; set; } = 16;

        /// <summary>The least with a cut in the film: where there is one there may be more.</summary>
        public int WithCuts { get; set; } = 40;

        /// <summary>Stretches after which it gives up, not counting those that look for a cut.</summary>
        public int Most { get; set; } = 80;

        /// <summary>Stretches that look for the place of a cut.</summary>
        public int Closer { get; set; } = 30;

        /// <summary>The file may have only a part of what is said.</summary>
        public bool Part { get; set; }

        /// <summary>As sure as this, and it stops asking where the file belongs.</summary>
        public double Sure { get; set; } = 0.99;

        /// <summary>As sure as this in the end, and the file is moved.</summary>
        public double Enough { get; set; } = 0.98;

        /// <summary>
        /// For a film of which the lines of another file are looked at and not its sound: 30 s,
        /// up to a minute for four lines of a file that has few, and at least six stretches of
        /// a short video.
        /// </summary>
        public static Limits ForLines(IReadOnlyList<Span> lines, double duration)
        {
            var gaps = lines.Skip(1).Select((l, k) => l.From - lines[k].From).OrderBy(g => g).ToList();
            var gap = gaps.ElementAtOrDefault(gaps.Count / 2);
            return new Limits
            {
                Length = Math.Max(5, Math.Floor(Math.Min(Math.Min(60, Math.Max(30, 4 * gap)), duration / 6))),
                First = 12,
                Least = 12,
                Most = 40,
                Part = true,
            };
        }
    }

    /// <summary>
    /// Finds where a file belongs with as little of the film as it takes: both ends, more in
    /// between until enough of them agree, and closer to a cut when there is one. The same as
    /// packages/autosync/src/search.ts, without the early answer for somebody who watches.
    /// </summary>
    public static class Search
    {
        /// <param name="lines">Start and end of each line, as the file has them, in order.</param>
        /// <param name="duration">The film's length in seconds.</param>
        /// <param name="hear">What is said in these stretches of the film. Nothing at all when it is of no use to go on.</param>
        /// <param name="limits">How long to look.</param>
        public static async Task<Placed> RunAsync(IReadOnlyList<Span> lines, double duration, Func<IReadOnlyList<Span>, Task<IReadOnlyList<Heard>>> hear, Limits limits)
        {
            var aligner = new Aligner(lines, limits.Part);
            var taken = new List<Span>();
            Placed? now = null;
            int asked = 0, close = 0;
            while (true)
            {
                var few = asked < Math.Min(now?.Parts.Count > 1 ? limits.WithCuts : limits.Least, limits.Most);
                if (now != null && !few && (now.Strange >= limits.Sure || (now.Sure >= limits.Sure && now.Open.Count == 0)))
                {
                    return now;
                }

                var plan = new Plan(now == null ? lines : Moved(lines, now), duration, limits.Length);
                var next = new List<Span>();
                while (next.Count < (now == null || few ? limits.First : 1))
                {
                    double? from = null;
                    if (now == null || few || now.Sure < limits.Sure)
                    {
                        from = asked < limits.Most ? plan.Stretch(asked++, taken) : null;
                    }
                    else if (close++ < limits.Closer)
                    {
                        from = now.Open.Select(at => plan.Pick(at, taken)).FirstOrDefault(at => at != null);
                    }

                    if (from == null)
                    {
                        break;
                    }

                    taken.Add((from.Value, from.Value + limits.Length));
                    next.Add((from.Value, Math.Min(from.Value + limits.Length, duration)));
                }

                var heard = next.Count == 0 ? Array.Empty<Heard>() : await hear(next).ConfigureAwait(false);
                foreach (var h in heard)
                {
                    aligner.Add(h);
                }

                if (heard.Count == 0)
                {
                    return now ?? aligner.Place();
                }

                now = aligner.Place();
            }
        }

        /// <summary>The lines where <paramref name="p"/> puts them on the film.</summary>
        private static List<Span> Moved(IEnumerable<Span> lines, Placed p) =>
            lines.Select(l => p.Put(l)).Where(l => l != null).Select(l => l!.Value).ToList();
    }
}
