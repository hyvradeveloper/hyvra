// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {HyperAddressRegistry} from "../../src/HyperAddressRegistry.sol";
import {IHyperAddressRegistry} from "../../src/interfaces/IHyperAddressRegistry.sol";
import {NumberRegistry} from "../../src/NumberRegistry.sol";

/// @notice Drives both registries with 10 accounts and 5 HyperCore keys. Every valid link signature is made here
/// with the key of the address it links, and recorded in a ghost set; forged signatures and early confirms are
/// tried too and must fail.
contract RegistryHandler is Test {
    uint64 public constant DELAY = 6 hours;
    uint256 public constant N_ACCOUNTS = 10;
    uint256 public constant N_KEYS = 5;
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    HyperAddressRegistry public immutable links;
    NumberRegistry public immutable numbers;

    address[] public accounts;
    uint256[] internal keys;

    /// ghost: consented[account][hyperAddress] is true once the handler signed a link for that pair with its key
    mapping(address => mapping(address => bool)) public consented;
    /// ghost model of the link state
    mapping(address => address) public modelCurrent;
    mapping(address => address) public modelPending;
    mapping(address => uint64) public modelPendingUntil;
    /// ghost: the account has had a successful link at some point (unlink does not clear it)
    mapping(address => bool) public everLinked;
    /// set if a link call broke a rule that the invariants cannot see after the fact
    bool public violated;
    /// set if a register call broke a rule
    bool public numberViolated;
    uint32[] public registered;

    constructor(HyperAddressRegistry links_, NumberRegistry numbers_) {
        links = links_;
        numbers = numbers_;
        for (uint256 i; i < N_ACCOUNTS; ++i) {
            accounts.push(address(uint160(0x1000 + i)));
        }
        for (uint256 i; i < N_KEYS; ++i) {
            keys.push(0xC0FFEE + i);
        }
    }

    function accountCount() external view returns (uint256) {
        return accounts.length;
    }

    function registeredCount() external view returns (uint256) {
        return registered.length;
    }

    function _sign(uint256 pk, address account, address hyper, uint256 nonce) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH, keccak256("HyvraHyperAddressRegistry"), keccak256("1"), block.chainid, address(links)
            )
        );
        bytes32 structHash = keccak256(abi.encode(links.LINK_TYPEHASH(), account, hyper, nonce));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function link(uint256 accountSeed, uint256 keySeed) external {
        address account = accounts[accountSeed % N_ACCOUNTS];
        uint256 pk = keys[keySeed % N_KEYS];
        address hyper = vm.addr(pk);
        bytes memory sig = _sign(pk, account, hyper, links.nonces(account));
        address before = links.hyperAddressOf(account);
        vm.prank(account);
        try links.link(hyper, sig) {
            consented[account][hyper] = true;
            // M-1: only the very first link of an account may move `current`; any later link (also after an
            // unlink) must leave it alone and wait the delay
            if (everLinked[account] && links.hyperAddressOf(account) != before) violated = true;
            if (!everLinked[account]) {
                everLinked[account] = true;
                modelCurrent[account] = hyper;
            } else {
                modelPending[account] = hyper;
                modelPendingUntil[account] = uint64(block.timestamp) + DELAY;
            }
        } catch {
            if (hyper != modelCurrent[account]) violated = true; // only SameAddress may refuse a valid consent
        }
    }

    /// A link signed by the wrong key (or for another account, or at a stale nonce) must never be accepted.
    function forgedLink(uint256 accountSeed, uint256 keySeed, uint256 wrongSeed, uint8 mode) external {
        address account = accounts[accountSeed % N_ACCOUNTS];
        address hyper = vm.addr(keys[keySeed % N_KEYS]);
        uint256 nonce = links.nonces(account);
        bytes memory sig;
        if (mode % 3 == 0) {
            uint256 wrongPk = keys[wrongSeed % N_KEYS];
            if (vm.addr(wrongPk) == hyper) wrongPk = 0xBADBAD;
            sig = _sign(wrongPk, account, hyper, nonce);
        } else if (mode % 3 == 1) {
            address other = accounts[(accountSeed + 1 + wrongSeed % (N_ACCOUNTS - 1)) % N_ACCOUNTS];
            sig = _sign(keys[keySeed % N_KEYS], other, hyper, nonce);
        } else {
            if (nonce == 0) return;
            sig = _sign(keys[keySeed % N_KEYS], account, hyper, nonce - 1 - (wrongSeed % nonce));
        }
        vm.prank(account);
        try links.link(hyper, sig) {
            violated = true;
        } catch {}
    }

    function confirmChange(uint256 accountSeed, uint256 callerSeed) external {
        address account = accounts[accountSeed % N_ACCOUNTS];
        vm.prank(accounts[callerSeed % N_ACCOUNTS]);
        try links.confirmChange(account) {
            if (modelPending[account] == address(0) || block.timestamp < modelPendingUntil[account]) violated = true;
            modelCurrent[account] = modelPending[account];
            modelPending[account] = address(0);
            modelPendingUntil[account] = 0;
        } catch {
            if (modelPending[account] != address(0) && block.timestamp >= modelPendingUntil[account]) violated = true;
        }
    }

    function cancelChange(uint256 accountSeed) external {
        address account = accounts[accountSeed % N_ACCOUNTS];
        vm.prank(account);
        try links.cancelChange() {
            if (modelPending[account] == address(0)) violated = true;
            modelPending[account] = address(0);
            modelPendingUntil[account] = 0;
        } catch {
            if (modelPending[account] != address(0)) violated = true;
        }
    }

    function unlink(uint256 accountSeed) external {
        address account = accounts[accountSeed % N_ACCOUNTS];
        vm.prank(account);
        bool hasAny = modelCurrent[account] != address(0) || modelPending[account] != address(0);
        try links.unlink() {
            if (!hasAny) violated = true;
            modelCurrent[account] = address(0);
            modelPending[account] = address(0);
            modelPendingUntil[account] = 0;
        } catch {
            if (hasAny) violated = true;
        }
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 8 hours));
    }

    /// Numbers come from a narrow window so collisions are frequent.
    function registerNumber(uint256 accountSeed, uint256 numberSeed, bool wide) external {
        address account = accounts[accountSeed % N_ACCOUNTS];
        uint32 number = wide ? uint32(bound(numberSeed, 0, type(uint32).max)) : uint32(10_000_000 + numberSeed % 40);
        bool shouldWork = number >= 10_000_000 && number <= 99_999_999 && numbers.numberOf(account) == 0
            && numbers.accountOf(number) == address(0);
        vm.prank(account);
        try numbers.register(number) {
            if (!shouldWork) numberViolated = true;
            registered.push(number);
        } catch {
            if (shouldWork) numberViolated = true;
        }
    }
}

