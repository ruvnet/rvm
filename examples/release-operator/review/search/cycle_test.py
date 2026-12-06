import copy
import json
import unittest
from pathlib import Path
from cycle import EMPTY, outcome, execute


class CycleTest(unittest.TestCase):
    def setUp(self):
        self.pilot = json.loads(Path(__file__).with_name("pilot.json").read_text())
        self.slot = self.pilot["lastSlot"]

    def test_replay(self):
        result = execute(EMPTY, self.slot, "pilot")["last"]["result"]
        expected = self.pilot["last"]["result"].copy()
        del result["elapsed_seconds"], expected["elapsed_seconds"]
        self.assertEqual(result, expected)

    def test_admission(self):
        self.assertEqual(outcome(EMPTY, self.slot), "pilot")
        self.assertEqual(outcome(self.pilot, self.slot), "duplicate")
        self.assertEqual(outcome({**self.pilot, "paused": True}, self.slot+1), "paused")
        self.assertEqual(outcome(self.pilot, self.slot+1), "sentinel")
        with self.assertRaises(ValueError):
            outcome({**self.pilot, "totalEvaluations": 0}, self.slot+1)

    def test_confirmation_budget(self):
        s = copy.deepcopy(self.pilot)
        s["last"]["result"].update(screen_pass=True, max_gain_fraction_on_validation=0.30)
        self.assertEqual(outcome(s, self.slot+23), "search")
        self.assertEqual(outcome(s, self.slot+24), "confirmation")


if __name__ == "__main__":
    unittest.main()
