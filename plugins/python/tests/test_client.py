"""The client, against a fake opener, and against HTTP servers on 127.0.0.1 where what
urllib does with a redirect or a dead socket is the thing under test."""

from __future__ import annotations

import gzip
import http.client
import http.server
import io
import json
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import pytest
import subtitledb
from subtitledb.client import (
    DEFAULT_API_BASE,
    MAX_BODY,
    VERSION,
    Client,
    SubtitleDbError,
    _imdb,
    _ours,
)


class FakeResponse(io.BytesIO):
    def __init__(self, payload: bytes, headers: dict | None = None, url: str = "") -> None:
        super().__init__(payload)
        self.headers = headers or {}
        self._url = url

    def geturl(self) -> str:
        return self._url

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False


def client_with(responses, calls=None):
    """A Client whose _open pops from `responses` and records the URL it was given."""
    c = Client(api_base="https://api.example.test", retries=1)
    c.timeout = 0.1
    queue = list(responses)

    def fake_open(url, accept):
        if calls is not None:
            calls.append(url)
        item = queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    c._open = fake_open  # type: ignore[method-assign]
    c.sleep_calls = []  # type: ignore[attr-defined]
    return c


def json_response(obj, headers=None, url=""):
    return FakeResponse(json.dumps(obj).encode("utf-8"), headers, url)


def test_by_title_sends_the_query_and_the_client_name():
    calls: list[str] = []
    c = client_with([json_response({"title": {}})], calls)
    c.by_title("anatomy of a fall", limit=5)
    assert calls[0].startswith("https://api.example.test/v1/by-title?")
    assert "q=anatomy+of+a+fall" in calls[0]
    assert "limit=5" in calls[0]
    assert "client=python" in calls[0]


def test_the_name_goes_after_any_query_the_download_url_has():
    c = Client(api_base="https://api.example.test", client="bazarr")
    assert (c.with_client("https://api.example.test/get/1?ext=srt")
            == "https://api.example.test/get/1?ext=srt&client=bazarr")


def test_the_user_agent_names_the_plugin_and_its_version():
    assert Client(client="bazarr").user_agent == (
        "subtitledb-bazarr/%s (+https://thesubtitledb.org)" % VERSION)
    assert Client(client="kodi", version="0.4.2").user_agent == (
        "subtitledb-kodi/0.4.2 (+https://thesubtitledb.org)")
    assert Client(user_agent="mine/1").user_agent == "mine/1"
    # The default names this library once, not "subtitledb-subtitledb-plugin".
    assert Client().user_agent == "subtitledb-python/%s (+https://thesubtitledb.org)" % VERSION
    assert VERSION == subtitledb.__version__


def test_by_tmdb_takes_the_typed_path_and_tv_for_a_season():
    calls: list[str] = []
    c = client_with([json_response({"title": {}}) for _ in range(5)], calls)
    c.by_tmdb(1396, media_type="tv")
    c.by_tmdb(603, media_type="movie")
    c.by_tmdb(1396, season=2, episode=3)
    c.by_tmdb(1396, media_type="tv", season=2)
    c.by_tmdb(603)
    assert [urllib.parse.urlsplit(u).path for u in calls] == [
        "/v1/by-tmdb/tv/1396",
        "/v1/by-tmdb/movie/603",
        "/v1/by-tmdb/tv/1396/season/2/episode/3",
        "/v1/by-tmdb/tv/1396/season/2",
        "/v1/by-tmdb/603",
    ]


def test_by_tmdb_asks_once_when_the_title_is_missing():
    calls: list[str] = []
    body = b'{"error":"not_found","message":"no title mapped to tmdb id 9"}'
    c = client_with([urllib.error.HTTPError("u", 404, "Not Found", {}, io.BytesIO(body))], calls)
    with pytest.raises(SubtitleDbError):
        c.by_tmdb(9, media_type="tv")
    assert len(calls) == 1


