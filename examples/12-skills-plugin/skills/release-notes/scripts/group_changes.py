"""Group Conventional Commit subjects (one per line on stdin) into release note sections."""

import sys

SECTIONS = {"feat": "Added", "fix": "Fixed", "perf": "Changed", "refactor": None, "test": None, "ci": None, "chore": None, "docs": None}


def main() -> None:
    groups: dict[str, list[str]] = {}
    for line in sys.stdin:
        kind, _, subject = line.strip().partition(": ")
        section = SECTIONS.get(kind.split("(")[0].rstrip("!"), "Changed")
        if section and subject:
            groups.setdefault(section, []).append(subject)
    for section in ("Added", "Changed", "Fixed"):
        if section in groups:
            print(f"## {section}")
            print("\n".join(f"- {s}" for s in groups[section]))


if __name__ == "__main__":
    main()
