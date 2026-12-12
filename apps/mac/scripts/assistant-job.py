"""Wait for one command and keep its result beside the work, across chat or SSH disconnects."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import uuid


def stamp(path):
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return [info.st_ino, info.st_size, info.st_mtime_ns] if path.is_file() and info.st_size else None


def stop_group(proc):
    # The leader can exit immediately while an encoder it started is still
    # writing. Keep the output lock until every member of this group is gone.
    deadline = time.monotonic() + 5
    sig = signal.SIGTERM
    while True:
        proc.poll()  # reap the leader so it cannot keep an empty group alive
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            return proc.wait()
        if sig == signal.SIGKILL:
            deadline = float("inf")
        sig = signal.SIGKILL if time.monotonic() >= deadline else 0
        time.sleep(0.05)


def main(args):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", type=Path)
    parser.add_argument("--output", action="append", type=Path)
    parser.add_argument("--track", type=Path, help="Publish a small status record to this chat's job folder")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--retry", action="store_true")
    mode.add_argument("--wait", action="store_true", help="Join an existing job and verify its result")
    mode.add_argument("--stop", action="store_true", help="Ask the supervisor to stop this run and wait for it")
    split = args.index("--") if "--" in args else len(args)
    options = parser.parse_args(args[:split])
    command = args[split + 1:]
    if command and (options.wait or options.stop):
        parser.error("Use --wait or --stop with a job file alone")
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

    tracking = options.track.resolve() if options.track else None

    def save(state, **values):
        record.update(state=state, **values)
        tmp = Path(str(job) + ".writing")
        tmp.write_text(json.dumps(record))
        tmp.replace(job)
        # A reconnect sees only this brief's job paths and observed states. Logs,
        # outputs and command arguments stay with the project.
        if tracking:
            key = hashlib.sha256(str(job).encode()).hexdigest()
            pointer = tracking / (key + ".json")
            tmp = pointer.with_suffix(".writing")
            tmp.write_text(json.dumps(dict(job=str(job), run=record["run"], state=state)))
            tmp.replace(pointer)

    def stop_file(run):
        return job.with_name(job.name + "." + str(uuid.UUID(run)) + ".stop")

    def supervise():
        # Separate the observer from both the supervisor and its worker. Losing
        # the terminal, SSH channel or AI process must not lose the exit status.
        os.setsid()
        with open(os.devnull, "r+b") as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        stop = stop_file(record["run"])
        cancel = tracking / ".stopped" if tracking else None
        joined = stop.with_suffix(".joined")
        if cancel and cancel.exists():
            save("stopped", ended=time.time())
            return 1
        try:
            with log.open("ab") as stream:
                proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=stream, stderr=subprocess.STDOUT,
                                        pass_fds=(guard.fileno(),), start_new_session=True)
        except OSError as exc:
            save("failed", ended=time.time(), error=exc.strerror)
            return 1
        save("running", pid=proc.pid)
        stopped = False
        while True:
            try:
                code = proc.wait(timeout=0.5)
                break
            except subprocess.TimeoutExpired:
                cancelled = stop.exists() or (cancel and cancel.exists())
                # A resumed pass can be stopped even after its observer goes
                # away. Only accept an attempt in this same brief.
                if not cancelled and tracking and joined.exists():
                    try:
                        attempt = joined.read_text()
                        if attempt and Path(attempt).name == attempt and attempt != "..":
                            cancelled = (tracking.parent / attempt / ".stopped").exists()
                    except OSError:
                        pass
                if not cancelled:
                    continue
                # Signal only our own unreaped child group, never a PID from a file.
                stopped = True
                code = stop_group(proc)
                break
        files = {p: stamp(Path(p)) for p in outputs}
        missing = [p for p in outputs if files[p] is None or files[p] == before[p]]
        state = "stopped" if stopped else "failed" if code else "outputs missing or unchanged" if missing else "completed"
        save(state, exitCode=code, ended=time.time(), files=files, unverified=missing)
        stop.unlink(missing_ok=True)
        joined.unlink(missing_ok=True)
        return 0 if state == "completed" else 1

    # All three processes hold the same file description. If even the supervisor
    # dies, a retry still cannot overlap a live worker. Readers may wait together.
    with lock.open("a") as guard:
        access = fcntl.LOCK_EX if command else fcntl.LOCK_SH
        try:
            fcntl.flock(guard, access | fcntl.LOCK_NB)
        except BlockingIOError:
            record = json.loads(job.read_text()) if job.exists() else {}
            if options.stop and record.get("state") == "running" and record.get("run"):
                stop_file(record["run"]).touch()
            elif options.wait and tracking and record.get("state") == "running" and record.get("run"):
                # The new observer can attach without repeating the command.
                joined = stop_file(record["run"]).with_suffix(".joined")
                tmp = joined.with_suffix(".joining-" + str(os.getpid()))
                tmp.write_text(tracking.name)
                tmp.replace(joined)
            elif not options.wait:
                report(record, "running")
                return 1 if command or options.stop else 0
            fcntl.flock(guard, fcntl.LOCK_SH)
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
                if options.wait:
                    return 0 if state == "completed" else 1
                if options.stop:
                    return 0 if state in ("completed", "stopped") else 1
                return 0 if not command or (state == "completed" and signature == record["signature"]) else 1
        before = {p: stamp(Path(p)) for p in outputs}
        if tracking:
            tracking.mkdir(mode=0o700, parents=True, exist_ok=True)
        record = dict(signature=signature, started=time.time(), outputs=outputs, run=str(uuid.uuid4()))
        save("running")
        pid = os.fork()
        if pid == 0:
            try:
                result = supervise()
            except BaseException:
                # The inherited lock still protects a child if the supervisor failed.
                result = 1
            os._exit(result)
        os.waitpid(pid, 0)
        record = json.loads(job.read_text())
        state = record["state"] if record["state"] != "running" else "interrupted"
        report(record, state)
        return 0 if state == "completed" else 1


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(main(sys.argv[1:]))
