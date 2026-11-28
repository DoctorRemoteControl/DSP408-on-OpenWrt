"""Run the mock DSP tests with an OpenWrt binary over one SSH connection."""

import argparse
from contextlib import contextmanager
import hashlib
import ipaddress
import os
from pathlib import Path
import re
import shlex
import signal
import socket
import subprocess
import sys
import tempfile


SCRIPT = Path(__file__).resolve()
REMOTE_DIR = re.compile(r"/tmp/dsp408-info-check\.[A-Za-z0-9]{8}")
INTERRUPTS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)


def ssh(control):
    return ["ssh", "-S", str(control), "-T", "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=5", "-o", "ClearAllForwardings=yes"]


def remote_command(control, router, command):
    # Prevent a new connection if the control master disappears.
    return ssh(control) + ["-o", "ControlMaster=no", "-o", "ProxyCommand=false",
                           "--", router, command]


def remote(control, router, command, **kwargs):
    if "input" not in kwargs:
        kwargs.setdefault("stdin", subprocess.DEVNULL)
    return subprocess.run(remote_command(control, router, command), check=True,
                          start_new_session=True, **kwargs)


def bind_address(control, router):
    address = os.environ.get("DSP408_TEST_BIND")
    if address is None:
        connection = remote(control, router, r'printf "%s\n" "$SSH_CONNECTION"',
                            stdout=subprocess.PIPE, text=True).stdout.split()
        if not connection:
            raise ValueError("SSH_CONNECTION is empty. Set DSP408_TEST_BIND to a local IPv4 address.")
        address = connection[0]
    try:
        ipv4 = ipaddress.IPv4Address(address)
    except ValueError as exc:
        raise ValueError(f"Expected a numeric local IPv4 address, got {address!r}.") from exc
    if (ipv4.is_unspecified or ipv4.is_loopback or ipv4.is_multicast
            or address == "255.255.255.255"):
        raise ValueError(f"Expected a local IPv4 host address reachable from the router, "
                         f"got {address!r}.")
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind((address, 0))
    except OSError as exc:
        raise ValueError(f"Cannot bind the local mock to {address}: {exc}. "
                         "Set DSP408_TEST_BIND to a local IPv4 address reachable from the router.") from exc
    return address


def interrupt(signum, _frame):
    raise SystemExit(128 + signum)


@contextmanager
def defer_interrupts():
    """Finish recording a new resource, or finish cleanup, before exiting."""
    pending = []
    previous = {signum: signal.signal(signum, lambda number, _: pending.append(number))
                for signum in INTERRUPTS}
    try:
        yield
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)
        if pending:
            interrupt(pending[0], None)


def cleanup(control, router, directory):
    ok = True
    try:
        if directory is not None:
            remote(control, router, f"rm -f {directory}/dsp408-info && rmdir {directory}")
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"Could not remove the router test directory {directory}: {exc}", file=sys.stderr)
        ok = False
    finally:
        if control.exists():
            try:
                subprocess.run(ssh(control) + ["-O", "exit", "--", router], check=True,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.PIPE, text=True, start_new_session=True)
            except (OSError, subprocess.SubprocessError) as exc:
                print(f"Could not stop the SSH control master: {exc}", file=sys.stderr)
                ok = False
    return ok


def run_tests(router, binary):
    payload = binary.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()

    with tempfile.TemporaryDirectory(prefix="dsp408-ssh-") as temporary:
        control = Path(temporary) / "control"
        directory = None
        try:
            with defer_interrupts():
                subprocess.run(ssh(control) + ["-M", "-N", "-f", "-o", "ControlPersist=no",
                                                "-o", "ServerAliveInterval=5",
                                                "-o", "ServerAliveCountMax=2", "--", router],
                               stdin=subprocess.DEVNULL, check=True, start_new_session=True)
            address = bind_address(control, router)
            with defer_interrupts():
                candidate = remote(control, router, "mktemp -d /tmp/dsp408-info-check.XXXXXXXX",
                                   stdout=subprocess.PIPE, text=True).stdout.rstrip("\n")
                if not REMOTE_DIR.fullmatch(candidate):
                    raise ValueError(f"Unexpected router test directory: {candidate!r}")
                directory = candidate

            executable = f"{directory}/dsp408-info"
            remote(control, router, f"umask 077; cat > {executable} && chmod 700 {executable}",
                   input=payload)
            checksum = remote(control, router, f"sha256sum {executable}",
                              stdout=subprocess.PIPE, text=True).stdout.split()
            if not checksum or checksum[0] != digest:
                raise ValueError("The uploaded binary failed SHA256 verification.")
            remote(control, router, f"{executable} --help", stdout=subprocess.DEVNULL)

            print(f"Running DSP mock tests on {router} with local bind {address}.", flush=True)
            runner = shlex.join([os.path.abspath(sys.executable), str(SCRIPT), "--exec",
                                str(control), router, executable])
            env = dict(os.environ, DSP408_TEST_RUNNER=runner, DSP408_TEST_BIND=address)
            status = subprocess.run([sys.executable, str(SCRIPT.with_name("test_info.py")), "-v", "-f"],
                                    env=env).returncode
        finally:
            with defer_interrupts():
                cleaned = cleanup(control, router, directory)

    return (128 - status if status < 0 else status) or int(not cleaned)


def main():
    try:
        if sys.argv[1:2] == ["--exec"]:
            control, router, binary, *args = sys.argv[2:]
            os.execvp("ssh", remote_command(control, router, shlex.join([binary, *args])))

        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("--router", required=True, help="OpenSSH host or alias for the router")
        parser.add_argument("--binary", required=True, type=Path, help="prebuilt OpenWrt binary")
        options = parser.parse_args()
        for signum in INTERRUPTS:
            signal.signal(signum, interrupt)
        return run_tests(options.router, options.binary)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"Router test setup failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
