#!/usr/bin/env python3
"""Commander's side of the docker helper (deploy/account/docker-helper.py).

usage: docker-client.py SOCKET [-t] [-u USER] CONTAINER tmux ARG...

Used in place of `sudo -n docker exec ...` where sudo cannot run (Commander's systemd unit has
NoNewPrivileges). It sends the request to the root helper over its Unix socket and relays the
terminal: with -t it runs on the pty that pty-helper.py gives it (raw mode, window size changes
forwarded), without -t it relays stdout/stderr. Exits with the remote exit code.
Standard library only; Python 3.6 compatible.
"""
import fcntl
import json
import os
import select
import signal
import socket
import struct
import sys
import termios
import tty as ttymod


def frame(kind, payload=b""):
    if isinstance(payload, str):
        payload = payload.encode()
    return kind.encode() + struct.pack(">I", len(payload)) + payload


def size():
    try:
        rows, cols, _, _ = struct.unpack("HHHH", fcntl.ioctl(0, termios.TIOCGWINSZ, b"\0" * 8))
        return rows, cols
    except OSError:
        return 24, 80


def main():
    argv = sys.argv[1:]
    if not argv:
        sys.stderr.write("usage: docker-client.py SOCKET [-t] [-u USER] CONTAINER tmux ARG...\n")
        return 2
    path, argv = argv[0], argv[1:]
    tty = user = None
    while argv and argv[0] in ("-t", "-u"):
        if argv[0] == "-t":
            tty, argv = True, argv[1:]
        else:
            user, argv = argv[1], argv[2:]
    if len(argv) < 3 or argv[1] != "tmux":
        sys.stderr.write("usage: docker-client.py SOCKET [-t] [-u USER] CONTAINER tmux ARG...\n")
        return 2
    container, args = argv[0], argv[2:]
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(path)
    except OSError as e:
        sys.stderr.write("Commander's docker helper is not reachable at %s (%s). As root, run: bash <commander src>/deploy/account/docker-access.sh %s\r\n" % (path, e.strerror, container))
        return 1
    rows, cols = size()
    sock.sendall(frame("H", json.dumps({"container": container, "user": user, "tty": bool(tty), "rows": rows, "cols": cols, "args": args})))

    saved = None
    if tty and os.isatty(0):
        saved = termios.tcgetattr(0)
        ttymod.setraw(0)
        signal.signal(signal.SIGWINCH, lambda *_: sock.sendall(frame("R", "%d %d" % size())))
    # A closed terminal (Commander detaching) ends the connection; the helper then detaches tmux.
    signal.signal(signal.SIGHUP, lambda *_: os._exit(129))

    buf = b""
    code = 1
    inputs = [sock, 0]
    try:
        while True:
            try:
                r, _, _ = select.select(inputs, [], [])
            except InterruptedError:
                continue
            if 0 in r:
                data = os.read(0, 65536)
                if data:
                    sock.sendall(frame("I", data))
                else:
                    inputs.remove(0)
                    sock.sendall(frame("C"))
            if sock in r:
                data = sock.recv(65536)
                if not data:
                    break
                buf += data
                while len(buf) >= 5:
                    n = struct.unpack(">I", buf[1:5])[0]
                    if len(buf) < 5 + n:
                        break
                    kind, body, buf = buf[:1], buf[5:5 + n], buf[5 + n:]
                    if kind == b"O":
                        os.write(1, body)
                    elif kind == b"E":
                        os.write(2, body)
                    elif kind == b"F":
                        os.write(2, b"docker helper refused: " + body + b"\r\n")
                        return 126
                    elif kind == b"X":
                        return int(body or b"1")
    finally:
        if saved is not None:
            termios.tcsetattr(0, termios.TCSADRAIN, saved)
    return code


if __name__ == "__main__":
    sys.exit(main())
