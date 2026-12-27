using SubtitleDb.Core;
using Xunit;

namespace SubtitleDb.Tests
{
    public class FileIdTests
    {
        private const string Code = "_kOVeBbnPC32-At3j4PI7_";

        [Theory]
        [InlineData("https://api.thesubtitledb.org/get/" + Code, Code)]
        [InlineData("https://api.thesubtitledb.org/get/" + Code + "?client=emby", Code)]
        [InlineData("https://api.thesubtitledb.org/get/" + Code + ".srt", Code)]
        [InlineData("https://api.thesubtitledb.org/get/481207", "481207")]
        [InlineData("https://api.thesubtitledb.org/elsewhere", "7")]
        [InlineData("https://api.thesubtitledb.org/get/../../x", "7")]
        [InlineData(null, "7")]
        public void ARowGoesByWhatItsAddressSays(string? url, string expected)
        {
            Assert.Equal(expected, new SubtitleRow { Id = 7, DownloadUrl = url }.FileId);
        }

        [Theory]
        [InlineData(Code, true)]
        [InlineData("481207", true)]
        [InlineData("0", false)]
        [InlineData("", false)]
        [InlineData(null, false)]
        [InlineData("99999999999", false)]
        [InlineData("../../app/subtitles/1.", false)]
        [InlineData("abc", false)]
        public void OnlyACodeOrANumberIsAnId(string? id, bool ok)
        {
            Assert.Equal(ok, SubtitleDbClient.IsFileId(id));
        }
    }
}
