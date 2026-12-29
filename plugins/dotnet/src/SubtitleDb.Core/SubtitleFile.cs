using System;
using System.Linq;

namespace SubtitleDb.Core
{
    /// <summary>
    /// The parts of a subtitle file's name that come from the API: its extension and its
    /// language. Only what is listed here ever becomes part of a path.
    /// </summary>
    public static class SubtitleFile
    {
        private static readonly string[] Extensions = { "srt", "ass", "ssa", "sub", "vtt" };

        /// <summary>The extension for a format: srt when none is given, null for one that is not a subtitle's.</summary>
        public static string? Extension(string? format)
        {
            if (string.IsNullOrWhiteSpace(format))
            {
                return Extensions[0];
            }

            var name = format!.Trim().TrimStart('.').ToLowerInvariant();
            return Extensions.Contains(name) ? name : null;
        }

        /// <summary>A language code of two or three letters, else <c>und</c>, undetermined.</summary>
        public static string Language(string? code)
        {
            var name = (code ?? string.Empty).ToLowerInvariant();
            return (name.Length == 2 || name.Length == 3) && name.All(c => c >= 'a' && c <= 'z') ? name : "und";
        }
    }
}
