#!/usr/bin/env python3
"""The SubtitleDB plugin in a real HolyArrs, from a fresh install to subtitles on disk.

Runs on the HolyArrs machine (or one sharing its config folder): it copies the plugin
into the developer folder, so it must be able to write there as HolyArrs's user.

    holyarrs.py --base http://127.0.0.1:6262 --config /var/lib/holyarrs \
        --plugin <dir with plugin, holyarrs-plugin.json, icon.png> \
        --movies /data/movies --shows /data/tv [--lang en,pt-br]

Every step goes through HolyArrs's own API, as its pages do: owner, folders, scan and
adopt, developer mode, install and approve, the Plugin subtitle site, then an
automatic subtitle search for every file. It passes when each file has a subtitle in
the first language, saved from SubtitleDB, with lines in it. Exit 1 otherwise.
"""

from __future__ import annotations

import argparse
import http.cookiejar
import json
import os
import pathlib
import secrets
import shutil
import sys
import time
import urllib.error
import urllib.request

PLUGIN_ID = "subtitledb"


class HolyArrs:
    def __init__(self, base: str) -> None:
        self.base = base.rstrip("/")
        self.csrf = ""
        self.http = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

    def call(self, method: str, path: str, body=None, ok=(200, 201, 202, 204)):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.base + path, data=data, method=method)  # noqa: S310 - the HolyArrs under test
        req.add_header("Accept", "application/json")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        if self.csrf:
            req.add_header("X-CSRF-Token", self.csrf)
        try:
            with self.http.open(req, timeout=180) as r:
                raw, code = r.read(), r.status
        except urllib.error.HTTPError as e:
            raw, code = e.read(), e.code
        out = json.loads(raw) if raw[:1] in (b"{", b"[") else raw.decode(errors="replace")
        if code not in ok:
            raise SystemExit("%s %s answered %d: %s" % (method, path, code, str(out)[:300]))
        return out

    def owner(self, password: str) -> None:
        creds = {"name": "owner", "password": password}
        if self.call("GET", "/api/v1/auth/state").get("needs_setup"):
            r = self.call("POST", "/api/v1/auth/setup", creds)
        else:
            r = self.call("POST", "/api/v1/auth/login", creds)
        self.csrf = r.get("csrf") or self.call("GET", "/api/v1/auth/me")["csrf"]

    def job(self, job_id: int, wait: float = 300) -> dict:
        end = time.time() + wait
        while time.time() < end:
            j = self.call("GET", "/api/v1/jobs/%d" % job_id)
            if j.get("State") in ("done", "failed", "cancelled"):
                if j["State"] != "done":
                    raise SystemExit("job %d %s: %s" % (job_id, j["State"], j.get("Error")))
                return j.get("Result") or {}
            time.sleep(2)
        raise SystemExit("job %d still running after %ds" % (job_id, wait))


def say(*a) -> None:
    print(*a, flush=True)


