# Invariants

Every property that must hold for all inputs and call orders, and the test that checks it.
`script/ci/check-invariants.py` fails when a row names a test function that does not exist, or when a
`function invariant_*` under `test/` is not listed here. Todos 02 to 07 add one row per invariant.

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
