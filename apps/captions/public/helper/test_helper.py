"""The helper's folder list, container paths, fingerprint and scans. From this folder: python3 -I -m unittest"""
import json
import os
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
SCRATCH = tempfile.mkdtemp(prefix="ct-helper-test-", dir=os.environ.get("CT_SCRATCH_DIR"))
os.environ["CT_HELPER_HOME"] = os.path.join(SCRATCH, "home")
os.environ.pop("CT_FOLDERS", None)
import helper  # noqa: E402

MIB = 1 << 20
# api/work/files.ts quickPrint on the same bytes (node, once)
PIN = {
    "big": "85f4bb4b1012537af207fa6212b9b9e5aa025b89470029907e2b33d24218dbc0",
    "small": "13c01436df3bf6daf91b250be62ef681f1a5a4cf188f080e71153095f265f24e",
    "empty": "5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9",
}


def write(p, data=b"x"):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data)
    return p


def folder(d, fid="f1", host=None):
    return {"id": fid, "use": "media", "hostPath": host or d, "mountPath": d}


class Fake(helper.Helper):
    """A Helper whose server calls are written down."""

    def __init__(self, folders=(), config=None):
        super().__init__("https://server.invalid", "ctd_test", config or {"server": "x", "token": "ctd_test"})
        self.server_folders, self.sent = list(folders), []

    def call(self, method, path, body=None, **k):
        self.sent.append((method, path, body))
        return {"ok": True, "index": []}