def on_disk(args, lang: str, quiet: bool) -> list[str]:
    """Videos with no whole subtitle in ``lang`` beside them."""
    short = []
    for root in (args.movies, args.shows):
        for video in sorted(pathlib.Path(root).rglob("*")):
            if (
                video.suffix.lower() not in (".mkv", ".mp4", ".avi")
                or ".holyarrs-replaced" in video.parts
            ):
                continue
            # Not glob: release names carry [ and ].
            subs = sorted(
                p
                for p in video.parent.iterdir()
                if p.name.startswith(video.stem + ".")
                and p.suffix in (".srt", ".ass", ".ssa", ".vtt")
            )
            lines = {
                p.name[len(video.stem) + 1 :]: p.read_text(errors="replace").count("-->")
                for p in subs
            }
            if not quiet:
                say(
                    "  %s: %s"
                    % (video.name, ", ".join("%s %d lines" % kv for kv in lines.items()) or "none")
                )
            if sum(n for name, n in lines.items() if name.lower().startswith(lang + ".")) < 100:
                short.append("%s: no whole %s subtitle on disk" % (video.name, lang))
    return short


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:6262")
    ap.add_argument("--config", required=True, help="HolyArrs's config folder")
    ap.add_argument("--plugin", required=True, help="the built plugin and its manifest and icon")
    ap.add_argument("--movies", required=True)
    ap.add_argument("--shows", required=True)
    ap.add_argument("--lang", default="en,pt-br")
    ap.add_argument("--password-file", default=os.path.expanduser("~/.holyarrs-e2e"))
    args = ap.parse_args()
    langs = args.lang.split(",")

    # A throwaway owner for a throwaway server; the password stays in a 0600 file.
    pw = pathlib.Path(args.password_file)
    if not pw.exists():
        pw.touch(0o600)
        pw.write_text(secrets.token_urlsafe(18))
    ha = HolyArrs(args.base)
    ha.owner(pw.read_text().strip())
    ha.call("POST", "/api/v1/auth/setup/done")
    ha.call(
        "PUT",
        "/api/v1/settings/subtitles",
        # Tracks inside the video would count toward the wish, and leave nothing to search.
        {
            "languages": [{"language": lang, "hearing_impaired": "either"} for lang in langs],
            "use_built_in": False,
        },
    )

    # Library: scan each folder and adopt what the scan matched, or its best guess.
    have = {
        f["path"]: f["id"] for f in ha.call("GET", "/api/v1/library-folders")["library_folders"]
    }
    for path, kind in ((args.movies, "movie"), (args.shows, "show")):
        fid = (
            have.get(path)
            or ha.call(
                "POST", "/api/v1/library-folders", {"path": path, "kind": kind, "label": kind}
            )["id"]
        )
        # HolyArrs's details server can be slow on a first look, and pauses a new
        # install's lookups for a while when many register from one address.
        deadline = time.time() + 1800
        while True:
            plan = ha.job(ha.call("POST", "/api/v1/library-folders/%d/scan" % fid)["job_id"])[
                "plan"
            ]
            if all(f.get("match") or f.get("others") for f in plan["folders"]):
                break
            if time.time() > deadline:
                break
            why = {f.get("why") for f in plan["folders"] if not (f.get("match") or f.get("others"))}
            say("scan again in a minute: %s" % "; ".join(sorted(w for w in why if w)))
            time.sleep(60)
        picks = []
        for f in plan["folders"]:
            m = f.get("match") or (f.get("others") or [None])[0]
            if not m:
                raise SystemExit("HolyArrs found nothing for %s" % f["folder"])
            picks.append(
                {"folder": f["folder"], "tmdb_id": m["tmdb_id"]}
                if kind == "movie"
                else {"folder": f["folder"], "id": m["id"]}
            )
            say("adopt %-40s as %s (%s)" % (f["folder"], m["name"], f["status"]))
        ha.job(
            ha.call("POST", "/api/v1/library-folders/%d/adopt" % fid, {"folders": picks})["job_id"]
        )

    # The plugin from the developer folder. A host with no Landlock (an LXC, an old
    # kernel) needs the owner's OK to run plugins without the file lock.
    st = ha.call("GET", "/api/v1/plugins")
    if st.get("no_file_lock") and not st.get("allow_no_file_lock"):
        say(
            "no file lock on this host (%s): allowing plugins without it"
            % st.get("file_lock_reason")
        )
        ha.call("PUT", "/api/v1/plugins/file-lock", {"allow_without": True})
    ha.call("PUT", "/api/v1/plugins/dev-mode", {"on": True})
    dev = pathlib.Path(args.config) / "plugins" / "_dev" / PLUGIN_ID
    dev.mkdir(parents=True, exist_ok=True)
    for name in ("plugin", "holyarrs-plugin.json", "icon.png"):
        shutil.copyfile(pathlib.Path(args.plugin) / name, dev / name)
    (dev / "plugin").chmod(0o755)
    ha.call("POST", "/api/v1/plugins/%s/dev-install" % PLUGIN_ID, {})
    ha.call("POST", "/api/v1/plugins/%s/approve" % PLUGIN_ID, {"folders": {}})
    sites = ha.call("GET", "/api/v1/subtitle-sites")["sites"]
    if not any(s["url"] == "plugin://" + PLUGIN_ID for s in sites):
        ha.call(
            "POST",
            "/api/v1/subtitle-sites",
            {
                "kind": "plugin",
                "name": "SubtitleDB",
                "url": "plugin://" + PLUGIN_ID,
                "machine_made": True,
            },
        )
    for _ in range(30):
        p = next(p for p in ha.call("GET", "/api/v1/plugins")["plugins"] if p["id"] == PLUGIN_ID)
        if p.get("running"):
            break
        time.sleep(1)
    else:
        raise SystemExit(
            "the plugin did not start: %s"
            % {k: p.get(k) for k in ("enabled", "running", "error", "last_error")}
        )

    # Every file: an automatic search, then the subtitles HolyArrs saved.
    missing = ha.call("GET", "/api/v1/subtitles/missing")["missing"]
    files = {(m["file_id"], m["title_id"]) for m in missing}
    for fid, _ in sorted(files):
        ha.call("POST", "/api/v1/subtitles/search", {"file_id": fid})
    failed, deadline = [], time.time() + 300
    pending = set(files)
    while pending and time.time() < deadline:
        for fid, tid in sorted(pending):
            view = next(
                f
                for f in ha.call("GET", "/api/v1/titles/%d/subtitles" % tid)["files"]
                if f["file_id"] == fid
            )
            saved = {s["language"]: s for s in view["subtitles"] if s.get("origin") == "fetched"}
            if langs[0] in saved:
                pending.discard((fid, tid))
                say(
                    "file %d %s: %s"
                    % (
                        fid,
                        view["relative_path"],
                        {
                            lang: (v.get("origin"), v.get("made"), v.get("score"))
                            for lang, v in saved.items()
                        },
                    )
                )
        if pending:
            time.sleep(5)
    for fid, _ in pending:
        failed.append("file %d: no %s subtitle saved" % (fid, langs[0]))
    # On disk, beside each video: the first language's file, with a whole film's lines.
    # HolyArrs records a fetch before it writes the file, and writes one about every
    # 25 seconds.
    deadline = time.time() + 60 * len(files) * len(langs)
    while on_disk(args, langs[0], quiet=True) and time.time() < deadline:
        time.sleep(5)
    failed += on_disk(args, langs[0], quiet=False)
    for f in failed:
        say("FAIL", f)
    say("%s: %d files searched" % ("FAILED" if failed else "passed", len(files)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
