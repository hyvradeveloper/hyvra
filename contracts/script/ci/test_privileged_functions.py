"""python3 -m unittest script.ci.test_privileged_functions  (run from contracts/)"""
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE / "privileged-functions.py"
SECURITY = "# Sec\n<!-- privileged:start -->\nstale\n<!-- privileged:end -->\nafter\n"


def run(src_dir, tmp, *extra):
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--src", str(src_dir), "--json", str(tmp / "p.json"),
         "--security", str(tmp / "SECURITY.md"), *extra],
        capture_output=True, text=True)


class PrivilegedFunctions(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self.dir.name)
        (self.tmp / "SECURITY.md").write_text(SECURITY)
        self.src = self.tmp / "src"
        self.src.mkdir()
        (self.src / "Fixture.sol").write_text((HERE / "fixtures" / "Privileged.sol.fixture").read_text())

    def tearDown(self):
        self.dir.cleanup()

    def test_detects_every_pattern_and_skips_the_rest(self):
        r = run(self.src, self.tmp)
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads((self.tmp / "p.json").read_text())
        found = {e["function"]: e["access"] for e in data["src/Fixture.sol"]}
        self.assertEqual(found, {
            "fill": ["onlyFiller"], "guardianPause": ["guardian"], "handOver": ["owner"],
            "pause": ["PAUSER"], "rotate": ["PAUSER"], "setFee": ["PAUSER"]})

    def test_writes_the_security_table_between_the_markers(self):
        run(self.src, self.tmp)
        sec = (self.tmp / "SECURITY.md").read_text()
        self.assertRegex(sec, r"\| Contract +\| Function +\| Caller +\| Can do +\| Cannot do +\|")
        self.assertRegex(sec, r"\| Fixture +\| pause +\| PAUSER +\| pause new reloads +\| move user funds +\|")
        self.assertTrue(sec.startswith("# Sec\n"))
        self.assertTrue(sec.endswith("<!-- privileged:end -->\nafter\n"))
        self.assertNotIn("stale", sec)

    def test_check_passes_when_fresh_and_fails_when_stale(self):
        run(self.src, self.tmp)
        self.assertEqual(run(self.src, self.tmp, "--check").returncode, 0)
        (self.tmp / "p.json").write_text("{}\n")
        self.assertEqual(run(self.src, self.tmp, "--check").returncode, 1)
        run(self.src, self.tmp)
        sec = (self.tmp / "SECURITY.md").read_text().replace("move user funds", "anything")
        (self.tmp / "SECURITY.md").write_text(sec)
        self.assertEqual(run(self.src, self.tmp, "--check").returncode, 1)

    def test_missing_natspec_line_fails(self):
        (self.src / "Fixture.sol").unlink()
        (self.src / "Missing.sol").write_text((HERE / "fixtures" / "PrivilegedMissingNatspec.sol.fixture").read_text())
        r = run(self.src, self.tmp)
        self.assertEqual(r.returncode, 1)
        self.assertIn("Missing.guardianPause", r.stderr)

    def test_no_privileged_functions_gives_an_empty_table(self):
        (self.src / "Fixture.sol").write_text("contract A { function f() external {} }\n")
        r = run(self.src, self.tmp)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("(none yet)", (self.tmp / "SECURITY.md").read_text())


if __name__ == "__main__":
    unittest.main()
