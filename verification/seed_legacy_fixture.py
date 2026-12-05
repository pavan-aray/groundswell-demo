"""Install the explicit legacy test fixture in an already-running isolated database."""

import json
from pathlib import Path
import sqlite3
import sys


ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from fixtures import verification_replay_ticket


def seed(path):
    target = Path(path).resolve(strict=True)
    runs = ROOT / "verification" / "runs"
    if not target.is_relative_to(runs) or target.name != "demo.sqlite3" or target.parent.name != "state":
        raise ValueError("Verification fixtures must stay in this runner's isolated state directory.")
    with sqlite3.connect(target, timeout=10) as connection:
        connection.execute("BEGIN IMMEDIATE")
        current = connection.execute("SELECT snapshot FROM demo WHERE id = 1").fetchone()
        data = json.loads(current[0])
        if data["tickets"] or data["proposals"]:
            raise ValueError("Legacy verification requires a fresh isolated database.")
        ticket = verification_replay_ticket()
        data["tickets"].append(ticket)
        data["counters"]["tickets"] = max(data["counters"]["tickets"], 101)
        connection.execute("UPDATE demo SET snapshot = ? WHERE id = 1", (json.dumps(data, ensure_ascii=False),))


if __name__ == "__main__":
    seed(sys.argv[1])
