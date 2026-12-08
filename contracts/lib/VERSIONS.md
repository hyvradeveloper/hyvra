# Vendored dependencies

Installed without git metadata (copied from an earlier codebase, `.git` removed, tests/docs/audits pruned).
Compiler: solc 0.8.28, evm cancun. Pins match the comment block in `../foundry.toml`.

| Library | Version | Commit |
|---|---|---|
| forge-std | master at install (2026-10-23) | 9964d28dd139cbceb8a7c7c3e182c29cd9888bfd |
| openzeppelin-contracts | v5.7.0 | cab19933c33c2ad1d4c7a84864a3601dddfd16f3 |
| permit2 | main at install (2026-10-23) | cc56ad0f3439c502c246fc5cfcc3db92bb8b7219 |
| solmate (permit2 dependency) | permit2's submodule pin | see permit2 |

Permit2 sources need solc 0.8.17, so only its interfaces are imported; its bytecode on chain is used as is.
