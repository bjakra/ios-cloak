"""Launch the iOS Cloak desktop GUI from a source checkout."""

import sys
from pathlib import Path


def main() -> None:
    source_dir = str(Path(__file__).resolve().parent)
    if source_dir not in sys.path:
        sys.path.insert(0, source_dir)

    from ios_cloak.gui import main as launch_gui

    launch_gui()


if __name__ == "__main__":
    main()
