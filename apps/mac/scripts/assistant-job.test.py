"""Run with python3 assistant-job.test.py on macOS or Linux."""

import json
import os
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
        # A pipe gives the test a deterministic start and finish, including when the observer vanishes.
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
        result = self.call(self.cli + ["--wait"])
        self.assertEqual(result["state"], "completed")
        self.assertEqual(self.call(self.args(code))["pid"], result["pid"])
        self.assertEqual((self.cwd / "output").read_text(), "once")

    def test_stop_and_retry_have_separate_run_ids(self):
        os.mkfifo(self.cwd / "ready")
        args = self.args("open('ready','w').close();import time;time.sleep(60)")
        args[3:3] = ["--track", "chat"]
        with subprocess.Popen(args, cwd=self.cwd, stdout=subprocess.DEVNULL) as proc:
            with (self.cwd / "ready").open():
                pass
            pointer = next((self.cwd / "chat").glob("*.json"))
            live = json.loads(pointer.read_text())
            self.assertEqual(live["state"], "running")
            self.assertEqual(live["job"], str(self.cwd / "job.json"))
            self.assertNotIn("time.sleep", pointer.read_text())
            stopped = self.call(self.cli + ["--stop"])
            self.assertEqual(stopped["state"], "stopped")
            self.assertNotEqual(proc.wait(timeout=5), 0)
            self.assertEqual(json.loads(pointer.read_text())["state"], "stopped")
        self.assertEqual(self.call(self.cli + ["--wait"], False)["state"], "stopped")
        retry = self.call(self.args(self.write, True))
        self.assertNotEqual(retry["run"], live["run"])
        self.assertEqual(retry["state"], "completed")

    def test_relaunch_can_stop_a_detached_worker_and_a_later_attempt_is_independent(self):
        os.mkfifo(self.cwd / "ready")
        args = self.args("open('ready','w').close();import time;time.sleep(30)")
        args[3:3] = ["--track", "brief/first"]
        with subprocess.Popen(args, cwd=self.cwd, stdout=subprocess.DEVNULL) as proc:
            with (self.cwd / "ready").open():
                pass
            proc.kill()
            proc.wait(timeout=5)
        (self.cwd / "brief/first/.stopped").touch()
        self.assertEqual(self.call(self.cli + ["--wait"], False)["state"], "stopped")
        later = self.args(self.write, True)
        later[3:3] = ["--track", "brief/first"]
        self.assertEqual(self.call(later, False)["state"], "stopped")
        self.assertFalse((self.cwd / "output").exists())
        later[4] = "brief/second"
        self.assertEqual(self.call(later)["state"], "completed")

    def test_resumed_pass_can_stop_its_original_render(self):
        os.mkfifo(self.cwd / "ready")
        args = self.args("open('ready','w').close();import time;time.sleep(15)")
        args[3:3] = ["--track", "brief/first"]
        with subprocess.Popen(args, cwd=self.cwd, stdout=subprocess.DEVNULL) as proc:
            with (self.cwd / "ready").open():
                pass
            later = self.cwd / "brief/second"
            later.mkdir()
            (later / ".stopped").touch()
            result = self.call(self.cli + ["--wait", "--track", "brief/second"], False)
            self.assertEqual(result["state"], "stopped")
            self.assertNotEqual(proc.wait(timeout=5), 0)

    def test_stop_waits_for_descendants_before_releasing_the_output(self):
        os.mkfifo(self.cwd / "ready")
        child = ("import signal,time;signal.signal(signal.SIGTERM, signal.SIG_IGN);"
                 "open('ready','w').close();time.sleep(1.4);open('output','w').write('old')")
        leader = f"import subprocess,sys;subprocess.run([sys.executable,'-c',{child!r}])"
        with subprocess.Popen(self.args(leader), cwd=self.cwd, stdout=subprocess.DEVNULL) as proc:
            with (self.cwd / "ready").open():
                pass
            self.assertEqual(self.call(self.cli + ["--stop"])["state"], "stopped")
            self.assertNotEqual(proc.wait(timeout=5), 0)
        self.assertEqual((self.cwd / "output").read_text(), "old")
        self.assertEqual(self.call(self.args("open('output','w').write('new')", True))["state"], "completed")
        self.assertEqual((self.cwd / "output").read_text(), "new")

    def test_wait_after_failure_reports_the_exit_status(self):
        self.call(self.args("raise SystemExit(12)"), False)
        self.assertEqual(self.call(self.cli + ["--wait"], False)["exitCode"], 12)
        self.assertEqual(self.call(self.args(self.write), False)["state"], "failed")


if __name__ == "__main__":
    unittest.main()