def test_season_and_episode_drill_into_the_path_not_the_query():
    calls: list[str] = []
    c = client_with([json_response({"title": {}}), json_response({"title": {}})], calls)
    c.by_imdb("tt1", season=5, episode=14)
    c.by_title("Breaking Bad", season=5, episode=14)
    assert calls[0].split("?")[0].endswith("/v1/by-imdb/1/season/5/episode/14")
    assert calls[1].split("?")[0].endswith("/v1/by-title/season/5/episode/14")
    assert "q=Breaking+Bad" in calls[1]


def test_empty_parameters_are_left_off_rather_than_sent_empty():
    # `lang=` is not "no language filter", it is a filter for the empty language.
    calls: list[str] = []
    c = client_with([json_response({"title": {}})], calls)
    c.by_imdb("tt1", lang=None, format="", limit=10)
    assert "lang=" not in calls[0]
    assert "format=" not in calls[0]
    assert "limit=10" in calls[0]


def test_a_gzipped_body_is_decompressed():
    body = gzip.compress(json.dumps({"total": 1}).encode("utf-8"))
    c = client_with([FakeResponse(body, {"Content-Encoding": "gzip"})])
    assert c._get("/v1/by-imdb/1")["total"] == 1


def test_a_404_is_a_fallthrough_and_is_not_retried():
    err = urllib.error.HTTPError(
        "u", 404, "Not Found", {}, io.BytesIO(b'{"message":"no such title"}')
    )
    c = client_with([err])
    with pytest.raises(SubtitleDbError) as caught:
        c.by_imdb("tt1")
    assert caught.value.status == 404
    assert caught.value.fallthrough
    assert "no such title" in str(caught.value)


def test_a_500_is_retried_and_then_raised():
    calls: list[str] = []
    errs = [
        urllib.error.HTTPError("u", 500, "Server Error", {"Retry-After": "0"}, io.BytesIO(b"{}"))
        for _ in range(2)
    ]
    c = client_with(errs, calls)
    with pytest.raises(SubtitleDbError) as caught:
        c.by_title("x")
    assert len(calls) == 2, "a 5xx was not retried"
    assert not caught.value.fallthrough


def test_a_500_that_recovers_returns_the_second_answer():
    err = urllib.error.HTTPError("u", 503, "nope", {"Retry-After": "0"}, io.BytesIO(b"{}"))
    c = client_with([err, json_response({"total": 7})])
    assert c.by_title("x")["total"] == 7


def test_a_download_from_somewhere_else_is_refused():
    # download_url comes back inside a JSON body. A body is not a reason to fetch
    # whatever host it names.
    c = client_with([])
    with pytest.raises(SubtitleDbError, match=r"from https://example.invalid are refused"):
        c.download("https://example.invalid/evil.srt")


def test_a_body_that_is_not_json_is_a_subtitledb_error():
    # A proxy's HTML error page with a 200. Callers catch SubtitleDbError and nothing
    # else, so anything else ends the search with a traceback instead of a message.
    c = client_with([FakeResponse(b"<html>busy</html>")])
    with pytest.raises(SubtitleDbError, match="not JSON"):
        c.by_imdb("tt1")


def test_json_that_is_not_an_object_is_a_subtitledb_error():
    c = client_with([json_response([])])
    with pytest.raises(SubtitleDbError, match="not an object"):
        c.by_imdb("tt1")


def test_an_api_address_that_is_not_one_is_said_once_and_not_retried():
    # The Kodi addon's API address is free text, and a typo there is no reason to crash.
    with pytest.raises(SubtitleDbError, match=r"not a web address: api.example.test"):
        Client(api_base="api.example.test").by_title("x")


@pytest.mark.parametrize(
    ("body", "said"),
    [
        (b"", "sent nothing"),
        (b" \r\n", "sent nothing"),
        (b"<!DOCTYPE html><html><body>Sign in to the Wi-Fi</body></html>", "sent a web page"),
        (b"\n<HTML><body>Error 1020</body></HTML>", "sent a web page"),
    ],
)
def test_a_download_that_is_no_subtitle_is_a_subtitledb_error(body, said):
    # A captive portal or an error page answers 200 too. Handed to a player as a
    # subtitle it shows nothing, and the plugin would say one was loaded.
    c = client_with([FakeResponse(body)])
    with pytest.raises(SubtitleDbError, match=said):
        c.download("https://api.example.test/get/1")