contract RegistryInvariant is Test {
    HyperAddressRegistry internal links;
    NumberRegistry internal numbers;
    RegistryHandler internal handler;

    function setUp() public {
        vm.warp(1_765_000_000);
        links = new HyperAddressRegistry(6 hours);
        numbers = new NumberRegistry();
        handler = new RegistryHandler(links, numbers);
        bytes4[] memory sels = new bytes4[](8);
        sels[0] = RegistryHandler.link.selector;
        sels[1] = RegistryHandler.forgedLink.selector;
        sels[2] = RegistryHandler.confirmChange.selector;
        sels[3] = RegistryHandler.cancelChange.selector;
        sels[4] = RegistryHandler.unlink.selector;
        sels[5] = RegistryHandler.warp.selector;
        sels[6] = RegistryHandler.registerNumber.selector;
        sels[7] = RegistryHandler.link.selector; // links twice as often
        targetSelector(FuzzSelector({addr: address(handler), selectors: sels}));
        targetContract(address(handler));
    }

    /// R12: accountOf(numberOf(a)) == a for every account with a number, and every registered number maps back.
    function invariant_NumberMappingBijective() public view {
        uint256 n = handler.accountCount();
        for (uint256 i; i < n; ++i) {
            address a = handler.accounts(i);
            uint32 num = numbers.numberOf(a);
            if (num != 0) {
                assertEq(numbers.accountOf(num), a, "accountOf(numberOf(a)) != a");
                assertGe(num, numbers.MIN());
                assertLe(num, numbers.MAX());
            }
        }
        uint256 r = handler.registeredCount();
        assertLe(r, n, "more numbers than accounts");
        for (uint256 i; i < r; ++i) {
            uint32 num = handler.registered(i);
            assertEq(numbers.numberOf(numbers.accountOf(num)), num, "numberOf(accountOf(n)) != n");
        }
        assertFalse(handler.numberViolated(), "a register call broke a rule");
    }

    /// L1: every current link was consented by the linked key (ghost set) and never came from a pending change that
    /// was not yet due; `current` only changes by the account's very first link, a due confirm or an unlink (so
    /// unlink then link waits the delay too, M-1); the contract's state equals the ghost model.
    function invariant_CurrentOnlyFromConsent() public view {
        uint256 n = handler.accountCount();
        for (uint256 i; i < n; ++i) {
            address a = handler.accounts(i);
            IHyperAddressRegistry.Link memory l = links.linkOf(a);
            if (l.current != address(0)) assertTrue(handler.consented(a, l.current), "current without consent");
            if (l.pending != address(0)) {
                assertTrue(handler.consented(a, l.pending), "pending without consent");
                assertTrue(handler.everLinked(a), "pending on a never-linked account");
            }
            if (!handler.everLinked(a)) assertEq(links.nonces(a), 0, "nonce moved without a link");
            assertEq(l.current, handler.modelCurrent(a), "current differs from model");
            assertEq(l.pending, handler.modelPending(a), "pending differs from model");
            assertEq(l.pendingUntil, handler.modelPendingUntil(a), "pendingUntil differs from model");
            assertEq(links.hyperAddressOf(a), l.current);
        }
        assertFalse(handler.violated(), "a call broke a rule");
    }
}
