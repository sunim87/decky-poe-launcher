"""Apply a small-page policy only to the launcher process tree, never system-wide."""
import os
import sys


PR_SET_THP_DISABLE = 41
PR_GET_THP_DISABLE = 42
MARKER = "POE_LAUNCHER_THP_DISABLED"


def change_pages(disable):
    """Return True only when we changed the current process's own THP mode."""
    if sys.platform != "linux":
        return False
    try:
        import ctypes
        prctl = ctypes.CDLL(None).prctl
        # Keep a pre-existing full or except-advised opt-out intact.
        if prctl(PR_GET_THP_DISABLE, 0, 0, 0, 0) != (0 if disable else 1):
            return False
        return prctl(PR_SET_THP_DISABLE, int(disable), 0, 0, 0) == 0
    except (ImportError, OSError, AttributeError):
        return False


def run(mode, command):
    if mode not in ("launcher", "game") or not command or not os.path.isabs(command[0]):
        raise SystemExit(2)
    owned = os.environ.pop(MARKER, None) == "1"
    if mode == "launcher":
        if change_pages(True):
            os.environ[MARKER] = "1"
    elif owned:
        # fork/exec inherits the launcher's mode. Restore it before starting
        # Proton, including for the patcher and any frame-generation children.
        change_pages(False)
    os.execv(command[0], command)


if __name__ == "__main__":
    run(sys.argv[1] if len(sys.argv) > 1 else "", sys.argv[2:])