def test_a_host_that_is_stopping_gets_no_new_request():
    # Kodi kills a service still running 5 s after it asks it to stop.
    calls: list[str] = []
    c = client_with([json_response({"title": {}})], calls)
    c.stopping = lambda: True
    with pytest.raises(SubtitleDbError, match="stopped"):
        c.by_title("x")
    with pytest.raises(SubtitleDbError, match="stopped"):
        c.download("https://api.example.test/get/1")
    assert calls == []


def test_a_stop_while_waiting_to_retry_ends_the_wait_and_the_retries():
    calls: list[str] = []
    err = urllib.error.HTTPError("u", 503, "busy", {"Retry-After": "8"}, io.BytesIO(b"{}"))
    c = client_with([err, json_response({"total": 1})], calls)
    asked: list[int] = []
    c.stopping = lambda: asked.append(1) or len(asked) > 1  # asked to stop after the 503
    t0 = time.monotonic()
    with pytest.raises(SubtitleDbError, match="stopped"):
        c.by_title("x")
    assert len(calls) == 1
    assert time.monotonic() - t0 < 1, "the 8 s Retry-After was waited out"


def test_a_body_cut_short_is_retried_then_a_subtitledb_error():
    calls: list[str] = []
    c = client_with([http.client.IncompleteRead(b"{"), http.client.IncompleteRead(b"{")], calls)
    with pytest.raises(SubtitleDbError, match="cannot reach"):
        c.by_imdb("tt1")
    assert len(calls) == 2


def test_a_corrupt_gzip_download_is_a_subtitledb_error():
    c = client_with([FakeResponse(b"not gzip", {"Content-Encoding": "gzip"})])
    with pytest.raises(SubtitleDbError, match="cannot download"):
        c.download("https://api.example.test/get/1")


# ---- against real sockets -------------------------------------------------


@pytest.fixture
def serve():
    """Start HTTP servers on 127.0.0.1. Each answers GETs from a table of
    path -> (status, headers, body) and records every path it was asked for."""
    servers = []

    def start(routes: dict):
        seen: list[str] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.path)
                status, headers, body = routes.get(self.path, (404, {}, b""))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        servers.append(server)
        return server.server_address[1], seen

    yield start
    for server in servers:
        server.shutdown()
        server.server_close()


def local_client(port: int) -> Client:
    return Client(api_base="http://127.0.0.1:%d" % port, retries=0, timeout=5)


def test_a_redirect_off_our_hosts_is_refused_before_it_is_followed(serve):
    # "localhost" is not the API's host, so it is somewhere else, and the redirect to
    # it must never be requested. Checking where a download landed is too late.
    elsewhere, asked_elsewhere = serve({"/evil.srt": (200, {}, b"not ours")})
    evil = "http://localhost:%d/evil.srt" % elsewhere
    ours, _ = serve({"/get/1": (302, {"Location": evil}, b""),
                     "/get/1?client=python": (302, {"Location": evil}, b""),
                     "/v1/by-imdb/1?client=python": (302, {"Location": evil}, b"")})
    c = local_client(ours)
    with pytest.raises(SubtitleDbError, match="from http://localhost:%d are refused" % elsewhere):
        c.download("http://127.0.0.1:%d/get/1" % ours)
    with pytest.raises(SubtitleDbError, match="from http://localhost:%d are refused" % elsewhere):
        c.by_imdb("tt1")
    assert asked_elsewhere == []
    # The control: urllib left to itself does go there, so the test can see a request.
    with urllib.request.urlopen("http://127.0.0.1:%d/get/1" % ours, timeout=5) as res:  # noqa: S310
        assert res.read() == b"not ours"
    assert asked_elsewhere == ["/evil.srt"]


