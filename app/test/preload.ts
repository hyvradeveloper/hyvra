// Unit-test preload: runs before every test file (and so before src/config.ts reads the environment).
// Todo 09: passkey account defaults. The validator is the verified ZeroDev v0.0.3 (docs chain-facts F19).
process.env.WEBAUTHN_VALIDATOR_ADDRESS ??= '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69';
process.env.WEBAUTHN_RP_ID ??= 'localhost';
process.env.WEBAUTHN_ORIGINS ??= 'http://localhost:3000';
// App code under test (src/db/client) must only ever reach the throwaway test database.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://localhost/hyvra_test';
// Todo 16: no RPC log scan for USDC inflows in unit tests.
process.env.RISK_INFLOW_LOOKBACK_BLOCKS ??= '0';
