"""The Linux helper's copier (public/helper/helper.py, contracts/devices.ts COPY_KIND) without a server: the marker, an
older version into .versions/, a file in the way, a file already there, a resumed partial, a full disk, the lease a Mac
writes too, the folder that went away, partials per computer, names, op send, the folder walk.
  CT_SCRATCH_DIR=<dir> python3 apps/captions/scripts/helper-copies.test.py
"""
import errno
import fcntl
import hashlib
import importlib.util
import io
import json
import os
import shutil
import tempfile
import time
import unicodedata
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("helper", os.path.join(os.path.dirname(__file__), "../public/helper/helper.py"))
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

sha = lambda b: hashlib.sha256(b).hexdigest()
ME = "dev-helper"


class Resp(io.BytesIO):
    """A server's answer to a GET of the file, Range honoured."""

    def __init__(self, body, offset):
        super().__init__(body[offset:])
        self.status = 206 if offset else 200
        self.headers = {"content-range": f"bytes {offset}-{len(body) - 1}/{len(body)}"} if offset else {}


def fake_helper(calls):
    """A Helper with no server: each call it makes is kept in `calls`."""
    h = helper.Helper.__new__(helper.Helper)
    h.call = lambda method, path, body=None, **k: calls.append((path, body)) or {}
    h.server_folders = []  # the server's folders for this computer: none, its copy folders are its own list (COPIES)
    return h