class FolderList(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(dir=SCRATCH)
        self.mine, self.other = os.path.join(self.d, "Tiny Footage"), os.path.join(self.d, "Elsewhere")
        write(os.path.join(self.mine, "a.mp4"))
        write(os.path.join(self.other, "secret.mp4"))

    def test_folder_list_refused_off_the_list(self):
        h = Fake([folder(self.mine)])
        h.folder_list({"id": 7, "options": {"path": self.other}})
        self.assertTrue(h.sent[-1][1].endswith("/7/fail"))
        self.assertIn("not in this computer's folder list", h.sent[-1][2]["error"])
        h.folder_list({"id": 8, "options": {"path": "/", "disk": "1"}})
        self.assertTrue(h.sent[-1][1].endswith("/8/fail"))
        h.folder_list({"id": 9, "options": {"path": self.mine}})
        self.assertEqual(h.sent[-1][1], "/api/devices/relay/job/folder-list/9")
        self.assertEqual(h.sent[-1][2]["entries"], [{"path": "a.mp4", "size": 1}])

    def test_copy_root_refused_off_the_list(self):
        h = Fake()
        h.copy({"id": 3, "options": {"op": "copy", "root": self.other, "device": "dev-1"}})
        self.assertTrue(h.sent[-1][1].endswith("/3/fail"))
        self.assertIn("folder list", h.sent[-1][2]["error"])

    def test_listed_from_config_env_and_server(self):
        gone = folder(os.path.join(self.d, "not-mounted"), "f2")
        c = {"folders": [self.other]}
        fs = helper.listed([folder(self.mine), gone, {**folder(self.d, "f3"), "use": "exports"}], c)
        self.assertTrue(helper.allowed(os.path.join(self.mine, "a.mp4"), fs))
        self.assertTrue(helper.allowed(self.other, fs))
        self.assertFalse(helper.allowed(os.path.join(self.d, "not-mounted"), fs))  # the server's, but not here
        self.assertFalse(helper.allowed(self.d, fs))  # an exports folder is not read
        self.assertFalse(helper.allowed(self.mine + "x", fs))
        os.symlink(self.other, os.path.join(self.mine, "link"))
        self.assertFalse(helper.allowed(os.path.join(self.mine, "link"), helper.listed([folder(self.mine)], {})))
        os.environ["CT_FOLDERS"] = self.other
        try:
            self.assertTrue(helper.allowed(self.other, helper.listed([], {})))
        finally:
            del os.environ["CT_FOLDERS"]


class ContainerPaths(unittest.TestCase):
    F = [{"hostPath": "/mnt/tank/Tiny Footage", "mountPath": "/footage"}, {"hostPath": "/mnt/tank", "mountPath": "/tank"}]

    def test_both_ways(self):
        self.assertEqual(helper.to_host("/footage/2026/a.mp4", self.F), "/mnt/tank/Tiny Footage/2026/a.mp4")
        self.assertEqual(helper.to_mount("/mnt/tank/Tiny Footage/2026/a.mp4", self.F), "/footage/2026/a.mp4")
        self.assertEqual(helper.to_mount("/mnt/tank/other/b.mp4", self.F), "/tank/other/b.mp4")
        self.assertEqual(helper.to_host("/footage", self.F), "/mnt/tank/Tiny Footage")
        self.assertEqual(helper.to_host("/footagex/a.mp4", self.F), "/footagex/a.mp4")
        for p in ("/footage/a b/c.mov", "/tank/x.mov"):
            self.assertEqual(helper.to_mount(helper.to_host(p, self.F), self.F), p)

    def test_scan_reports_host_paths(self):
        d = tempfile.mkdtemp(dir=SCRATCH)
        write(os.path.join(d, "Shoot", "a.mp4"), b"tinyacrobatics")
        pages = list(helper.scan_pages(folder(d, host="/mnt/tank/Tiny Footage"), {}, {}, set(), pause=0))
        self.assertEqual([f["path"] for f in pages[-1]["files"]], ["/mnt/tank/Tiny Footage/Shoot/a.mp4"])

    def test_index_reads_the_mount_and_sends_the_host_path(self):
        d = tempfile.mkdtemp(dir=SCRATCH)
        write(os.path.join(d, "a.mp4"), b"tinyacrobatics")
        f = folder(d, host="/mnt/tank/Tiny Footage")
        h = Fake([f])
        h.index(f, "/mnt/tank/Tiny Footage/a.mp4")
        body = h.sent[-1][2]
        self.assertEqual((body["path"], body["name"], body["size"], body["folder"]), ("/mnt/tank/Tiny Footage/a.mp4", "a.mp4", 14, "f1"))
        self.assertEqual(body["quick"], helper.quick_print(os.path.join(d, "a.mp4")))
        n = len(h.sent)
        h.index(f, "/etc/passwd")  # not inside the folder: nothing read, nothing sent
        self.assertEqual(len(h.sent), n)


class OwnSound(unittest.TestCase):
    """A transcript of a file in this helper's folders: the sound is cut here from its own copy, never asked of the server."""

    def setUp(self):
        self.d = tempfile.mkdtemp(dir=SCRATCH)
        self.f = folder(self.d, host="/mnt/tank/Tiny Footage")
        self.h = Fake([self.f])

    def job(self, path, size):
        return {"id": 3, "kind": "transcribe", "options": {"version": "v1", "path": path, "bytes": str(size)}}

    def test_no_copy_here_is_none(self):
        write(os.path.join(self.d, "a.mp4"), b"tinyacrobatics")
        self.assertIsNone(self.h.own_sound({"id": 3, "kind": "transcribe"}))  # a recording the server holds
        self.assertIsNone(self.h.own_sound(self.job("/mnt/tank/Tiny Footage/a.mp4", 99)))  # another size: not this file
        self.assertIsNone(self.h.own_sound(self.job("/etc/passwd", os.path.getsize("/etc/passwd"))))  # off the list
        self.assertEqual(self.h.sent, [])

    @unittest.skipUnless(helper.shutil.which("ffmpeg") and helper.importlib.util.find_spec("numpy"), "needs ffmpeg and numpy")
    def test_cuts_its_own_copy(self):
        src = os.path.join(self.d, "Shoot", "tone.m4a")
        os.makedirs(os.path.dirname(src))
        helper.subprocess.run([helper.shutil.which("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", src], check=True)
        samples = self.h.own_sound(self.job("/mnt/tank/Tiny Footage/Shoot/tone.m4a", os.path.getsize(src)))
        self.assertAlmostEqual(len(samples) / 16000, 2, delta=0.1)
        self.assertGreater(float(abs(samples).max()), 0.1)
        self.assertEqual(self.h.sent, [])  # nothing asked of the server


class Quick(unittest.TestCase):
    def test_same_as_the_server(self):
        d = tempfile.mkdtemp(dir=SCRATCH)
        big = (bytes(range(251)) * (2 * MIB // 251 + 100))[:2 * MIB + 12345]
        files = {"big": big, "small": b"tinyacrobatics" * 1000, "empty": b""}
        for name, data in files.items():
            self.assertEqual(helper.quick_print(write(os.path.join(d, name), data)), PIN[name], name)
        self.assertIsNone(helper.quick_print(os.path.join(d, "none")))


class Scan(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(dir=SCRATCH)
        for i in range(7):
            write(os.path.join(self.d, f"s{i % 2}", f"c{i}.mp4"), bytes([i]) * (i + 1))
        write(os.path.join(self.d, "notes.txt"))
        write(os.path.join(self.d, ".hidden.mp4"))
        self.reads = []

    def quick(self, p):
        self.reads.append(p)
        return helper.quick_print(p)

    def test_reader_reloads_only_when_the_server_notifies_it(self):
        h = Fake()
        h.scan_cursor = 2
        def call(method, url, **kw):
            if url.endswith("after=2"):
                return {"changed": True}
            self.assertIn("folders?scans=1", url)
            h.stop = True
            return {"cursor": 3, "folders": [folder(self.d)], "revisions": {"f1": "r3"}}
        h.call = call
        h.listen_for_scans()
        self.assertEqual(h.scan_cursor, 3)
        self.assertEqual(h.server_folders[0]["revision"], "r3")
        self.assertTrue(h.rescan.is_set())

    def test_reports_completed_counts_without_indexing_zero_length_files(self):
        from unittest.mock import patch
        h = Fake([dict(folder(self.d), revision="rev")])
        path = os.path.join(self.d, "sample.mp4")
        def post(method, url, body=None, **kw):
            if url.endswith("/report"):
                return {"excluded": 1, "index": [{"folder": "f1", "path": path}]}
            h.sent.append(body)
            if body["phase"] == "finish":
                h.stop = True
        h.call = post
        h.rescan.set()
        page = {"state": "ok", "files": [{"path": path, "bytes": 0}, {"path": "known", "bytes": 2}, {"path": "skip", "bytes": 2}]}
        with patch.object(helper, "scan_pages", return_value=[page]), patch.object(h, "save_cache"), patch.object(h, "base", return_value={}):
            h.scans()
        self.assertEqual(h.sent[-1]["counts"], dict(known=1, indexed=0, settling=1, excluded=1))

    def test_request_revisits_only_the_changed_folder(self):
        from unittest.mock import patch
        h = Fake([folder(self.d, "one"), folder(self.d, "two")])
        seen = []

        def scan(f, *_):
            seen.append(f["id"])
            if len(seen) == 2:
                h.server_folders = [dict(h.server_folders[0], revision="new"), h.server_folders[1]]
                h.rescan.set()
            elif len(seen) >= 3:
                h.stop = True
            return []

        h.rescan.set()
        with patch.object(helper, "scan_pages", scan), patch.object(h, "save_cache"), patch.object(helper, "mount_rows", return_value=[]):
            h.scans()
        self.assertEqual(seen, ["one", "two", "one"])

    def test_slow_fingerprints_report_before_the_walk_finishes(self):
        from unittest.mock import patch
        with patch.object(helper.time, "monotonic", side_effect=lambda: len(self.reads)):
            pages = helper.scan_pages(folder(self.d), {}, {}, set(), quick=self.quick, pause=0)
            first = next(pages)
            self.assertEqual(len(self.reads), 2)
            self.assertNotIn("complete", first)
            rest = list(pages)
        self.assertTrue(rest[-1]["complete"])
        self.assertEqual([p["page"] for p in [first] + rest], [0, 1, 2, 3])
        self.assertEqual(sum(len(p["files"]) for p in [first] + rest), 7)

    def test_pages_share_a_scan_and_complete_on_the_last(self):
        old, helper.PAGE = helper.PAGE, 3
        try:
            cache = {}
            pages = list(helper.scan_pages(folder(self.d), cache, {}, set(), quick=self.quick, pause=0))
            self.assertEqual([len(p["files"]) for p in pages], [3, 3, 1])
            self.assertEqual(len({p["scan"] for p in pages}), 1)
            self.assertEqual([p.get("complete", False) for p in pages], [False, False, True])
            self.assertEqual([p["page"] for p in pages], [0, 1, 2])
            self.assertEqual(len(self.reads), 7)
            self.assertTrue(all(len(f["quick"]) == 64 for p in pages for f in p["files"]))
            # again: nothing read twice, a new scan id
            again = list(helper.scan_pages(folder(self.d), cache, {}, set(), quick=self.quick, pause=0))
            self.assertEqual(len(self.reads), 7)
            self.assertNotEqual(again[0]["scan"], pages[0]["scan"])
            # a file changed is read again; a file deleted leaves the cache
            write(os.path.join(self.d, "s0", "c0.mp4"), b"changed")
            os.unlink(os.path.join(self.d, "s1", "c1.mp4"))
            list(helper.scan_pages(folder(self.d), cache, {}, set(), quick=self.quick, pause=0))
            self.assertEqual(len(self.reads), 8)
            self.assertNotIn(os.path.join(self.d, "s1", "c1.mp4"), cache)
        finally:
            helper.PAGE = old

    @unittest.skipIf(os.geteuid() == 0, "root reads every folder")
    def test_an_unreadable_folder_is_named(self):
        locked = os.path.join(self.d, "s1")
        os.chmod(locked, 0)
        try:
            pages = list(helper.scan_pages(folder(self.d, host="/host"), {}, {}, set(), pause=0))
        finally:
            os.chmod(locked, 0o755)
        self.assertEqual(pages[-1]["unreadable"], ["/host/s1"])
        self.assertTrue(pages[-1]["complete"])

    def test_a_copy_reports_its_sha256(self):
        h = Fake([folder(self.d)])
        p = os.path.join(self.d, "s0", "c0.mp4")
        h.remember(p, "ab" * 32)
        files = list(helper.scan_pages(folder(self.d), h.cache, {}, set(), pause=0))[-1]["files"]
        self.assertEqual(next(f for f in files if f["path"] == p)["sha256"], "ab" * 32)
        self.assertEqual(helper.read_json(helper.SCANS)[p][3], "ab" * 32)  # kept across a restart


class States(unittest.TestCase):
    def test_disk_away_and_not_found(self):
        known = {"/mnt/tiny-share": "Tiny Footage", "/": "/"}
        f = folder("/mnt/tiny-share/Shoots")
        away = list(helper.scan_pages(f, {}, known, {"/"}))
        self.assertEqual(away, [{"id": "f1", "state": "disk_away", "disk": "Tiny Footage"}])
        mounted = list(helper.scan_pages(f, {}, known, {"/", "/mnt/tiny-share"}))
        self.assertEqual(mounted, [{"id": "f1", "state": "not_found"}])
        self.assertEqual(list(helper.scan_pages(folder("/no/such/folder"), {}, known, {"/"})), [{"id": "f1", "state": "not_found"}])

    def test_confirmed_empty_drive_and_denied_access_are_distinct(self):
        from unittest.mock import patch
        d = tempfile.mkdtemp(dir=SCRATCH)
        page, = helper.scan_pages(folder(d), {}, {d: "Tiny"}, {d})
        self.assertEqual((page["state"], page["files"], page["complete"]), ("ok", [], True))
        with patch.object(os, "scandir", side_effect=PermissionError):
            self.assertEqual(list(helper.scan_pages(folder(d), {}, {}, set())), [{"id": "f1", "state": "needs_ok"}])

    def test_an_empty_folder_is_not_listed_as_empty(self):
        d = tempfile.mkdtemp(dir=SCRATCH)
        self.assertEqual(list(helper.scan_pages(folder(d), {}, {}, set())), [{"id": "f1", "state": "not_found"}])


class Machine(unittest.TestCase):
    def test_made_once(self):
        c = {}
        a = helper.machine_id(c)
        self.assertRegex(a, r"^[\w-]{8,80}$")
        self.assertEqual(helper.machine_id(c), a)
        self.assertEqual(Fake(config={"machineId": a}).base()["machineId"], a)

    def test_report_has_version_2(self):
        h = Fake()
        h.report()
        post = next(b for m, p, b in h.sent if p == "/api/devices/relay/report")
        self.assertEqual((post["reportVersion"], post["machineId"]), (2, h.config["machineId"]))


class Security(unittest.TestCase):
    def test_token_only_to_https_or_this_computer(self):
        for ok in ("https://tools.example.test", "http://localhost:43127", "http://127.0.0.1", "http://[::1]:8080"):
            self.assertEqual(helper.checked_server(ok), ok)
        for bad in ("http://tools.example.test", "http://localhost.example.test", "http://localhost@tools.example.test",
                    "ftp://tools.example.test", "https://", "tools.example.test"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                helper.checked_server(bad)

    def test_config_is_0600_even_over_an_old_temp_file(self):
        p = os.path.join(SCRATCH, "config.json")
        with open(p + ".tmp", "w") as f:
            f.write("old")
        os.chmod(p + ".tmp", 0o644)
        helper.write_json(p, {"token": "ctd_test"})
        self.assertEqual(stat.S_IMODE(os.stat(p).st_mode), 0o600)
        with open(p) as f:
            self.assertEqual(json.load(f), {"token": "ctd_test"})


class Lease(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(dir=SCRATCH)
        self.lock = os.path.join(self.root, helper.LOCK)

    def _stale_lock(self, device="dev-old"):
        with open(self.lock, "w") as f:
            json.dump({"device": device, "at": 1}, f)
        stale = helper.time.time() - helper.LOCK_STALE_S - 60
        os.utime(self.lock, (stale, stale))

    def test_concurrent_stale_lease_has_single_winner(self):
        import threading

        for round_idx in range(15):
            self._stale_lock(f"dev-old-{round_idx}")
            barrier = threading.Barrier(2)
            winners, errors = [], []
            lock = threading.Lock()

            def take(dev):
                folder = helper.Folder(self.root, dev)
                barrier.wait()
                try:
                    folder.open()
                    with lock:
                        winners.append(dev)
                except (RuntimeError, helper.Lost) as e:
                    with lock:
                        errors.append(e)

            threads = [threading.Thread(target=take, args=(f"dev-{i}",)) for i in range(2)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

            self.assertEqual(len(winners), 1, f"round {round_idx}: winners={winners}, errors={errors}")
            self.assertEqual(len(errors), 1, f"round {round_idx}: winners={winners}, errors={errors}")
            self.assertEqual(helper.Folder(self.root, winners[0]).holder(), winners[0])
            self.assertFalse(os.path.exists(f"{self.lock}.claim"))

    def test_claim_blocks_while_fresh_and_recovers_when_stale(self):
        self._stale_lock()
        claim = f"{self.lock}.claim"
        with open(claim, "w") as f:
            f.write("")
        with self.assertRaisesRegex(RuntimeError, "Another computer"):
            helper.Folder(self.root, "dev-a").open()
        stale = helper.time.time() - helper.LOCK_STALE_S - 60
        os.utime(claim, (stale, stale))
        folder = helper.Folder(self.root, "dev-a")
        folder.open()
        self.assertTrue(folder.held)
        self.assertEqual(folder.holder(), "dev-a")
        self.assertFalse(os.path.exists(claim))
        folder.drop()

    def test_stale_claim_rename_race_restores_fresh_peer_claim(self):
        self._stale_lock()
        claim = f"{self.lock}.claim"
        with open(claim, "w") as f:
            f.write("")
        stale = helper.time.time() - helper.LOCK_STALE_S - 60
        os.utime(claim, (stale, stale))

        real_rename = helper.os.rename
        peer_ino = None
        raced = False

        def racing_rename(src, dst):
            nonlocal peer_ino, raced
            if not raced and src == claim:
                raced = True
                # Simulate another peer replacing the stale claim right before our rename runs
                os.unlink(claim)
                fd = os.open(claim, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
                os.close(fd)
                peer_ino = os.stat(claim).st_ino
            return real_rename(src, dst)

        import unittest.mock
        with unittest.mock.patch.object(helper.os, "rename", side_effect=racing_rename):
            with self.assertRaisesRegex(RuntimeError, "Another computer is writing to this folder now"):
                helper.Folder(self.root, "dev-b").open()

        self.assertTrue(raced)
        self.assertTrue(os.path.exists(claim))
        self.assertEqual(os.stat(claim).st_ino, peer_ino)



    def test_stale_claim_restore_without_hard_links_never_overwrites(self):
        self._stale_lock()
        claim = f"{self.lock}.claim"
        with open(claim, "w") as f:
            f.write("")
        stale = helper.time.time() - helper.LOCK_STALE_S - 60
        os.utime(claim, (stale, stale))

        real_rename = helper.os.rename
        raced = []
        third = []

        def racing_rename(src, dst):
            # a peer's fresh claim takes the stale one's place just before we move it
            if src == claim and not raced:
                raced.append(True)
                os.unlink(claim)
                os.close(os.open(claim, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
            return real_rename(src, dst)

        def no_hard_links(src, dst):
            # no hard links here, and a third peer has made its claim since we moved the peer's away
            os.close(os.open(dst, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
            third.append(os.stat(dst).st_ino)
            raise OSError(1, "no hard links")

        import unittest.mock
        with unittest.mock.patch.object(helper.os, "rename", side_effect=racing_rename), unittest.mock.patch.object(
            helper.os, "link", side_effect=no_hard_links
        ):
            with self.assertRaisesRegex(RuntimeError, "Another computer is writing to this folder now"):
                helper.Folder(self.root, "dev-b").open()

        self.assertTrue(raced)
        self.assertEqual(len(third), 1)
        self.assertEqual(os.stat(claim).st_ino, third[0], "the claim a peer made is still there, not overwritten")
        self.assertEqual([n for n in os.listdir(self.root) if ".stale." in n], [])


class ParakeetChunking(unittest.TestCase):
    def test_splits_at_silence_gap_instead_of_mid_speech(self):
        sr = 1000  # lightweight rate for fast exact testing
        # 25 s of steady speech energy (0.4), with a 0.8 s silence gap at 11.2 s..12.0 s (inside target=10s +- search=2.5s)
        pcm = [0.4] * (25 * sr)
        for i in range(int(11.2 * sr), int(12.0 * sr)):
            pcm[i] = 0.0
        slices = helper.split_pcm_at_silence(pcm, sample_rate=sr, target_s=10, search_s=2.5, win_ms=200, hop_ms=20)
        self.assertGreaterEqual(len(slices), 2)
        # Contiguous partition covering the entire PCM with no gaps or overlaps
        self.assertEqual(slices[0][0], 0)
        self.assertEqual(slices[-1][1], len(pcm))
        for a, b in zip(slices, slices[1:]):
            self.assertEqual(a[1], b[0])
        # First cut lands inside the silence gap (near its midpoint 11.6 s), NOT at hard 10.0 s mid-speech
        cut_s = slices[0][1] / sr
        self.assertGreaterEqual(cut_s, 11.3)
        self.assertLessEqual(cut_s, 11.9)

    def test_several_chosen_languages_hear_the_likeliest_of_them(self):
        class Info:
            language = "el"

        class FakeWhisper:
            def __init__(self):
                self.asked, self.listened = [], 0

            def detect_language(self, pcm):
                self.listened += 1
                return "el", 0.5, [("el", 0.5), ("et", 0.3), ("en", 0.2)]

            def transcribe(self, pcm, word_timestamps=False, language=None):
                self.asked.append(language)
                return [], Info()

        runner = helper.Runner()
        fake = FakeWhisper()
        runner.model = lambda mid, cuda: fake
        mid = next(k for k, v in helper.CATALOG.items() if v[1] == "faster-whisper")
        runner._run(mid, [0.0] * 16000, ["en", "et"], False)
        self.assertEqual(fake.asked, ["et"])  # heard as Greek, written in Estonian: the likeliest of the two chosen
        fake.asked.clear()
        runner._run(mid, [0.0] * 16000, ["et"], False)
        self.assertEqual(fake.asked, ["et"])
        fake.asked.clear()
        runner._run(mid, [0.0] * 16000, [], False)
        self.assertEqual(fake.asked, [None])
        self.assertEqual(fake.listened, 1)  # only several chosen languages are a question to listen for

    def test_runner_parakeet_passes_silence_aligned_offsets(self):
        class FakeRes:
            def __init__(self, tok, ts):
                self.tokens = [tok]
                self.timestamps = [ts]

        class FakeModel:
            def __init__(self):
                self.lengths = []

            def recognize(self, chunk, sample_rate=16000):
                self.lengths.append(len(chunk))
                return FakeRes(f" w{len(self.lengths)}", 0.5)

        sr = 16000
        # 140 s of speech with a 1 s silence pause at 114.0..115.0 s (so cut lands near 114.5 s instead of 120.0 s)
        pcm = [0.3] * (140 * sr)
        pcm[114 * sr:115 * sr] = [0.0] * sr
        runner = helper.Runner()
        fake = FakeModel()
        runner.model = lambda mid, cuda: fake
        out = runner._run("parakeet-tdt-0.6b-v3", pcm, ["en"], False)
        self.assertEqual(out["language"], "en")
        self.assertEqual(len(fake.lengths), 2)
        self.assertEqual(sum(fake.lengths), len(pcm))
        first_s = fake.lengths[0] / sr
        self.assertGreaterEqual(first_s, 114.1)
        self.assertLessEqual(first_s, 114.9)
        self.assertEqual([w["text"] for w in out["words"]], ["w1", "w2"])
        self.assertAlmostEqual(out["words"][1]["start"], first_s + 0.5, places=3)


if __name__ == "__main__":
    unittest.main()
