"""Run with python3 assistant-job.test.py on macOS or Linux."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class CommandTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.cwd = Path(self.folder.name)
        self.cli = [sys.executable, str(Path(__file__).with_name("assistant-job.py").resolve()), "job.json"]
        self.write = "open('output', 'a').write('once')"

    def args(self, code, retry=False):
        return self.cli + (["--retry"] if retry else []) + ["--output", "output", "--", sys.executable, "-c", code]

    def call(self, args, success=True):
        done = subprocess.run(args, cwd=self.cwd, capture_output=True, text=True, timeout=10)
        self.assertEqual(done.returncode == 0, success, done.stderr)
        return json.loads(done.stdout)

    def test_output_is_verified_again_without_repeating_a_successful_command(self):
        self.assertEqual(self.call(self.args(self.write))["state"], "completed")
        self.assertEqual(self.call(self.args(self.write))["state"], "completed")
        self.assertEqual((self.cwd / "output").read_text(), "once")
        (self.cwd / "output").unlink()
        self.assertEqual(self.call(self.cli)["state"], "outputs changed")
        self.assertEqual(self.call(self.args(self.write), False)["state"], "outputs changed")

    def test_missing_unchanged_and_failed_outputs(self):
        self.assertIn("output", self.call(self.args("pass"), False)["unverified"][0])
        (self.cwd / "output").write_text("old")
        self.assertIn("unchanged", self.call(self.args("pass", True), False)["state"])
        result = self.call(self.args("raise SystemExit(7)", True), False)
        self.assertEqual(result["exitCode"], 7)
        self.assertEqual(self.call(self.args(self.write, True))["state"], "completed")

    def test_reconnect_while_worker_holds_the_job(self):
        # A pipe gives the test a deterministic start and finish, including when the supervisor vanishes.
        import os
        os.mkfifo(self.cwd / "ready")
        os.mkfifo(self.cwd / "finish")
        os.mkfifo(self.cwd / "finished")
        code = "open('ready','w').close();open('finish').read();" + self.write + ";open('finished','w').close()"
        with subprocess.Popen(self.args(code), cwd=self.cwd, stdout=subprocess.DEVNULL) as proc:
            with (self.cwd / "ready").open():
                pass
            try:
                self.assertEqual(self.call(self.cli)["state"], "running")
                proc.terminate()
                proc.wait(timeout=5)
                self.assertEqual(self.call(self.args(self.write, True), False)["state"], "running")
            finally:
                with (self.cwd / "finish").open("w"):
                    pass
                with (self.cwd / "finished").open():
                    pass
        # Wait for the worker to close its files. A process name or a reused PID proves nothing.
        import fcntl
        with (self.cwd / "job.json.lock").open() as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
        self.assertEqual(self.call(self.cli)["state"], "interrupted")
        self.assertEqual((self.cwd / "output").read_text(), "once")


if __name__ == "__main__":
    unittest.main()