class Copies(unittest.TestCase):
    def setUp(self):
        self.top = tempfile.mkdtemp(dir=os.environ.get("CT_SCRATCH_DIR"))
        self.root = os.path.join(self.top, "copy")
        os.mkdir(self.root)
        self.asked = []
        self.folder = None
        # a network share this computer has connected (disks()), and the helper's list of its own copy folders
        self.share = os.path.join(self.top, "share")
        os.mkdir(self.share)
        self.saved = helper.disks, helper.COPIES
        helper.disks = lambda: [{"path": self.share, "network": True}]
        helper.COPIES = os.path.join(self.top, "copies.json")

    def tearDown(self):
        helper.disks, helper.COPIES = self.saved
        shutil.rmtree(self.top)

    def job(self, op, device=ME, fetch=None, **o):
        self.folder = helper.Folder(o.get("root", self.root), device)
        return helper.copy_run({"op": op, "copy": "cp_1", "library": "lib_1", "root": self.root, **o}, fetch or self.fetch, self.folder)

    def fetch(self, url, offset):
        self.asked.append(offset)
        return Resp(self.body, offset)

    def put(self, key, body, rel, n=1, **o):
        self.body = body
        return self.job("copy", **{"key": key, "asset": "a1", "n": str(n), "rel": rel, "size": str(len(body)), "sha256": sha(body), "paths": "[]", "url": "/f", **o})

    def path(self, rel):
        return os.path.join(self.root, rel)

    def write(self, rel, body=b""):
        with open(self.path(rel), "wb") as f:
            f.write(body)

    def read(self, rel):
        with open(self.path(rel), "rb") as f:
            return f.read()

    def marker(self):
        return json.loads(self.read(helper.MARKER))

    def lock_as(self, device, at=None):
        with open(self.path(helper.LOCK), "w") as f:
            json.dump({"at": int(at or time.time()), "device": device}, f)  # as the Mac writes it

    def partials(self):
        return sorted(x for x in os.listdir(self.root) if x.endswith(".partial"))

    def test_marker_and_reconnect(self):
        self.assertEqual(self.job("check"), {"state": "reconnect"})  # no marker, not its first job
        self.assertEqual(self.job("check", init="1"), {"gone": []})
        self.assertEqual(self.marker(), {"library": "lib_1", "copy": "cp_1", "files": {}})
        # another library's marker is never taken over; the same library's is (stopped, added again)
        self.assertEqual(self.job("check", copy="cp_2", library="lib_2", init="1"), {"state": "reconnect"})
        self.assertEqual(self.job("check", copy="cp_2", init="1"), {"gone": []})
        self.assertEqual(self.marker()["copy"], "cp_2")
        self.assertEqual(self.job("check", root=self.root + "/missing"), {"state": "reconnect"})
        self.assertFalse(os.path.exists(self.path(helper.LOCK)))
        # a server that sends no computer id: a plain error
        with self.assertRaisesRegex(RuntimeError, "update the server"):
            self.job("check", device="")

    def test_versions_beside_and_gone(self):
        self.job("check", init="1")
        v1 = b"take one"
        self.assertEqual(self.put("v1", v1, "Interviews/Kitchen.mov")["done"], {"rel": "Interviews/Kitchen.mov", "size": 8, "sha256": sha(v1)})
        # the same job again (the server did not hear it): nothing fetched, the same answer
        self.asked = []
        self.assertEqual(self.put("v1", v1, "Interviews/Kitchen.mov")["done"]["rel"], "Interviews/Kitchen.mov")
        self.assertEqual(self.asked, [])
        # a newer version: the older one into .versions/ as "v1", never over one already there
        os.makedirs(self.path(".versions/Interviews"))
        self.write(".versions/Interviews/Kitchen v1.mov")
        self.put("v2", b"take two!", "Interviews/Kitchen.mov", n=2, prev="Interviews/Kitchen.mov")
        self.assertEqual(self.read("Interviews/Kitchen.mov"), b"take two!")
        self.assertEqual(self.read(".versions/Interviews/Kitchen v1 2.mov"), v1)
        self.assertEqual(self.marker()["files"]["v1"]["rel"], ".versions/Interviews/Kitchen v1 2.mov")
        # the person's own file in the way stays; the new one goes beside it
        self.write("Mine.mov", b"not ours")
        self.assertEqual(self.put("v3", b"other clip", "Mine.mov")["done"]["rel"], "Mine 2.mov")
        self.assertEqual(self.read("Mine.mov"), b"not ours")
        # this very file already there (its hash matches) counts as copied
        self.write("Here.mov", b"in place")
        self.asked = []
        self.assertEqual(self.put("v4", b"in place", "Here.mov")["done"]["rel"], "Here.mov")
        self.assertEqual(self.asked, [])
        # a file gone from the disk is reported and leaves the marker
        os.unlink(self.path("Mine 2.mov"))
        self.assertEqual(self.job("check"), {"gone": ["v3"]})
        self.assertNotIn("v3", self.marker()["files"])

    def test_check_lists_only_missing_spellings_once_per_parent_per_job(self):
        self.job("check", init="1")
        missing = ["A/One", "A/Two", "B/One", "B/Two"]
        for name in missing + ["A/Here"]:
            self.put(name, b"x", name + ".mov")
        with patch.object(os, "listdir", wraps=os.listdir) as listing:
            self.assertEqual(self.job("check"), {"gone": []})
            listing.assert_not_called()
            for name in missing:
                os.unlink(self.path(name + ".mov"))
            os.utime(self.path("A"), (1, 1))
            self.assertEqual(self.job("check"), {"gone": missing})
            self.assertEqual([c.args[0] for c in listing.call_args_list], [self.path("A"), self.path("B")])
            listing.reset_mock()
            os.unlink(self.path("A/Here.mov"))
            os.utime(self.path("A"), (1, 1))  # same stamp, new check
            self.assertEqual(self.job("check"), {"gone": ["A/Here"]})
            listing.assert_called_once_with(self.path("A"))

    def test_check_prefers_exact_then_first_unicode_match(self):
        # Three canonically equivalent spellings, in a controlled listing order.
        first, second, other = "A\u030a.mov", "Å.mov", "\u212b.mov"
        indexes = {}
        with patch.object(os, "listdir", return_value=[first, second]) as listing:
            self.assertEqual(helper.real(self.root, other, indexes=indexes), self.path(first))
            with patch.object(os.path, "lexists", return_value=True):
                self.assertEqual(helper.real(self.root, second, indexes=indexes), self.path(second))
            listing.assert_called_once_with(self.root)
            listing.return_value = [second]
            self.assertEqual(helper.real(self.root, other, make=True, indexes=indexes), self.path(second))

    def test_check_sees_rename_after_listing(self):
        self.job("check", init="1")
        self.put("a", b"x", "Missing.mov")
        self.put("b", b"x", "Café.mov")
        os.unlink(self.path("Missing.mov"))
        os.rename(self.path("Café.mov"), self.path("Other.mov"))
        listdir = os.listdir

        def rename_after_listing(parent):
            names = listdir(parent)
            if "Other.mov" in names:
                os.rename(self.path("Other.mov"), self.path(unicodedata.normalize("NFD", "Café.mov")))
                os.utime(parent, (1, 1))  # also change the stamp on coarse clocks
            return names

        with patch.object(os, "listdir", rename_after_listing):
            self.assertEqual(self.job("check"), {"gone": ["a"]})
        self.assertIn("b", self.marker()["files"])

    def test_check_retries_failed_listing(self):
        self.job("check", init="1")
        self.put("a", b"x", "One.mov")
        self.put("b", b"x", "Two.mov")
        os.unlink(self.path("One.mov"))
        os.unlink(self.path("Two.mov"))
        with patch.object(os, "listdir", side_effect=[OSError(errno.ESTALE, "share"), []]) as listing:
            self.assertEqual(self.job("check"), {"gone": ["a", "b"]})
            self.assertEqual(listing.call_count, 2)

    def test_check_reconnects_on_unmount(self):
        self.job("check", init="1")
        self.put("c", b"x", "Three.mov")
        os.unlink(self.path("Three.mov"))

        def unmount(parent):
            os.rename(parent, parent + "-away")
            raise OSError(errno.EIO, "share")

        with patch.object(os, "listdir", unmount):
            self.assertEqual(self.job("check"), {"state": "reconnect"})
        self.assertIn("c", helper.read_json(os.path.join(self.root + "-away", helper.MARKER))["files"])

    def test_marker_written_again_from_disk(self):
        # an entry another computer put in the marker on disk stays when this job writes it
        self.job("check", init="1")
        m = self.marker()
        m["files"]["mac"] = {"asset": "a", "n": 1, "rel": "Mac.mov", "size": 1, "sha256": "0" * 64}
        with open(self.path(helper.MARKER), "w") as f:
            json.dump(m, f)
        self.put("h1", b"from the helper", "Helper.mov")
        self.assertEqual(sorted(self.marker()["files"]), ["h1", "mac"])

    def test_no_adoption_without_sha(self):
        self.job("check", init="1")
        self.write("Same.mov", b"same size!")
        self.body = b"different!"
        # a file of the same size is not this file without a hash
        self.assertEqual(self.job("copy", key="s1", rel="Same.mov", size="10", paths="[]", url="/f")["done"]["rel"], "Same 2.mov")
        self.assertEqual(self.read("Same.mov"), b"same size!")
        # with no hash, the source itself counts as copied only on a share (test_no_hash_source_only_on_a_share); in a
        # folder off any share it stays, and the server's file goes beside it
        self.write("Src.mov", b"the source")
        self.asked = []
        self.assertEqual(self.job("copy", key="s2", rel="Src.mov", size="10", paths=json.dumps([self.path("Src.mov")]), url="/f")["done"]["rel"], "Src 2.mov")
        self.assertEqual(self.asked, [0])
        self.assertEqual(self.read("Src.mov"), b"the source")

    def test_final_check_reads_the_disk(self):
        self.job("check", init="1")
        body = b"the library's bytes"

        def hole(part, size, want, o, paths, fetch, folder):
            with open(part, "wb") as f:
                f.write(b"\0" * size)  # zeros on the disk, while the stream itself was right
            return sha(body)
        real, helper.write_part = helper.write_part, hole
        try:
            with self.assertRaisesRegex(RuntimeError, "checksum"):
                self.put("d1", body, "Disk.mov")
        finally:
            helper.write_part = real
        self.assertFalse(os.path.lexists(self.path("Disk.mov")))

    def test_folder_gone_before_rename(self):
        for remount in (False, True):
            with self.subTest(remount=remount):
                self.job("check", init="1")

                def unmount(part, size, want, o, paths, fetch, folder):
                    with open(part, "wb") as f:
                        f.write(self.body)
                    shutil.rmtree(self.root)
                    if remount:
                        os.mkdir(self.root)  # the empty folder under the mount point
                real, helper.write_part = helper.write_part, unmount
                try:
                    self.assertEqual(self.put("g1", b"gone", "Sub/Gone.mov"), {"state": "reconnect"})
                finally:
                    helper.write_part = real
                if remount:
                    self.assertEqual(os.listdir(self.root), [])
                else:
                    self.assertFalse(os.path.exists(self.root))
                    os.mkdir(self.root)

    def test_lease_interop(self):
        self.job("check", init="1")
        lock = self.path(helper.LOCK)
        # the Mac's lease, fresh: refused
        self.lock_as("dev-mac")
        with self.assertRaisesRegex(RuntimeError, "Another computer"):
            self.job("check")
        # 11 minutes old on the share: taken; what the helper writes is the same JSON
        os.utime(lock, (time.time() - 660, time.time() - 660))
        f = helper.Folder(self.root, ME)
        f.open()
        written = json.loads(self.read(helper.LOCK))
        self.assertEqual(set(written), {"device", "at"})
        self.assertEqual(written["device"], ME)
        f.drop()
        self.assertFalse(os.path.exists(lock))
        # an old plain-text lock is another writer's: refused while fresh, taken when stale
        self.write(helper.LOCK, b"somehost 123 abc")
        with self.assertRaises(RuntimeError):
            self.job("check")
        os.utime(lock, (0, 0))
        self.assertEqual(self.job("check"), {"gone": []})
        # a lease another computer holds is never dropped by this one
        self.lock_as("dev-mac", at=1)
        f.held = True
        f.drop()
        self.assertTrue(os.path.exists(lock))

    def test_claim_flock_prevents_live_claim_eviction_and_supports_fallback(self):
        self.job("check", init="1")
        claim = f"{self.path(helper.LOCK)}.claim"
        flock_claim = f"{self.path(helper.LOCK)}.claim.flock"
        # A live flock holder blocks concurrent Folder.open() even if .claim.flock mtime is older than LOCK_STALE_S
        fd = os.open(flock_claim, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            old = time.time() - helper.LOCK_STALE_S - 60
            os.utime(flock_claim, (old, old))
            with self.assertRaisesRegex(RuntimeError, "Another computer"):
                helper.Folder(self.root, ME).open()
            # Live holder's .claim.flock was never renamed or unlinked
            self.assertTrue(os.path.exists(flock_claim))
            self.assertFalse(os.path.exists(claim))
            self.assertEqual([x for x in os.listdir(self.root) if ".stale." in x], [])
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

        # Once unlocked (e.g. holder finished or crashed), Folder.open() succeeds immediately even with fresh .claim.flock on disk
        now = time.time()
        os.utime(flock_claim, (now, now))
        f1 = helper.Folder(self.root, ME)
        f1.open()
        f1.drop()
        # Claim lock was released when open() returned, so a subsequent open() also succeeds
        f2 = helper.Folder(self.root, ME)
        f2.open()
        f2.drop()
        # Leaving .claim.flock on disk never creates or blocks O_EXCL .claim peers
        self.assertTrue(os.path.exists(flock_claim))
        self.assertFalse(os.path.exists(claim))

        # Fallback path when fcntl is unavailable: unaffected by existing .claim.flock; fresh .claim blocks, stale .claim is reclaimed cleanly
        saved_fcntl = helper.fcntl
        helper.fcntl = None
        try:
            f_peer = helper.Folder(self.root, ME)
            f_peer.open()
            f_peer.drop()
            with open(claim, "w") as fp:
                fp.write("")
            with self.assertRaisesRegex(RuntimeError, "Another computer"):
                helper.Folder(self.root, ME).open()
            old = time.time() - helper.LOCK_STALE_S - 60
            os.utime(claim, (old, old))
            f3 = helper.Folder(self.root, ME)
            f3.open()
            f3.drop()
            self.assertFalse(os.path.exists(claim))
            self.assertEqual([x for x in os.listdir(self.root) if ".stale." in x], [])
        finally:
            helper.fcntl = saved_fcntl

    def test_claim_flock_error_cleanup_and_unsupported_fallback(self):
        self.job("check", init="1")
        claim = f"{self.path(helper.LOCK)}.claim"
        flock_claim = f"{self.path(helper.LOCK)}.claim.flock"

        # 1. ESTALE / EIO after acquiring flock must close the FD and release LOCK_EX (no leak)
        for err_no in (errno.ESTALE, errno.EIO):
            opened = []
            real_open = os.open
            real_stat = os.stat

            def spy_open(path, flags, mode=0o777, *args, **kwargs):
                fd = real_open(path, flags, mode, *args, **kwargs)
                if path == flock_claim:
                    opened.append(fd)
                return fd

            def fail_stat(path, *args, **kwargs):
                if path == flock_claim:
                    raise OSError(err_no, "simulated share error")
                return real_stat(path, *args, **kwargs)

            os.open = spy_open
            os.stat = fail_stat
            try:
                with self.assertRaises(OSError) as cm:
                    helper.Folder(self.root, ME).open()
                self.assertEqual(cm.exception.errno, err_no)
            finally:
                os.open = real_open
                os.stat = real_stat

            self.assertEqual(len(opened), 1)
            with self.assertRaises(OSError) as fd_err:
                os.fstat(opened[0])
            self.assertEqual(fd_err.exception.errno, errno.EBADF)
            # Lock was released, so a subsequent Folder.open() succeeds immediately
            f_ok = helper.Folder(self.root, ME)
            f_ok.open()
            f_ok.drop()

        # 2. EOPNOTSUPP on flock closes FD and falls back cleanly to O_CREAT | O_EXCL on .claim
        opened = []
        real_open = os.open
        real_flock = helper.fcntl.flock

        def spy_open(path, flags, mode=0o777, *args, **kwargs):
            fd = real_open(path, flags, mode, *args, **kwargs)
            if path == flock_claim:
                opened.append(fd)
            return fd

        class FakeFcntl:
            LOCK_EX = fcntl.LOCK_EX
            LOCK_NB = fcntl.LOCK_NB
            LOCK_UN = fcntl.LOCK_UN

            @staticmethod
            def flock(fd, op):
                raise OSError(errno.EOPNOTSUPP, "flock unsupported on share")

        saved_fcntl = helper.fcntl
        os.open = spy_open
        helper.fcntl = FakeFcntl
        try:
            # Succeeds via O_EXCL fallback and removes .claim on release
            f_fb = helper.Folder(self.root, ME)
            f_fb.open()
            f_fb.drop()
            self.assertFalse(os.path.exists(claim))
            self.assertEqual(len(opened), 1)
            with self.assertRaises(OSError) as fd_err:
                os.fstat(opened[0])
            self.assertEqual(fd_err.exception.errno, errno.EBADF)

            # Respects a fresh O_EXCL .claim when falling back
            with open(claim, "w") as fp:
                fp.write("")
            with self.assertRaisesRegex(RuntimeError, "Another computer"):
                helper.Folder(self.root, ME).open()
            os.unlink(claim)
        finally:
            os.open = real_open
            helper.fcntl = saved_fcntl
            _ = real_flock

    def test_claim_no_split_brain_and_save_checks_lease_holder(self):
        self.job("check", init="1")
        claim = f"{self.path(helper.LOCK)}.claim"
        flock_claim = f"{self.path(helper.LOCK)}.claim.flock"

        # 1. A live O_EXCL .claim blocks a flock peer (no split-brain) and does not leak flock
        with open(claim, "w") as fp:
            fp.write("")
        try:
            with self.assertRaisesRegex(RuntimeError, "Another computer"):
                helper.Folder(self.root, ME).open()
            # Flock was released on failure so a subsequent acquire after .claim goes away succeeds
            self.assertTrue(os.path.exists(claim))
        finally:
            os.unlink(claim)

        # 2. While a flock peer holds _claim_open(), both .claim.flock and .claim are held, blocking an O_EXCL-only peer,
        #    and release() removes .claim cleanly
        f_flock = helper.Folder(self.root, ME)
        release = f_flock._claim_open()
        try:
            self.assertTrue(os.path.exists(flock_claim))
            self.assertTrue(os.path.exists(claim))
            saved_fcntl = helper.fcntl
            helper.fcntl = None
            try:
                with self.assertRaisesRegex(RuntimeError, "Another computer"):
                    helper.Folder(self.root, "dev-excl-peer").open()
            finally:
                helper.fcntl = saved_fcntl
        finally:
            release()
        self.assertFalse(os.path.exists(claim))

        # 3. Folder.save() checks LOCK holder before writing MARKER and raises Lost() if taken over between heartbeats
        f = helper.Folder(self.root, ME)
        f.open()
        try:
            f.copy = "cp_1"
            before = self.marker()
            self.lock_as("dev-mac")
            with self.assertRaises(helper.Lost):
                f.save({"stolen": {"asset": "a1", "n": 1, "rel": "Stolen.mov", "size": 1, "sha256": "0" * 64}})
            self.assertTrue(f.lost)
            self.assertEqual(self.marker(), before)
        finally:
            f.drop()

    def test_beat_stops_a_job_taken_over(self):
        self.job("check", init="1")
        body = b"x" * (3 * helper.CHUNK)

        def stolen(url, offset):
            self.lock_as("dev-mac")
            self.folder.beat()
            return Resp(body, offset)
        self.body = body
        with self.assertRaises(helper.Lost):
            self.job("copy", fetch=stolen, key="b1", rel="Big.mov", size=str(len(body)), sha256=sha(body), paths="[]", url="/f")
        self.assertFalse(os.path.lexists(self.path("Big.mov")))
        self.assertEqual(json.loads(self.read(helper.LOCK))["device"], "dev-mac")

    def test_taken_over_is_never_reported_done(self):
        self.job("check", init="1")
        calls = []
        h = fake_helper(calls)
        body = b"y" * 100

        def stolen(url, offset):
            self.lock_as("dev-mac")
            time.sleep(0.3)  # the beat comes meanwhile
            return Resp(body, offset)
        h.fetch = stolen
        beat, helper.BEAT_S = helper.BEAT_S, 0.05
        try:
            h.copy({"id": 7, "options": {"op": "copy", "device": ME, "copy": "cp_1", "library": "lib_1", "root": self.root, "key": "t1",
                                         "rel": "T.mov", "size": "100", "sha256": sha(body), "paths": "[]", "url": "/f"}})
        finally:
            helper.BEAT_S = beat
        self.assertEqual([p for p, b in calls if not (b or {}).get("beat")], ["/api/devices/relay/job/copy/7/fail"])
        self.assertFalse(os.path.lexists(self.path("T.mov")))

    def test_sweep_own_partials_only(self):
        self.job("check", init="1")
        self.write(".Old.mov.dev-helper.partial")
        os.utime(self.path(".Old.mov.dev-helper.partial"), (0, 0))
        self.write(".New.mov.dev-helper.partial")
        self.write(".Theirs.mov.dev-mac.partial")
        os.utime(self.path(".Theirs.mov.dev-mac.partial"), (0, 0))
        self.job("check")
        self.assertEqual(self.partials(), [".Theirs.mov.dev-mac.partial"])
        # a copy job sweeps too, but keeps (and resumes with Range) its own file's partial
        self.write(".Gone.mov.dev-helper.partial")
        body = b"0123456789" * 1000
        self.write(".Resumed.bin.dev-helper.partial", body[:4000])
        self.put("r1", body, "Resumed.bin")
        self.assertEqual(self.asked, [4000])
        self.assertEqual(self.read("Resumed.bin"), body)
        self.assertEqual(self.partials(), [".Theirs.mov.dev-mac.partial"])

    def test_names(self):
        self.job("check", init="1")
        nfd = unicodedata.normalize("NFD", "Café.mov")
        self.write(nfd, b"cafe clip")
        # an NFD name on the disk is the same name: this very file (by hash), and never overwritten when it is another
        self.asked = []
        self.assertEqual(self.put("n1", b"cafe clip", "Café.mov")["done"]["rel"], "Café.mov")
        self.assertEqual(self.asked, [])
        self.assertEqual(self.put("n2", b"another", "Café.mov")["done"]["rel"], "Café 2.mov")
        self.assertEqual(self.read(nfd), b"cafe clip")
        # "\" becomes "_"
        self.assertEqual(self.put("n3", b"slash", "a\\b.mov")["done"]["rel"], "a_b.mov")
        self.assertEqual(self.read("a_b.mov"), b"slash")
        # a long stem is trimmed so the partial's name fits 255 bytes
        rel = self.put("n4", b"long", "é" * 200 + ".mov")["done"]["rel"]
        self.assertLessEqual(len(os.path.basename(helper.part_of(rel, ME)).encode()), 255)
        self.assertTrue(rel.startswith("éé") and rel.endswith(".mov"))
        self.assertEqual(self.read(rel), b"long")

    def test_path_checksum_and_outside(self):
        self.job("check", init="1")
        body = b"0123456789" * 1000
        # a path on this computer with the right size is read, not the server
        src = os.path.join(self.share, "src.mov")
        with open(src, "wb") as f:
            f.write(body)
        self.assertEqual(self.put("p1", body, "From path.bin", paths=json.dumps(["/nope", src]))["done"]["sha256"], sha(body))
        self.assertEqual(self.asked, [])
        # a file that is not the library's is never put in place
        self.body = body
        with self.assertRaises(RuntimeError):
            self.job("copy", key="p3", rel="Bad.bin", size=str(len(body)), sha256="0" * 64, paths="[]", url="/f")
        self.assertFalse(os.path.lexists(self.path("Bad.bin")))
        self.assertEqual(self.partials(), [])
        # a path outside the folder is refused
        with self.assertRaises(RuntimeError):
            self.put("p4", body, "../out.bin")

    def test_full(self):
        self.job("check", init="1")

        def full(url, offset):
            raise OSError(errno.ENOSPC, "No space left on device")
        self.assertEqual(self.job("copy", fetch=full, key="f", rel="F.bin", size="3", paths="[]", url="/f"), {"state": "full"})

    def test_send(self):
        body = b"the original" * 500
        src = os.path.join(self.share, "orig.mov")
        with open(src, "wb") as f:
            f.write(body)
        got = []

        def post(url, f, size):
            got.append((url, f.read(), size))
            return {}
        o = {"op": "send", "key": "k", "size": str(len(body)), "url": "/api/devices/relay/job/copy/9/file", "paths": json.dumps(["/nope", src])}
        calls = []
        h = fake_helper(calls)
        h.post = post
        h.copy({"id": 9, "options": o})
        self.assertEqual(got, [("/api/devices/relay/job/copy/9/file", body, len(body))])
        self.assertEqual(calls, [])
        # not at that size any more: the job fails with why
        h.copy({"id": 9, "options": {**o, "size": "5"}})
        self.assertEqual(calls, [("/api/devices/relay/job/copy/9/fail", {"error": "The original is not on this computer any more"})])

    def test_readable_only_media_on_a_share_or_own_copy(self):
        """A server can't have the helper read any file it names (a key in ~/.ssh, found by its size)."""
        key = b"-----BEGIN OPENSSH PRIVATE KEY-----" + b"x" * 364
        ssh = os.path.join(self.top, "home", ".ssh")
        os.makedirs(ssh)
        with open(os.path.join(ssh, "id_ed25519"), "wb") as f:
            f.write(key)
        self.assertIsNone(helper.readable([os.path.join(ssh, "id_ed25519")], len(key)))
        # named with a media extension, or linked from inside the share: still outside it
        os.symlink(os.path.join(ssh, "id_ed25519"), os.path.join(ssh, "id.mov"))
        self.assertIsNone(helper.readable([os.path.join(ssh, "id.mov")], len(key)))
        os.symlink(os.path.join(ssh, "id_ed25519"), os.path.join(self.share, "take.mov"))
        self.assertIsNone(helper.readable([os.path.join(self.share, "take.mov")], len(key)))
        # not a media file, even on the share
        with open(os.path.join(self.share, "notes.txt"), "wb") as f:
            f.write(b"12345")
        self.assertIsNone(helper.readable([os.path.join(self.share, "notes.txt")], 5))
        # a video on the share is read
        clip = os.path.join(self.share, "Day 1", "Kitchen.MOV")
        os.makedirs(os.path.dirname(clip))
        with open(clip, "wb") as f:
            f.write(b"video")
        self.assertEqual(helper.readable([os.path.join(self.top, "nope.mov"), clip], 5), os.path.realpath(clip))
        self.assertIsNone(helper.readable([clip], 6))
        # in a copy folder only a file its marker lists as copied, at its rel and size: never the person's own video
        # that was in the folder the server named as a copy
        self.write("In copy.mov", b"copy!")
        self.assertIsNone(helper.readable([self.path("In copy.mov")], 5))
        self.job("check", init="1")
        self.assertIsNone(helper.readable([self.path("In copy.mov")], 5))
        self.put("c1", b"copied", "Copied.mov")
        self.assertEqual(helper.readable([self.path("Copied.mov")], 6), os.path.realpath(self.path("Copied.mov")))
        self.assertIsNone(helper.readable([self.path("Copied.mov")], 5))
        # send refuses the key: "not on this computer"
        calls = []
        h = fake_helper(calls)
        h.post = lambda url, f, size: self.fail("the key was sent")
        h.copy({"id": 3, "options": {"op": "send", "key": "k", "size": str(len(key)), "url": "/api/devices/relay/job/copy/3/file", "paths": json.dumps([os.path.join(ssh, "id_ed25519")])}})
        self.assertEqual(calls, [("/api/devices/relay/job/copy/3/fail", {"error": "The original is not on this computer any more"})])

    def test_no_hash_source_only_on_a_share(self):
        """With no sha256, a file at rel counts as copied only when it is the source on a share: a server that names a
        home folder as a copy and a video in it as rel and source gets nothing recorded, and nothing sent."""
        self.job("check", init="1")
        self.write("Home.mov", b"homevideo")
        with self.assertRaises(RuntimeError):  # it goes beside, and there is no other place to read it from
            self.job("copy", key="h1", rel="Home.mov", size="9", paths=json.dumps([self.path("Home.mov")]))
        self.assertNotIn("h1", helper.read_json(self.path(helper.MARKER))["files"])
        self.assertEqual(self.read("Home.mov"), b"homevideo")
        self.assertIsNone(helper.readable([self.path("Home.mov")], 9))
        calls = []
        h = fake_helper(calls)
        h.post = lambda url, f, size: self.fail("the video was sent")
        h.copy({"id": 4, "options": {"op": "send", "key": "h1", "size": "9", "url": "/api/devices/relay/job/copy/4/file", "paths": json.dumps([self.path("Home.mov")])}})
        self.assertEqual(calls, [("/api/devices/relay/job/copy/4/fail", {"error": "The original is not on this computer any more"})])
        # a copy folder on a share: the clip indexed in place there is the source, and counts as copied
        on_share = os.path.join(self.share, "Copy")
        os.mkdir(on_share)
        self.job("check", init="1", root=on_share, copy="cp_2")
        with open(os.path.join(on_share, "Kitchen.mov"), "wb") as f:
            f.write(b"kitchen")
        done = self.job("copy", root=on_share, copy="cp_2", key="k1", rel="Kitchen.mov", size="7", paths=json.dumps([os.path.join(on_share, "Kitchen.mov")]))["done"]
        self.assertEqual(done, {"rel": "Kitchen.mov", "size": 7, "sha256": sha(b"kitchen")})

    def test_folder_walk(self):
        for p in ("a/b/c", "a/.hidden", "z.app/inside"):
            os.makedirs(self.path(p))
        self.write("a/f.txt", b"12345")
        os.symlink("/", self.path("link"))
        w = helper.folder_walk(self.root, 2, False)
        self.assertEqual(w["entries"], [{"path": "a", "dir": True}, {"path": "z.app", "dir": True}, {"path": "a/b", "dir": True}, {"path": "a/f.txt", "size": 5}])
        self.assertEqual(w["deeper"], 1)
        with self.assertRaises(RuntimeError):
            helper.folder_walk("/", 1, False)
        self.assertTrue(any(e.get("dir") for e in helper.folder_walk("/", 1, True)["entries"]))


if __name__ == "__main__":
    unittest.main()
