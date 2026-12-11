"""Launch the iOS Cloak Qt desktop application from a source checkout."""

import sys
from pathlib import Path


def main() -> int:
    source_dir = str(Path(__file__).resolve().parent)
    if source_dir not in sys.path:
        sys.path.insert(0, source_dir)

    from ios_cloak.gui import main as launch_gui

    return launch_gui()


if __name__ == "__main__":
    raise SystemExit(main())
