#!/usr/bin/env python3
"""Runs one command on a pseudo-terminal for Commander's terminal bridge.

usage: pty-helper.py ROWS COLS -- COMMAND [ARG...]

stdin  -> keystrokes for the terminal (raw bytes)
stdout <- everything the terminal prints (raw bytes)
fd 3   -> control lines: "R <rows> <cols>" resizes the terminal

Standard library only and Python 3.6 compatible (AlmaLinux 8 platform-python).
When stdin closes the command gets SIGHUP, the way a closed terminal window does:
`tmux attach` then detaches, and the tmux session itself keeps running.
"""
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_size(fd, rows, cols):
    rows = max(2, min(int(rows), 500))
    cols = max(10, min(int(cols), 1000))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    argv = sys.argv[1:]
    if len(argv) < 4 or argv[2] != "--":
        sys.stderr.write("usage: pty-helper.py ROWS COLS -- COMMAND [ARG...]\n")
        return 2
    rows, cols, cmd = argv[0], argv[1], argv[3:]
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(cmd[0], cmd)
        except OSError as e:
            os.write(2, ("cannot start %s: %s\r\n" % (cmd[0], e.strerror)).encode())
        os._exit(127)
    set_size(master, rows, cols)
    try:
        ctl = os.fdopen(3, "rb", buffering=0)
    except OSError:
        ctl = None
    inputs = [0, master] + ([ctl.fileno()] if ctl else [])
    ctl_buf = b""
    stdin_open = True
    while True:
        try:
            ready, _, _ = select.select(inputs, [], [], 1.0)
        except InterruptedError:
            continue
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError as e:
                if e.errno == errno.EIO:
                    break  # the command exited and closed the terminal
                raise
            if not data:
                break
            os.write(1, data)
        if stdin_open and 0 in ready:
            data = os.read(0, 65536)
            if not data:
                stdin_open = False
                inputs.remove(0)
                try:
                    os.kill(pid, signal.SIGHUP)
                except OSError:
                    pass
            else:
                while data:
                    n = os.write(master, data)
                    data = data[n:]
        if ctl and ctl.fileno() in ready:
            chunk = os.read(ctl.fileno(), 4096)
            if not chunk:
                inputs.remove(ctl.fileno())
                ctl = None
            else:
                ctl_buf += chunk
                while b"\n" in ctl_buf:
                    line, ctl_buf = ctl_buf.split(b"\n", 1)
                    parts = line.split()
                    if len(parts) == 3 and parts[0] == b"R":
                        try:
                            set_size(master, parts[1], parts[2])
                        except (ValueError, OSError):
                            pass
    _, status = os.waitpid(pid, 0)
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    return 128 + os.WTERMSIG(status)


if __name__ == "__main__":
    sys.exit(main())