def test_a_redirect_between_our_hosts_is_followed(serve):
    # Another port on the API's host stands in for files.thesubtitledb.org.
    srt = b"1\n00:00:01,000 --> 00:00:02,000\nhi\n"
    files, seen = serve({"/file/2": (200, {}, srt)})
    api, _ = serve({"/get/2?client=python": (
        302, {"Location": "http://127.0.0.1:%d/file/2" % files}, b"")})
    assert local_client(api).download("http://127.0.0.1:%d/get/2" % api) == srt
    assert seen == ["/file/2"]


def test_a_download_the_host_refuses_is_a_subtitledb_error(serve):
    port, _ = serve({"/get/3?client=python": (410, {}, b"gone")})
    with pytest.raises(SubtitleDbError, match="HTTP 410") as caught:
        local_client(port).download("http://127.0.0.1:%d/get/3" % port)
    assert caught.value.status == 410


def test_a_body_that_breaks_off_is_a_subtitledb_error():
    # 900 of the 1750 bytes it says it has, then the connection closes.
    with socket.create_server(("127.0.0.1", 0)) as server:
        def answer():
            for _ in range(2):
                conn, _addr = server.accept()
                with conn:
                    conn.recv(65536)
                    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 1750\r\n\r\n" + b"a" * 900)

        threading.Thread(target=answer, daemon=True).start()
        port = server.getsockname()[1]
        with pytest.raises(SubtitleDbError, match=r"900 bytes read, 850 more expected"):
            local_client(port).download("http://127.0.0.1:%d/get/1" % port)
        with pytest.raises(SubtitleDbError, match="cannot reach"):
            local_client(port).by_imdb("tt1")


def test_a_download_from_a_dead_host_is_a_subtitledb_error():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    # Nothing listens there now, so the connection is refused.
    with pytest.raises(SubtitleDbError, match="cannot download"):
        local_client(port).download("http://127.0.0.1:%d/get/4" % port)


@pytest.mark.parametrize(
    ("value", "want"),
    [("tt17009710", "17009710"), ("TT17009710", "17009710"), (17009710, "17009710")],
)
def test_imdb_normalisation(value, want):
    assert _imdb(value) == want


@pytest.mark.parametrize(
    ("api", "url", "ok"),
    [
        (DEFAULT_API_BASE, "https://api.thesubtitledb.org/get/1", True),
        (DEFAULT_API_BASE, "https://files.thesubtitledb.org/x", True),
        (DEFAULT_API_BASE, "https://thesubtitledb.org/x", True),
        (DEFAULT_API_BASE, "http://files.thesubtitledb.org/x", False),
        (DEFAULT_API_BASE, "http://api.thesubtitledb.org/get/1", False),
        (DEFAULT_API_BASE, "https://api.thesubtitledb.org.example.com/x", False),
        (DEFAULT_API_BASE, "https://notthesubtitledb.org/x", False),
        (DEFAULT_API_BASE, "ftp://api.thesubtitledb.org/x", False),
        (DEFAULT_API_BASE, "not a url", False),
        ("https://subs.example.co.uk", "https://subs.example.co.uk/x", True),
        ("https://subs.example.co.uk", "https://other.co.uk/x", False),
        ("https://subs.example.co.uk", "https://files.thesubtitledb.org/x", False),
        ("http://192.168.1.5:8080", "http://192.168.1.5:8080/x", True),
        ("http://192.168.1.5:8080", "https://192.168.1.5/x", True),
    ],
)
def test_which_hosts_count_as_ours(api, url, ok):
    assert _ours(url, api) is ok


@pytest.mark.parametrize("packed", [False, True])
def test_an_answer_is_read_up_to_a_limit(packed):
    # Packed, this is 20 KB on the wire.
    body = b" " * (MAX_BODY + 1)
    headers = {"Content-Encoding": "gzip"} if packed else {}
    c = client_with([FakeResponse(gzip.compress(body) if packed else body, headers)] * 1)
    with pytest.raises(SubtitleDbError, match="larger than 20 MB"):
        c.by_imdb("tt1")


def test_an_answer_of_exactly_the_limit_is_read():
    body = b"{}" + b" " * (MAX_BODY - 2)
    c = client_with([FakeResponse(gzip.compress(body), {"Content-Encoding": "gzip"})])
    assert c.by_imdb("tt1") == {}
