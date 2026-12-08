#!/bin/bash
# Todo 22: read-only facts for Elysium testnet 99801. Prints a table; writes nothing on chain, needs no key.
#   /bin/bash scripts/testnet/check-facts.sh      (HYVRA_TESTNET_RPC overrides the RPC)
# Exits 1 (blocked) if the RPC is down for 3 tries or does not answer chain id 99801. Results go into
# docs/research/chain-facts.md (F35) and runbook 22 section 1 by hand, with the date. bash 3.2.
set -uo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"
# Public P-256 test vector: sha256("hyvra"), r, s, public key x, y (the private key was thrown away).
P256_VECTOR="0xf996a851e43e90a2dc7ab507c8a433a2ac8be19ed66400a9e54d3cfa98d953e10d5b9620b6801e9411c28dbdb4e17be2830ba39d9563b3223a0a766d730f2220dc84969c533c816f2b09c2c11790b5921101142cdfeeaaf5bd41895902be5615faee2f55c93d7ab236feb9cd7475a7a024e958942e462aadb59e462b61c18c0fc770cb40d74c01c81b2f523879629c98b16c6438023dcc63136760ad4c560744" # not-a-key: public P-256 test vector
row() { printf '| %-30s | %-44s | %s |\n' "$1" "$2" "$3"; }
ok=0
for _ in 1 2 3; do
  live="$("$CAST" chain-id --rpc-url "$TN_RPC" 2>/dev/null)" && { ok=1; break; }
  sleep 5
done
[ "$ok" = "1" ] || die "blocked: RPC $TN_RPC down for 3 tries"
[ "$live" = "$TN_CHAIN" ] || die "blocked: RPC chain id is $live, expected $TN_CHAIN"
size() { "$CAST" codesize "$1" --rpc-url "$TN_RPC" 2>/dev/null || say "?"; }
erc20() {
  s="$("$CAST" call "$1" 'symbol()(string)' --rpc-url "$TN_RPC" 2>/dev/null || say -)"
  d="$("$CAST" call "$1" 'decimals()(uint8)' --rpc-url "$TN_RPC" 2>/dev/null || say -)"
  say "code $(size "$1") B, symbol $s, decimals $d"
}
present() { [ "$1" != "0" ] && [ "$1" != "?" ] && say "real" || say "absent: mock"; }
say "Elysium testnet facts, $(date -u +%Y-%m-%dT%H:%MZ), RPC $TN_RPC"
row "Item" "Value on 99801" "Real or mock"
row "---" "---" "---"
row "chain id" "$live (block $("$CAST" block-number --rpc-url "$TN_RPC"))" "real"
row "gas price" "$("$CAST" gas-price --rpc-url "$TN_RPC") wei" "real"
s="$(size 0x0000000071727De22E5E9d8BAf0edAc6f37da032)"; row "EntryPoint v0.7 0x0000...a032" "code $s B" "$(present "$s")"
s="$(size 0x2577507b78c2008Ff367261CB6285d44ba5eF2E9)"; row "Kernel v3.3 factory 0x2577...E9" "code $s B" "$(present "$s")"
s="$(size 0x000000000022D473030F116dDEE9F6B43aC78BA3)"; row "Permit2 0x0000...8BA3" "code $s B" "$(present "$s")"
s="$(size 0xcA11bde05977b3631167028862bE2a173976CA11)"; row "Multicall3 0xcA11...CA11" "code $s B" "$(present "$s")"
row "USDC (mainnet 0xb47c...0B65)" "$(erc20 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65)" "$(present "$(size 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65)")"
row "WHYPE (mainnet 0xbA87...5E81)" "$(erc20 0xbA876237B0F021A6c6D852d6c26E107997cC5E81)" "$(present "$(size 0xbA876237B0F021A6c6D852d6c26E107997cC5E81)")"
row "kHYPE (mainnet 0x2488...e9d0)" "$(erc20 0x248888d396a546a69a188f3deb476964e581e9d0)" "$(present "$(size 0x248888d396a546a69a188f3deb476964e581e9d0)")"
s="$(size 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5)"; row "Kyber router (mainnet 0x6131...37b5)" "code $s B" "$(present "$s")"
k="$(curl -s -m 15 -o /dev/null -w '%{http_code}' 'https://aggregator-api.kyberswap.com/elysium-testnet/api/v1/routes' || say 000)"
row "Kyber API slug elysium-testnet" "HTTP $k" "$([ "$k" = 404 ] && say 'absent: mock router' || say check)"
p="$("$CAST" call --data "$P256_VECTOR" --rpc-url "$TN_RPC" 0x0000000000000000000000000000000000000100 2>/dev/null || say 0x)"
row "RIP-7212 P-256 at 0x100" "valid vector returns ${p: -1}" "$([ "${p: -1}" = 1 ] && say real || say absent)"
pl="$(curl -s -m 20 https://docs.pimlico.io/guides/supported-chains | grep -c -i 'elysium-testnet' || true)"
row "Pimlico (public chain list)" "elysium-testnet listed: $([ "$pl" -gt 0 ] && say yes || say no)" "needs a key (not set: alto on this Mac)"
row "Bundler" "alto on this Mac (run-services.sh)" "self-run"
