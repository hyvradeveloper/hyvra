"""python3 -m unittest script/ci/test_check_invariants.py  (run from contracts/)"""
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parent / "check-invariants.py"
HEADER = "| # | Invariant | Checked by (file : function) |\n|---|---|---|\n"
TEST = "contract T { function invariant_solvent() public {} function test_other() public {} }\n"


class CheckInvariants(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self.dir.name)
        (self.tmp / "test" / "invariant").mkdir(parents=True)

    def tearDown(self):
        self.dir.cleanup()

    def run_check(self, doc, test_src=None):
        (self.tmp / "INVARIANTS.md").write_text(doc)
        if test_src is not None:
            (self.tmp / "test" / "invariant" / "T.t.sol").write_text(test_src)
        return subprocess.run([sys.executable, str(SCRIPT), "--doc", str(self.tmp / "INVARIANTS.md"),
                               "--tests", str(self.tmp / "test")], capture_output=True, text=True)

    def test_empty_tables_pass(self):
        self.assertEqual(self.run_check("# Invariants\n\n" + HEADER).returncode, 0)

    def test_listed_and_present_passes(self):
        r = self.run_check(HEADER + "| 1 | Always solvent | invariant/T.t.sol : invariant_solvent |\n", TEST)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_bare_file_name_and_backticks_pass(self):
        r = self.run_check(HEADER + "| 1 | Always solvent | `T.t.sol : invariant_solvent` |\n", TEST)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_missing_function_fails(self):
        r = self.run_check(HEADER + "| 1 | x | invariant/T.t.sol : invariant_gone |\n", TEST)
        self.assertEqual(r.returncode, 1)
        self.assertIn("function not found", r.stderr)

    def test_missing_file_fails(self):
        r = self.run_check(HEADER + "| 1 | x | invariant/Nope.t.sol : invariant_solvent |\n", TEST)
        self.assertEqual(r.returncode, 1)
        self.assertIn("no such file", r.stderr)

    def test_unlisted_invariant_fails(self):
        r = self.run_check(HEADER, TEST)
        self.assertEqual(r.returncode, 1)
        self.assertIn("invariant_solvent is not listed", r.stderr)


if __name__ == "__main__":
    unittest.main()
