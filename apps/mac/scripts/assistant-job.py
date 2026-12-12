"""Wait for one command and keep its result beside the work, across chat or SSH disconnects."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def stamp(path):
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return [info.st_ino, info.st_size, info.st_mtime_ns] if path.is_file() and info.st_size else None


def main(args):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", type=Path)
    parser.add_argument("--output", action="append", type=Path)
    parser.add_argument("--retry", action="store_true")
    split = args.index("--") if "--" in args else len(args)
    options = parser.parse_args(args[:split])
    command = args[split + 1:]
    job = options.job.resolve()
    log = Path(str(job) + ".log")
    lock = Path(str(job) + ".lock")
    if not command and not job.exists():
        parser.error("No record for this job")
    outputs = [str(p.resolve()) for p in options.output or []]
    if command and not outputs:
        parser.error("Specify the expected file with --output")

    def report(record, state):
        summary = dict(record, state=state, log=str(log))
        if log.exists():
            info = log.stat()
            summary.update(logBytes=info.st_size, lastOutput=info.st_mtime)
        print(json.dumps(summary), flush=True)

    def save(state, **values):
        record.update(state=state, **values)
        tmp = Path(str(job) + ".writing")
        tmp.write_text(json.dumps(record))
        tmp.replace(job)

    # The child holds the same lock. If its observer dies, a reconnect cannot start a second renderer.
    with lock.open("a") as guard:
        try:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            report(json.loads(job.read_text()) if job.exists() else {}, "running")
            return 0 if not command else 1
        record = json.loads(job.read_text()) if job.exists() else {}
        signature = hashlib.sha256(json.dumps([os.getcwd(), command, outputs]).encode()).hexdigest()
        if record:
            state = record["state"]
            if state == "running":
                state = "interrupted"
            if state == "completed" and any(stamp(Path(p)) != value for p, value in record["files"].items()):
                state = "outputs changed"
            if not command or state == "completed" or not options.retry:
                report(record, state)
                return 0 if not command or (state == "completed" and signature == record["signature"]) else 1
        before = {p: stamp(Path(p)) for p in outputs}
        record = dict(signature=signature, started=time.time(), outputs=outputs)
        save("running")
        with log.open("ab") as stream:
            try:
                proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=stream,
                                        stderr=subprocess.STDOUT, pass_fds=(guard.fileno(),))
            except OSError as exc:
                save("failed", ended=time.time(), error=exc.strerror)
                report(record, "failed")
                return 1
            save("running", pid=proc.pid)
            code = proc.wait()
        files = {p: stamp(Path(p)) for p in outputs}
        missing = [p for p in outputs if files[p] is None or files[p] == before[p]]
        state = "failed" if code else "outputs missing or unchanged" if missing else "completed"
        save(state, exitCode=code, ended=time.time(), files=files, unverified=missing)
        report(record, state)
        return 0 if state == "completed" else 1


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(main(sys.argv[1:]))
