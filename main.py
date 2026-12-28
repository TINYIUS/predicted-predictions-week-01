"""Sandbox entrypoint: hand the bind receipt to the grader, nothing else.

The live bot runs outside the sandbox (node/bot.mjs). In here the network is
off and the only scored artifact is /output/PREDICTED.json, copied verbatim
from the repository's PREDICTED.json so both grader runs agree byte for byte.
"""

import os
import shutil


def main() -> None:
    here = os.path.dirname(os.path.abspath(__file__))
    source = os.path.join(here, "PREDICTED.json")
    if not os.path.exists(source):
        source = "/bot/PREDICTED.json"
    os.makedirs("/output", exist_ok=True)
    shutil.copyfile(source, "/output/PREDICTED.json")


if __name__ == "__main__":
    main()
