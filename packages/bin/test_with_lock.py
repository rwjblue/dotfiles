#!/usr/bin/env python3
"""Unit and integration tests for packages/bin/with-lock."""
from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parent / "with-lock"


def run_cli(*args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = os.environ.copy()
    if env:
        merged.update(env)
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        text=True,
        capture_output=True,
        env=merged,
    )


class WithLockTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.lock_dir = Path(self.tmp.name) / "locks"
        self.env = {"WITH_LOCK_DIR": str(self.lock_dir)}

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_serializes_concurrent_commands(self) -> None:
        events = Path(self.tmp.name) / "events.log"
        worker = (
            "import pathlib, sys, time; "
            "p = pathlib.Path(sys.argv[1]); tag = sys.argv[2]; "
            "p.open('a').write(f'start:{tag}\\n'); "
            "time.sleep(0.25); "
            "p.open('a').write(f'end:{tag}\\n')"
        )
        p1 = subprocess.Popen(
            [sys.executable, str(SCRIPT), "shared", "--", sys.executable, "-c", worker, str(events), "A"],
            env={**os.environ, **self.env},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        time.sleep(0.08)
        p2 = subprocess.Popen(
            [sys.executable, str(SCRIPT), "shared", "--", sys.executable, "-c", worker, str(events), "B"],
            env={**os.environ, **self.env},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        out1, err1 = p1.communicate(timeout=10)
        out2, err2 = p2.communicate(timeout=10)
        self.assertEqual(p1.returncode, 0, err1)
        self.assertEqual(p2.returncode, 0, err2)
        self.assertIn("waiting for shared", err2)
        lines = events.read_text().splitlines()
        self.assertEqual(lines, ["start:A", "end:A", "start:B", "end:B"])

    def test_non_blocking_and_status(self) -> None:
        holder = subprocess.Popen(
            [sys.executable, str(SCRIPT), "ghidra", "--", sys.executable, "-c", "import time; time.sleep(5)"],
            env={**os.environ, **self.env},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            # Wait for holder to acquire lock and write metadata
            deadline = time.monotonic() + 3.0
            status_data = []
            while time.monotonic() < deadline:
                st = run_cli("--status", "--json", "ghidra", env=self.env)
                self.assertEqual(st.returncode, 0, st.stderr)
                status_data = json.loads(st.stdout)
                if status_data and status_data[0]["held"] and status_data[0].get("holder", {}).get("child_pid"):
                    break
                time.sleep(0.05)

            self.assertTrue(status_data[0]["held"])
            self.assertEqual(status_data[0]["holder"]["name"], "ghidra")
            self.assertIsInstance(status_data[0]["holder"]["child_pid"], int)

            busy = run_cli("--non-blocking", "ghidra", "--", sys.executable, "-c", "print('nope')", env=self.env)
            self.assertEqual(busy.returncode, 75)
            self.assertIn("ghidra busy", busy.stderr)
            self.assertEqual(busy.stdout, "")

            all_st = run_cli("--status", "--json", env=self.env)
            self.assertEqual(all_st.returncode, 0)
            all_data = json.loads(all_st.stdout)
            self.assertEqual(len(all_data), 1)
            self.assertEqual(all_data[0]["name"], "ghidra")
        finally:
            holder.terminate()
            holder.communicate(timeout=5)

        after = run_cli("--status", "--json", "ghidra", env=self.env)
        self.assertEqual(after.returncode, 0)
        self.assertFalse(json.loads(after.stdout)[0]["held"])

    def test_timeout_expires_and_succeeds_when_released(self) -> None:
        holder = subprocess.Popen(
            [sys.executable, str(SCRIPT), "check", "--", sys.executable, "-c", "import time; time.sleep(0.5)"],
            env={**os.environ, **self.env},
        )
        try:
            time.sleep(0.1)
            timed_out = run_cli("--timeout", "0.1", "check", "--", sys.executable, "-c", "print('x')", env=self.env)
            self.assertEqual(timed_out.returncode, 124)
            self.assertIn("timed out", timed_out.stderr)

            acquired = run_cli("--timeout", "3", "check", "--", sys.executable, "-c", "print('ok')", env=self.env)
            self.assertEqual(acquired.returncode, 0, acquired.stderr)
            self.assertEqual(acquired.stdout.strip(), "ok")
        finally:
            holder.wait(timeout=5)

    def test_crash_recovery_after_sigkill(self) -> None:
        holder = subprocess.Popen(
            [sys.executable, str(SCRIPT), "crash", "--", sys.executable, "-c", "import time; time.sleep(30)"],
            env={**os.environ, **self.env},
        )
        time.sleep(0.15)
        os.kill(holder.pid, signal.SIGKILL)
        holder.wait(timeout=5)

        # Kernel releases flock immediately even though metadata wasn't cleared
        st = run_cli("--status", "--json", "crash", env=self.env)
        self.assertEqual(st.returncode, 0)
        self.assertFalse(json.loads(st.stdout)[0]["held"])

        res = run_cli("--non-blocking", "crash", "--", sys.executable, "-c", "print('recovered')", env=self.env)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), "recovered")

    def test_preserves_exit_code_and_lock_file_option(self) -> None:
        custom = Path(self.tmp.name) / "custom.lock"
        res = run_cli("--lock-file", str(custom), "--", sys.executable, "-c", "import sys; sys.exit(42)", env=self.env)
        self.assertEqual(res.returncode, 42)
        self.assertTrue(custom.exists())

    def test_name_sanitization_avoids_collisions(self) -> None:
        r1 = run_cli("--status", "--json", "repo:foo", env=self.env)
        r2 = run_cli("--status", "--json", "repo_foo", env=self.env)
        p1 = json.loads(r1.stdout)[0]["path"]
        p2 = json.loads(r2.stdout)[0]["path"]
        self.assertNotEqual(p1, p2)

        bad = run_cli("--status", "..", env=self.env)
        self.assertEqual(bad.returncode, 64)


if __name__ == "__main__":
    unittest.main()
