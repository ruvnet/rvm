"""Build the private plugin ZIP. Usage: python3 package.py output.zip"""

import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    output = parser.parse_args().output.resolve()
    root = Path(__file__).resolve().parent / "rvm-embedded-linux"
    if output.is_relative_to(root):
        parser.error("Choose an output path outside the plugin source.")
    files = ("plugin.json", "mcp.json", "assets/workbench.svg")
    with ZipFile(output, "w") as archive:
        for name in files:
            item = ZipInfo(f"{root.name}/{name}", date_time=(1980, 1, 1, 0, 0, 0))
            item.create_system = 3
            item.external_attr = 0o100644 << 16
            archive.writestr(item, (root / name).read_bytes(), ZIP_DEFLATED)


if __name__ == "__main__":
    main()
