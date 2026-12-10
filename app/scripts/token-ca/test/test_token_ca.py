#!/usr/bin/env python3
"""Tests of the launch-day $HYVR address bot (app/scripts/token-ca/token_ca.py, sbin/hyvra-token-ca, install.sh), one
named test per todo 24 rule (R1..R9). A fake Bot API (local HTTP server, which also serves the "live site" and the API
health route), a local anvil with chain id 99901 and mock ERC-20 tokens (anvil's unlocked dev account), a throwaway
backend git repo built from this checkout's real files (its own hooks on: public guard and commit-msg), a throwaway
signing key, a stub sync-public.py and stub wrappers for the release queue and systemctl. Nothing real is touched: the
Telegram API and the team group are never contacted, nothing is installed, nothing leaves the machine.
Ports come from 49500-49599. Skipped when anvil, forge, cast or git is missing.

Fork mode (todo 24 acceptance): TCA_FORK_URL=https://rpc.elysium.kinetiq.xyz TCA_ANVIL_PORT=<lane port> runs the same
tests against `anvil --fork-url ... --hardfork cancun` (chain 99901 from the fork), and TCA_DRY_PUSH=1 runs every
pipeline with --dry-push (pushes only to the local bare repo, no public copy).
  python3 -I -m pytest -q -p no:cacheprovider app/scripts/token-ca/test   (no cache dir: biome checks app/; or: python3 -I app/scripts/token-ca/test/test_token_ca.py)"""
import email.parser, email.policy, http.server, json, os, re, shutil, socket, subprocess, sys, tempfile, threading, time, unittest, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
TCA = os.path.dirname(HERE)
BACKEND = os.path.dirname(os.path.dirname(os.path.dirname(TCA)))
TL = os.path.join(TCA, "token_ca.py")
WRAP = os.path.join(TCA, "sbin", "hyvra-token-ca")
FOUNDRY = os.path.join(os.path.expanduser("~"), ".foundry", "bin")
if not os.access(os.path.join(FOUNDRY, "anvil"), os.X_OK) and shutil.which("anvil"):
    FOUNDRY = os.path.dirname(shutil.which("anvil"))  # CI installs Foundry on PATH
# a bot-token-shaped value built at run time (never a literal: gitleaks and semgrep flag token-shaped strings)
TOKEN = str(10 ** 8 + 23456789) + ":" + "T" * 4 + "x" * 31
CHAT = -(10 ** 12) - 1234567890
ADMIN, MEMBER = 111, 222
SYM = "HYVR"
SUPPLY = 10 ** 27
CID = 99901
FORK_URL = os.environ.get("TCA_FORK_URL", "")
DRY = os.environ.get("TCA_DRY_PUSH") == "1"
COPY = ["contracts/config/99901.json", "README.md", "SECURITY.md", ".github/gitleaks.toml",
        "CHANGELOG.md", ".githooks/pre-commit", ".githooks/commit-msg", ".githooks/public-guard.sh",
        ".githooks/public-guard.public-words", ".githooks/public-guard.denylist", ".githooks/public-guard.allowlist",
        ".githooks/public-guard.exempt"]
# Left out of the public copy (the private word list); the sandbox gets a stand-in so its pre-commit hook still runs.
OPTIONAL_COPY = {".githooks/public-guard.denylist"}
FILES = ["app/deployments/99901.json", "README.md", "SECURITY.md", ".github/gitleaks.toml", "CHANGELOG.md"]
OWN_USDC = json.load(open(os.path.join(BACKEND, "contracts/config/99901.json")))["external"]["usdc"]
MOCK_SOL = """// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
contract MockToken {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    constructor(string memory n, string memory s, uint8 d, uint256 t) { name = n; symbol = s; decimals = d; totalSupply = t; }
}
"""
STUB = """#!/bin/bash
echo "$(basename "$0") $*" >> "$SBX/calls.log"
case "$(basename "$0")" in
  hyvra-release-pause) touch "$SBX/home/PAUSE"; echo paused ;;
  hyvra-release-resume) rm -f "$SBX/home/PAUSE"; echo resumed ;;
  hyvra-publish-fix) git -C "$SBX/backend" merge -q --ff-only origin/main && echo published ;;
  hyvra-queue-rebased) echo "3 of 3 pending update(s) replayed onto private main" ;;
  hyvra-release-capped) echo "preflight 3/3" ;;
  systemctl) echo "restarted $2" ;;
esac
"""
# stands in for sync-public.py <state.json>: the public copy of HEAD (the real script is tested where it lives)
SYNC_STUB = """import json, os, subprocess, sys
sbx = os.environ.get("SBX_SYNC") or os.path.dirname(os.path.dirname(sys.argv[1]))
open(os.path.join(sbx, "sync-runs"), "a").write("run\\n")
if os.path.exists(os.path.join(sbx, "sync-fail")):
    sys.exit("public main moved: someone pushed there; stop")
st = json.load(open(sys.argv[1]))
st["privateSha"] = subprocess.run(["git", "rev-parse", "main"], capture_output=True, text=True).stdout.strip()
st["publicSha"] = "f" * 30 + st["privateSha"][:10]
json.dump(st, open(sys.argv[1], "w"))
print("public main =", st["publicSha"][:12])
"""
DEPLOY_STUB = '#!/bin/bash\ntouch "$SBX/deploy-ran"\n'


def free_port():
    for p in range(49500, 49600):
        s = socket.socket()
        try:
            s.bind(("127.0.0.1", p))
            return p
        except OSError:
            continue
        finally:
            s.close()
    raise unittest.SkipTest("no free port in 49500-49599")


def sh(cmd, cwd=None, env=None, check=True, inp=None):
    r = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, input=inp, timeout=600)
    if check and r.returncode:
        raise AssertionError(f"{cmd} -> {r.returncode}: {r.stdout}{r.stderr}")
    return r.returncode, r.stdout + r.stderr


class BotAPI(http.server.BaseHTTPRequestHandler):
    """The Bot API calls the code makes, GET /health (the API) and GET / (the live site: the repo's README)."""
    state = None

    def log_message(self, *a):
        pass

    def reply(self, obj, ctype="application/json", code=200):
        b = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        st = BotAPI.state
        if self.path.startswith("/health"):
            st["health_hits"] += 1
            return self.reply({"ok": st["health"] == 200}, code=st["health"])
        try:
            page = open(os.path.join(st["repo"], "README.md")).read()
        except OSError:
            page = ""
        self.reply(f"<!doctype html><html><body><footer>{page}</footer></body></html>".encode(), "text/html; charset=utf-8")

    def do_POST(self):
        st = BotAPI.state
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        msg = email.parser.BytesParser(policy=email.policy.default).parsebytes(
            b"Content-Type: " + self.headers.get("Content-Type", "").encode() + b"\r\n\r\n" + body)
        fields = {p.get_param("name", header="content-disposition"): p.get_content() for p in msg.iter_parts()} if msg.is_multipart() else {}
        parts = self.path.split("/")
        if len(parts) < 3 or parts[1] != f"bot{TOKEN}":
            return self.reply({"ok": False, "description": "Unauthorized"}, code=401)
        method = parts[2]
        st["methods"].append(method)
        if method == "getUpdates":
            off = int(fields.get("offset", 0) or 0)
            return self.reply({"ok": True, "result": [u for u in st["updates"] if u["update_id"] >= off]})
        if method == "getChatAdministrators":
            if str(fields.get("chat_id")) != str(CHAT):
                return self.reply({"ok": False, "description": "chat not found"})
            return self.reply({"ok": True, "result": [{"status": "creator", "user": {"id": ADMIN, "is_bot": False}},
                                                      {"status": "administrator", "user": {"id": 999, "is_bot": True}}]})
        if method == "sendMessage":
            st["sent"].append(fields)
            return self.reply({"ok": True, "result": {"message_id": 1000 + len(st["sent"])}})
        if method in ("getMe", "setMyCommands"):
            return self.reply({"ok": True, "result": {"username": "hyvra_test_ops_bot"} if method == "getMe" else True})
        return self.reply({"ok": False, "description": "unknown method"})


TOOLS = all(os.access(p, os.X_OK) for p in (f"{FOUNDRY}/anvil", f"{FOUNDRY}/forge", f"{FOUNDRY}/cast")) and shutil.which("git")


@unittest.skipUnless(TOOLS, "needs anvil, forge, cast and git")
class TokenCA(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="tca-")
        cls.port = int(os.environ.get("TCA_ANVIL_PORT") or 0) or free_port()
        cmd = [f"{FOUNDRY}/anvil", "--port", str(cls.port), "--silent"]
        cmd += ["--fork-url", FORK_URL, "--hardfork", "cancun"] if FORK_URL else ["--chain-id", str(CID)]
        cls.anvil = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.rpc_url = f"http://127.0.0.1:{cls.port}"
        for _ in range(240):
            try:
                cls.rpc("eth_chainId", [])
                break
            except Exception:  # noqa: BLE001
                time.sleep(0.25)
        else:
            cls.tearDownClass()
            raise unittest.SkipTest("anvil did not start")
        assert int(cls.rpc("eth_chainId", []), 16) == CID, "anvil is not chain 99901"
        proj = os.path.join(cls.tmp, "mock")
        os.makedirs(f"{proj}/src")
        open(f"{proj}/src/MockToken.sol", "w").write(MOCK_SOL)
        sh([f"{FOUNDRY}/forge", "build", "--root", proj, "--contracts", "src", "-o", f"{proj}/out", "--offline"])
        cls.code = json.load(open(f"{proj}/out/MockToken.sol/MockToken.json"))["bytecode"]["object"]
        cls.sender = cls.rpc("eth_accounts", [])[0]
        cls.rpc("anvil_setBalance", [cls.sender, hex(10 ** 21)])
        cls.rpc("anvil_setNonce", [cls.sender, hex(500)])  # away from the 31337 record's addresses
        cls.tok = {k: cls.deploy(*v) for k, v in {
            "good": ("Hyvra", SYM, 18, SUPPLY), "good2": ("Hyvra", SYM, 18, SUPPLY), "sym": ("Hyvra", "HYVX", 18, SUPPLY),
            "dec6": ("Hyvra", SYM, 6, 10 ** 15), "dec5": ("Hyvra", SYM, 5, SUPPLY), "dec19": ("Hyvra", SYM, 19, SUPPLY),
            "zero": ("Hyvra", SYM, 18, 0), "sup": ("Hyvra", SYM, 18, SUPPLY // 2),
            "odd": ("Hy'vra $(touch x)", SYM, 18, SUPPLY)}.items()}
        BotAPI.state = {"updates": [], "sent": [], "repo": "", "health": 200, "health_hits": 0, "methods": []}
        hp = free_port()
        cls.http = http.server.ThreadingHTTPServer(("127.0.0.1", hp), BotAPI)
        threading.Thread(target=cls.http.serve_forever, daemon=True).start()
        cls.api = f"http://127.0.0.1:{hp}"

    @classmethod
    def tearDownClass(cls):
        cls.anvil.kill()
        cls.anvil.wait()
        if hasattr(cls, "http"):
            cls.http.shutdown()
            cls.http.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def rpc(cls, method, params):
        req = urllib.request.Request(cls.rpc_url, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                                     headers={"Content-Type": "application/json"})
        d = json.load(urllib.request.urlopen(req, timeout=60))
        if "error" in d:
            raise RuntimeError(d["error"])
        return d["result"]

    @classmethod
    def deploy(cls, name, sym, dec, supply):
        args = sh([f"{FOUNDRY}/cast", "abi-encode", "f(string,string,uint8,uint256)", name, sym, str(dec), str(supply)])[1].strip()
        h = cls.rpc("eth_sendTransaction", [{"from": cls.sender, "data": "0x" + cls.code.removeprefix("0x") + args[2:], "gas": hex(3_000_000)}])
        for _ in range(100):
            r = cls.rpc("eth_getTransactionReceipt", [h])
            if r:
                assert r["status"] == "0x1", r
                return r["contractAddress"]
            time.sleep(0.1)
        raise AssertionError("no receipt")

    # ------------------------------------------------------------------ per test sandbox
    def setUp(self):
        self.d = d = tempfile.mkdtemp(prefix="sbx-", dir=self.tmp)
        self.repo, self.origin, self.tlhome = f"{d}/backend", f"{d}/origin.git", f"{d}/tl"
        self.spool, self.sbin = f"{d}/bot/spool/request.json", f"{d}/sbin"
        for p in (f"{d}/home", self.sbin, f"{d}/sync"):
            os.makedirs(p)
        key = f"{d}/key"
        sh(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "tl-test", "-f", key])
        open(f"{d}/allowed_signers", "w").write("tl@test.invalid " + open(key + ".pub").read())
        sh(["git", "init", "-q", "--bare", "-b", "main", self.origin])
        sh(["git", "init", "-q", "-b", "main", self.repo])
        for f in COPY:
            os.makedirs(os.path.dirname(f"{self.repo}/{f}"), exist_ok=True)
            if f in OPTIONAL_COPY and not os.path.exists(f"{BACKEND}/{f}"):
                open(f"{self.repo}/{f}", "w").write("sandboxtest" "word\n")
                continue
            shutil.copy2(f"{BACKEND}/{f}", f"{self.repo}/{f}")
        # the mainnet record exists by launch day (the phase 1 deploy writes it); a stand-in with the same shape
        # built here, not copied from app/deployments/31337.json (gitignored, written by a later ci-local job): a clean
        # checkout has no such file (BACKLOG 73). Addresses are made-up public values with the record's shape.
        rec = {"chainId": CID, "phase1": {  # not-a-key: fixture contract and role addresses
            "addresses": {"reloadEscrow": "0x" + "a1" * 20, "treasury": "0x" + "b2" * 20},
            "args": {"filler": "0x" + "c3" * 20, "owner": "0x" + "d4" * 20}}}
        os.makedirs(f"{self.repo}/app/deployments", exist_ok=True)  # absent in a clean checkout
        open(f"{self.repo}/app/deployments/99901.json", "w").write(json.dumps(rec, indent=2) + "\n")
        os.makedirs(f"{self.repo}/contracts/script/owner")
        for s in ("deploy.sh", "make-wiring-batch.sh"):
            open(f"{self.repo}/contracts/script/owner/{s}", "w").write(DEPLOY_STUB)
            os.chmod(f"{self.repo}/contracts/script/owner/{s}", 0o755)
        for k, v in {"user.name": "tlauthor", "user.email": "tl@test.invalid", "gpg.format": "ssh", "user.signingkey": key,
                     "gpg.ssh.allowedSignersFile": f"{d}/allowed_signers", "commit.gpgsign": "false", "core.hooksPath": ".githooks"}.items():
            sh(["git", "-C", self.repo, "config", k, v])
        sh(["git", "-C", self.repo, "add", "-A"])
        sh(["git", "-C", self.repo, "commit", "-q", "-m", "base"])
        sh(["git", "-C", self.repo, "remote", "add", "origin", self.origin])
        sh(["git", "-C", self.repo, "push", "-q", "origin", "main"])
        sh(["git", "-C", self.repo, "fetch", "-q", "origin"])
        self.base = self.g("rev-parse", "main")
        self.sync_state = f"{d}/sync/public-state.json"
        open(self.sync_state, "w").write(json.dumps({"publicSha": "0" * 40}) + "\n")
        open(f"{d}/sync/sync-public.py", "w").write(SYNC_STUB)
        open(f"{d}/public-sync.env", "w").write(f"SYNC_SIGNING_KEY={key}\nNOT_A_SYNC_KEY=ignored\n")
        self.appenv = f"{d}/api.env"
        open(self.appenv, "w").write("PORT=8080\nSECRET_SAMPLE=do-not-print-me\nHYVR_TOKEN_ADDRESS=\nCHAIN_ID=99901\n")
        os.chmod(self.appenv, 0o640)
        for n in ("systemctl", "hyvra-release-pause", "hyvra-release-resume", "hyvra-publish-fix", "hyvra-queue-rebased",
                  "hyvra-release-capped"):
            open(f"{d}/stub-{n}", "w").write(STUB)
            os.chmod(f"{d}/stub-{n}", 0o755)
        self.settings = {"chainId": CID, "chainName": "Elysium", "rpcUrl": self.rpc_url, "symbol": SYM, "decimals": None,
                         "totalSupply": None, "explorerAddressUrl": "https://elysium.kinetiq.xyz/address/", "ownAddresses": [],
                         "repoDir": self.repo, "releaseUser": os.environ.get("USER", "nobody"), "releaseHomeDir": f"{d}/home",
                         "allowFile": f"{d}/ALLOW_REAL_RELEASE", "signingKey": None, "workDir": f"{d}/work", "siteUrl": self.api + "/",
                         "sync": {"script": f"{d}/sync/sync-public.py", "state": self.sync_state, "envFile": f"{d}/public-sync.env"},
                         "apiEnv": {"file": self.appenv, "key": "HYVR_TOKEN_ADDRESS", "laterFiles": [f"{d}/later.env"],
                                    "unit": "hyvra-api.service", "healthUrl": self.api + "/health"}}
        self.write_settings()
        self.secrets = f"{d}/release.env"
        open(self.secrets, "w").write(f"TELEGRAM_BOT_TOKEN={TOKEN}\nTELEGRAM_CHAT_ID={CHAT}\nOTHER_SECRET=x\n")
        self.listen_env = f"{d}/listen.env"
        open(self.listen_env, "w").write(f"TELEGRAM_BOT_TOKEN={TOKEN}\nTELEGRAM_CHAT_ID={CHAT}\n")
        os.makedirs(f"{d}/lib")
        shutil.copy(TL, f"{d}/lib/token_ca.py")
        self.env = {"PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", d), "SBX": d, "TL_SETTINGS": f"{d}/settings.json",
                    "TL_HOME": self.tlhome, "TL_SPOOL": self.spool, "TL_LISTEN_STATE": f"{d}/bot/listen.json", "TL_SBIN": self.sbin,
                    "TG_API": self.api, "SECRETS_ENV": self.secrets, "TL_WAIT_SCALE": "0.01", "TL_LISTEN_ENV": self.listen_env,
                    "TL_ALLOW_NONROOT": "1", "HYVRA_TOKEN_CA_LIB": f"{d}/lib", "TL_SYSTEMCTL": f"{d}/stub-systemctl", "SBX_SYNC": d}
        BotAPI.state.update({"updates": [], "sent": [], "repo": self.repo, "health": 200, "health_hits": 0, "methods": []})
        self.uid = 0

    def box_env(self, root, chat_key="TELEGRAM_OPS_CHAT_ID"):
        """The box keeps the bot token and the team chat in the release runner's env (/etc/hyvra-release/env), with
        the chat under TELEGRAM_OPS_CHAT_ID (BACKLOG 99)."""
        os.makedirs(f"{root}/etc/hyvra-release", exist_ok=True)
        f = f"{root}/etc/hyvra-release/env"
        open(f, "w").write(f"OTHER_SECRET=x\nTELEGRAM_BOT_TOKEN={TOKEN}\n" + (f"{chat_key}={CHAT}\n" if chat_key else "")
                           + "DEADMAN_URL=https://example.invalid/ping\n")
        os.chmod(f, 0o600)
        return f

    def write_settings(self):
        open(f"{self.d}/settings.json", "w").write(json.dumps(self.settings, indent=2) + "\n")

    def arm_queue(self, allow):
        for n in ("hyvra-release-pause", "hyvra-release-resume", "hyvra-publish-fix", "hyvra-queue-rebased", "hyvra-release-capped"):
            shutil.copy2(f"{self.d}/stub-{n}", f"{self.sbin}/{n}")
        if allow:
            open(f"{self.d}/ALLOW_REAL_RELEASE", "w").close()

    # ------------------------------------------------------------------ helpers
    def msg(self, text, sender=ADMIN, chat=CHAT, ctype="supergroup", is_bot=False, **extra):
        self.uid += 1
        m = {"message_id": 500 + self.uid, "date": int(time.time()), "chat": {"id": chat, "type": ctype},
             "from": {"id": sender, "is_bot": is_bot, "first_name": "x"}, "text": text}
        m.update(extra)
        BotAPI.state["updates"].append({"update_id": 9000 + self.uid, "message": m})

    def listen(self, expect=0):
        BotAPI.state["sent"].clear()
        code, out = sh([sys.executable, "-I", TL, "listen", "--once"], env=self.env, check=False)
        self.assertEqual(code, expect, out)
        return [s["text"] for s in BotAPI.state["sent"]], out

    def wrapper(self, cmd, env=None, dry=None):
        BotAPI.state["sent"].clear()
        args = [WRAP, cmd] + (["--dry-push"] if (DRY if dry is None else dry) and cmd in ("run", "resume") else [])
        code, out = sh(args, env=env or self.env, check=False)
        return code, out, [s["text"] for s in BotAPI.state["sent"]]

    def calls(self):
        try:
            return [l.split()[0].removeprefix("stub-") for l in open(f"{self.d}/calls.log").read().splitlines()]
        except OSError:
            return []

    def g(self, *a, cwd=None):
        return sh(["git", "-C", cwd or self.repo, *a])[1].strip()

    def count(self, name):
        try:
            return len(open(f"{self.d}/{name}").read().splitlines())
        except OSError:
            return 0

    def state(self):
        return json.load(open(f"{self.tlhome}/state.json"))

    def origin_main(self):
        return self.g("rev-parse", "main", cwd=self.origin)

    def assert_no_secret(self, *texts):
        for t in texts:
            self.assertNotIn(TOKEN.split(":")[1], t)
            self.assertNotIn("do-not-print-me", t)

    def spool_good(self, key="good"):
        self.msg(f"/token {self.tok[key]}")
        sent, out = self.listen()
        self.assertTrue(os.path.exists(self.spool), out + "\n".join(sent))
        self.assertIn("Checks passed", sent[0])
        return self.tok[key]

    def refused(self, text, want):
        self.msg(text)
        sent, out = self.listen()
        self.assertEqual(len(sent), 1, (text, out))
        self.assertIn(want, sent[0], text)
        if "Reply to this" not in want:
            self.assertIn("Nothing was changed", sent[0])
        self.assertFalse(os.path.exists(self.spool), text)
        self.assertFalse(os.path.exists(f"{self.tlhome}/state.json"))

    # ------------------------------------------------------------------ R1 settings
    def test_settings_null_supply_reads_chain(self):
        """R1: chainId 99901, the Elysium RPC and symbol HYVR in the example; decimals and totalSupply null are read on
        chain at /token time (decimals 6..18, supply > 0); when set they must match exactly."""
        ex = json.load(open(os.path.join(TCA, "settings.example.json")))
        self.assertEqual((ex["chainId"], ex["rpcUrl"], ex["symbol"], ex["decimals"], ex["totalSupply"]),
                         (CID, "https://rpc.elysium.kinetiq.xyz", "HYVR", None, None))
        code, out = sh([sys.executable, "-I", TL, "check-settings"], env=self.env, check=False)
        self.assertEqual(code, 0, out)
        self.refused(f"/token {self.tok['dec5']}", "its decimals are 5, outside 6 to 18")
        self.refused(f"/token {self.tok['dec19']}", "its decimals are 19, outside 6 to 18")
        self.refused(f"/token {self.tok['zero']}", "its total supply is 0")
        addr = self.spool_good("dec6")
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 0, out + "\n".join(posts))
        self.assertEqual(self.state()["facts"], {"decimals": 6, "totalSupply": str(10 ** 15), "name": "Hyvra"})
        self.assertIn("6 decimals", self.g("log", "-1", "--format=%B", self.origin_main()))
        self.assertIn(addr, self.state()["address"])
        # set in the settings: exact match
        self.settings.update(decimals=18, totalSupply=str(SUPPLY))
        self.write_settings()
        sh([WRAP, "reset"], env=self.env)
        self.refused(f"/token {self.tok['sup']}", "its total supply is")
        self.refused(f"/token {self.tok['dec6']}", "its decimals are 6, not 18")
        for bad in ({"decimals": 5}, {"decimals": 19}, {"decimals": True}, {"totalSupply": "0"}, {"totalSupply": 10}, {"symbol": None}):
            s = dict(self.settings, **bad)
            open(f"{self.d}/settings.json", "w").write(json.dumps(s))
            code, out = sh([sys.executable, "-I", TL, "check-settings"], env=self.env, check=False)
            self.assertEqual(code, 1, (bad, out))
            self.msg(f"/token {self.tok['good']}")
            self.assertEqual(self.listen(expect=78)[0], [], bad)  # a refused configuration: the unit stays stopped
            self.assertEqual(self.wrapper("run")[0], 1, bad)

    # ------------------------------------------------------------------ R2 who counts
    def test_non_admin_ignored(self):
        """R2: a member, a bot and a fake anonymous admin are ignored silently; a real anonymous admin counts."""
        a = self.tok["good"]
        self.msg(f"/token {a}", sender=MEMBER)
        self.msg(f"/token {a}", sender=999, is_bot=True)
        self.msg(f"/token {a}", sender=1087968824, sender_chat={"id": -100999})
        self.msg("/token", sender=MEMBER)
        self.msg("hello 0x and nothing else")
        sent, out = self.listen()
        self.assertEqual(sent, [])
        self.assertFalse(os.path.exists(self.spool))
        self.msg(a, sender=1087968824, sender_chat={"id": CHAT})  # a bare address, as the group
        sent, out = self.listen()
        self.assertTrue(os.path.exists(self.spool), out)

    def test_other_chat_ignored(self):
        """R2: a DM from an admin and an admin in another chat are ignored silently (no reply, no admin lookup)."""
        a = self.tok["good"]
        self.msg(f"/token {a}", ctype="private", chat=ADMIN)
        self.msg(f"/token {a}", chat=-100999)
        self.msg(f"/token {a}", ctype="channel")
        sent, out = self.listen()
        self.assertEqual(sent, [])
        self.assertNotIn("getChatAdministrators", BotAPI.state["methods"])
        self.assertFalse(os.path.exists(self.spool))

    # ------------------------------------------------------------------ R3 read-only checks
    def test_wrong_symbol(self):
        """R3: a token whose symbol() is not HYVR gets a plain reply and nothing else."""
        self.refused(f"/token@hyvra_test_ops_bot {self.tok['sym']}", "its symbol is 'HYVX', not 'HYVR'")

    def test_no_code(self):
        """R3: no contract at the address (and a malformed or zero address): a plain reply and nothing else."""
        self.refused("/token 0x" + "ab" * 20, "no contract")
        self.refused("/token 0x" + "0" * 40, "zero address")
        self.refused("/token 0x1234", "Reply to this message")

    def test_own_address(self):
        """R3: an address of the deployment record (a contract or a role) or of the deploy config (USDC) is refused,
        before any chain read; phase2.args.hyvr is the token itself and is not an own address."""
        rec = json.load(open(f"{self.repo}/app/deployments/99901.json"))
        for a in (rec["phase1"]["addresses"]["reloadEscrow"], rec["phase1"]["args"]["filler"], OWN_USDC):
            self.refused(f"/token {a}", "one of Hyvra's own addresses")
        rec["phase2"] = {"addresses": {}, "args": {"hyvr": self.tok["good"]}}
        open(f"{self.repo}/app/deployments/99901.json", "w").write(json.dumps(rec, indent=2) + "\n")
        self.spool_good()

    # ------------------------------------------------------------------ R4 two privileges
    def test_tampered_spool_refused(self):
        """R4: root re-checks everything: a spool with a member, another chat, a failing token, junk or a symlink does
        nothing. The listener unit gets only the two-line Telegram credential and runs as its own user."""
        good = {"address": self.tok["good"], "chat_id": str(CHAT), "message_id": 7, "from_id": ADMIN}
        bad = [dict(good, from_id=MEMBER), dict(good, chat_id="-100999"), dict(good, address=self.tok["sym"]),
               dict(good, address=OWN_USDC), dict(good, address="0xnope"), dict(good, from_id=True),
               dict(good, from_id=1087968824, sender_chat_id=-100999), "not json", ["a list"], "x" * 5000]
        os.makedirs(os.path.dirname(self.spool), exist_ok=True)
        for b in bad + ["symlink"]:
            if b == "symlink":
                open(f"{self.d}/target.json", "w").write(json.dumps(good))
                os.symlink(f"{self.d}/target.json", self.spool)
            else:
                open(self.spool, "w").write(b if isinstance(b, str) else json.dumps(b))
            code, out, posts = self.wrapper("run")
            self.assertEqual(code, 1, (b, out))
            self.assertFalse(os.path.exists(f"{self.tlhome}/state.json"), b)
            self.assertEqual(self.origin_main(), self.base, b)
            if os.path.lexists(self.spool):
                os.unlink(self.spool)
        self.assertEqual(self.calls(), [])
        unit = open(os.path.join(TCA, "systemd", "hyvra-token-listen.service")).read()
        self.assertRegex(unit, r"(?m)^User=hyvra-tokenbot$")
        self.assertEqual(re.findall(r"(?m)^LoadCredential=.*$", unit), ["LoadCredential=tg.env:/etc/hyvra/token-listen.env"])
        self.assertNotRegex(unit, r"(?m)^EnvironmentFile=")
        self.assertNotIn("release.env", "\n".join(l for l in unit.splitlines() if not l.startswith("#")))
        self.assertRegex(unit, r"(?m)^NoNewPrivileges=yes$")
        self.assertRegex(unit, r"(?m)^ProtectSystem=strict$")
        root = open(os.path.join(TCA, "systemd", "hyvra-token-ca.service")).read()
        self.assertRegex(root, r"(?m)^User=root$")

    # ------------------------------------------------------------------ R5 runs once
    def test_replay_refused(self):
        """R5: it runs once: a second /token (same or other address) is refused by the listener and, spooled by hand,
        by the root run; nothing is pushed again."""
        first = self.spool_good()
        self.assertEqual(self.wrapper("run")[0], 0)
        head = self.origin_main()
        for key in ("good2", "good"):
            self.msg(f"/token {self.tok[key]}")
            sent, _ = self.listen()
            self.assertIn("already accepted", sent[0])
            self.assertIn("hyvra-token-ca reset", sent[0])
            self.assertFalse(os.path.exists(self.spool))
        os.makedirs(os.path.dirname(self.spool), exist_ok=True)
        json.dump({"address": self.tok["good2"], "chat_id": str(CHAT), "message_id": 1, "from_id": ADMIN}, open(self.spool, "w"))
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 1)
        self.assertIn("already accepted", posts[0])
        self.assertEqual(self.state()["address"], first)
        self.assertEqual(self.origin_main(), head)

    def test_reset_archives(self):
        """R5: reset is root only (and never through sudo); it archives the state and the next address is accepted."""
        self.spool_good()
        self.assertEqual(self.wrapper("run")[0], 0)
        env = dict(self.env)
        env.pop("TL_ALLOW_NONROOT")
        code, out, _ = self.wrapper("reset", env=env)
        self.assertNotEqual(code, 0)
        self.assertIn("must run as root", out)
        code, out = sh([sys.executable, "-I", TL, "reset"], env=dict(self.env, SUDO_UID="501"), check=False)
        self.assertNotEqual(code, 0)
        self.assertIn("root only", out)
        self.assertTrue(os.path.exists(f"{self.tlhome}/state.json"))
        code, out, _ = self.wrapper("reset")
        self.assertEqual(code, 0, out)
        self.assertFalse(os.path.exists(f"{self.tlhome}/state.json"))
        arch = [f for f in os.listdir(self.tlhome) if f.startswith("state.json.reset-")]
        self.assertEqual(len(arch), 1)
        self.assertEqual(json.load(open(f"{self.tlhome}/{arch[0]}"))["address"], self.tok["good"])
        self.spool_good("good2")

    # ------------------------------------------------------------------ R6 steps
    def test_pass_not_armed(self):
        """R6: an admin's /token runs every step once, not armed: one signed commit with every file, plain main push,
        the public copy (when set up), the API env key only, health 200, the live page shows the address."""
        shutil.copyfile(self.appenv, self.appenv + ".orig")
        addr = self.spool_good()
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 0, out + "\n".join(posts))
        all_text = "\n".join(posts)
        self.assert_no_secret(out, all_text, open(f"{self.tlhome}/state.json").read())
        st = self.state()
        self.assertEqual(st["address"], addr)
        self.assertEqual(st["mode"], "unarmed")
        self.assertEqual(st["done"], ["pause", "commit", "push", "follow", "public", "apienv", "resume", "live", "phase2"])
        self.assertTrue(st.get("finishedAt"))
        self.assertFalse(os.path.exists(self.spool))
        head = self.origin_main()
        self.assertEqual(head, st["commit"])
        self.assertEqual(self.g("rev-parse", "main"), head, "the runner's checkout followed main")
        self.assertEqual(self.g("rev-list", "--count", f"{self.base}..{head}"), "1", "one commit")
        self.assertEqual(self.g("log", "-1", "--format=%G?", head), "G", "signed by the (throwaway) key")
        self.assertEqual(sorted(self.g("diff", "--name-only", self.base, head).split()), sorted(FILES))
        msg = self.g("log", "-1", "--format=%B", head)
        self.assertTrue(msg.startswith(f"feat(launch): add the $HYVR token contract address {addr}"), msg)
        rec = json.loads(self.g("show", f"{head}:app/deployments/99901.json"))
        self.assertEqual(list(rec)[:2], ["chainId", "token"])
        self.assertEqual(rec["token"], addr)
        self.assertIn(f"[`{addr}`](https://elysium.kinetiq.xyz/address/{addr})", self.g("show", f"{head}:README.md"))
        self.assertNotIn("Token address:** not set yet", self.g("show", f"{head}:README.md"))
        self.assertIn(f"- Token address: `{addr}`", self.g("show", f"{head}:SECURITY.md"))
        import tomllib
        gl = tomllib.loads(self.g("show", f"{head}:.github/gitleaks.toml"))
        pub = [a for a in gl["allowlists"] if a["description"].startswith("Public contract addresses")][0]
        self.assertIn(f"^{addr}$", pub["regexes"])
        self.assertIn(f"`{addr}`", self.g("show", f"{head}:CHANGELOG.md").split("## [Unreleased]")[1].split("\n## ")[0])
        env_now = open(self.appenv).read()
        self.assertEqual(env_now.replace(f"HYVR_TOKEN_ADDRESS={addr}", "HYVR_TOKEN_ADDRESS="), open(self.appenv + ".orig").read(), "only that key")
        self.assertEqual(oct(os.stat(self.appenv).st_mode & 0o777), "0o640")
        self.assertEqual(len([f for f in os.listdir(self.d) if f.startswith("api.env.bak-")]), 1)
        self.assertEqual(self.calls(), ["systemctl"], "no release queue here: only the restart")
        self.assertGreaterEqual(BotAPI.state["health_hits"], 1)
        if DRY:
            self.assertEqual(self.count("sync-runs"), 0, "--dry-push: no public copy")
            self.assertIn("Public copy skipped (--dry-push", all_text)
        else:
            self.assertEqual(self.count("sync-runs"), 1)
            self.assertEqual(json.load(open(self.sync_state))["privateSha"], head, "the public copy is of the new main")
            self.assertIn("Public copy made", all_text)
        self.assertIn("Live site", all_text)

    def test_pass_armed(self):
        """R6: with the release runner armed its owner-fix path runs (pause, publish-fix, rebase, preflight, resume), no sync."""
        self.arm_queue(allow=True)
        addr = self.spool_good()
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 0, out + "\n".join(posts))
        st = self.state()
        self.assertEqual(st["mode"], "armed")
        self.assertEqual(st["done"], ["pause", "commit", "push", "publishfix", "rebase", "preflight", "apienv", "resume", "live", "phase2"])
        self.assertEqual(self.calls(), ["hyvra-release-pause", "hyvra-publish-fix", "hyvra-queue-rebased",
                                        "hyvra-release-capped", "systemctl", "hyvra-release-resume"])
        self.assertEqual(self.count("sync-runs"), 0, "publish-fix makes the public copy, not this pipeline")
        self.assertFalse(os.path.exists(os.path.join(self.d, "home", "PAUSE")), "resumed: this run paused it")
        self.assertIn(addr, open(f"{self.repo}/README.md").read())
        with open(f"{self.d}/calls.log") as f:
            self.assertEqual(f.read().splitlines()[0].split(None, 1)[1:], ["the token address"])

    def test_failed_step_then_resume(self):
        """R6: a failed step stops the rest and says so; resume continues without repeating finished steps."""
        BotAPI.state["health"] = 503
        self.spool_good()
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 1)
        self.assertIn("'apienv' FAILED", "\n".join(posts))
        self.assertIn("hyvra-token-ca resume", "\n".join(posts))
        st = self.state()
        self.assertEqual(st["failed"]["step"], "apienv")
        self.assertNotIn("live", st["done"])
        self.assertFalse(os.path.exists(f"{self.tlhome}/phase2-commands.txt"))
        head = self.origin_main()
        BotAPI.state["health"] = 200
        code, out, posts = self.wrapper("resume")
        self.assertEqual(code, 0, out + "\n".join(posts))
        self.assertEqual(self.origin_main(), head, "the commit is not made again")
        self.assertEqual(self.count("sync-runs"), 0 if DRY else 1, "the public copy is not made again")
        self.assertEqual(self.state()["done"][-4:], ["apienv", "resume", "live", "phase2"])
        self.assertEqual(self.wrapper("resume")[1].strip().splitlines()[-1], "already finished")

    def test_public_sync_failure_then_resume(self):
        """R6: sync-public.py failing stops the steps before the API env; resume runs it once more."""
        if DRY:
            self.skipTest("--dry-push skips the public copy")
        open(f"{self.d}/sync-fail", "w").close()
        self.spool_good()
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 1, out)
        self.assertIn("'public' FAILED", "\n".join(posts))
        self.assertNotIn("apienv", self.state()["done"])
        os.remove(f"{self.d}/sync-fail")
        code, out, posts = self.wrapper("resume")
        self.assertEqual(code, 0, out + "\n".join(posts))
        self.assertEqual(self.count("sync-runs"), 2)

    def test_public_skipped_without_public_repo(self):
        """R6: no public repo yet (sync.script / sync.state unset): the public copy is skipped with a note."""
        self.settings["sync"] = {"script": None, "state": None, "envFile": None}
        self.write_settings()
        self.spool_good()
        code, out, posts = self.wrapper("run", dry=False)
        self.assertEqual(code, 0, out + "\n".join(posts))
        self.assertIn("Public copy skipped: no public repo is set up yet", "\n".join(posts))
        self.assertEqual(self.count("sync-runs"), 0)

    def test_site_slot_filled(self):
        """R6: when the site has its token slot (web/src/data/token.ts, the empty line), the same commit fills it."""
        os.makedirs(f"{self.repo}/web/src/data")
        open(f"{self.repo}/web/src/data/token.ts", "w").write("export const tokenAddress: string | null = null;\n")
        sh(["git", "-C", self.repo, "add", "-A"])
        sh(["git", "-C", self.repo, "commit", "-q", "-m", "site slot"])
        sh(["git", "-C", self.repo, "push", "-q", "origin", "main"])
        base = self.g("rev-parse", "main")
        addr = self.spool_good()
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 0, out + "\n".join(posts))
        head = self.origin_main()
        self.assertEqual(sorted(self.g("diff", "--name-only", base, head).split()), sorted(FILES + ["web/src/data/token.ts"]))
        self.assertIn(f'tokenAddress: string | null = "{addr}"', self.g("show", f"{head}:web/src/data/token.ts"))

    def test_later_env_file_refused(self):
        """R6: the API key set again in another env file of the unit: refused, nothing changed."""
        open(f"{self.d}/later.env", "w").write("HYVR_TOKEN_ADDRESS=0xdead\n")
        before = open(self.appenv).read()
        self.spool_good()
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 1)
        self.assertIn("also sets HYVR_TOKEN_ADDRESS", "\n".join(posts))
        self.assertEqual(open(self.appenv).read(), before)

    def test_dry_push_only_to_a_local_repo(self):
        """--dry-push (fork rehearsals): a non-local origin is refused before any push; the public copy is skipped."""
        sh(["git", "-C", self.repo, "remote", "set-url", "--push", "origin", "https://example.invalid/x.git"])
        self.spool_good()
        code, out, posts = self.wrapper("run", dry=True)
        self.assertEqual(code, 1)
        text = "\n".join(posts)
        self.assertIn("'push' FAILED: --dry-push: origin is not a local bare repo", text)
        self.assertEqual(self.origin_main(), self.base)
        self.assertEqual(self.count("sync-runs"), 0)

    # ------------------------------------------------------------------ R7 never automatic
    def test_phase2_commands_posted_not_run(self):
        """R7: phase 2 (deploy.sh --phase 2, the PerksBucket Safe batch) and the About box are posted as exact commands,
        saved to a file, and never run; a hostile token name is shell-quoted."""
        addr = self.spool_good("odd")
        code, out, posts = self.wrapper("run")
        self.assertEqual(code, 0, out + "\n".join(posts))
        cmds = open(f"{self.tlhome}/phase2-commands.txt").read()
        self.assertIn(f"HYVR_TOKEN={addr} HYVR_SYMBOL=HYVR HYVR_DECIMALS=18 HYVR_NAME='Hy'\"'\"'vra $(touch x)' "
                      f"/bin/bash script/owner/deploy.sh --phase 2 --chain 99901 --account <keystore name>", cmds)
        self.assertIn("make-wiring-batch.sh --chain 99901", cmds)
        self.assertIn(f"$HYVR: {addr}", cmds)
        text = "\n".join(posts)
        self.assertIn("NOT run by the bot", text)
        self.assertIn("deploy.sh --phase 2", text)
        self.assertFalse(os.path.exists(f"{self.d}/deploy-ran"), "deploy.sh and the batch script were never run")
        self.assertEqual(self.calls(), ["systemctl"])
        self.assertEqual(self.state()["done"][-1], "phase2")

    # ------------------------------------------------------------------ R8 one consumer
    def test_single_consumer(self):
        """R8: the installer refuses (install and --enable) when another unit uses the bot token file."""
        root = f"{self.d}/root"
        os.makedirs(f"{root}/etc/hyvra")
        os.makedirs(f"{root}/etc/systemd/system")
        self.box_env(root)
        env = dict(self.env, TL_ROOT=root, SYSTEMCTL=f"{self.d}/stub-systemctl")
        other = f"{root}/etc/systemd/system/hyvra-alerts.service"
        open(other, "w").write("[Service]\nEnvironmentFile=/etc/hyvra-release/env\nExecStart=/bin/true\n")
        code, out = sh(["bash", os.path.join(TCA, "install.sh")], env=env, check=False)
        self.assertNotEqual(code, 0)
        self.assertIn("hyvra-alerts.service also uses the bot token file", out)
        self.assertFalse(os.path.exists(f"{root}/etc/hyvra/token-listen.env"))
        open(other, "w").write("[Service]\nEnvironmentFile=/etc/hyvra/api.env\nExecStart=/bin/true\n")
        sh(["bash", os.path.join(TCA, "install.sh")], env=env)
        open(other, "w").write("[Service]\nLoadCredential=t:/etc/hyvra/token-listen.env\n")
        code, out = sh(["bash", os.path.join(TCA, "install.sh"), "--enable"], env=env, check=False)
        self.assertNotEqual(code, 0)
        self.assertIn("also uses the bot token file", out)
        self.assertEqual(self.calls(), [])
        self.assert_no_secret(out)

    # ------------------------------------------------------------------ R9 no secrets in files
    def test_no_secret_in_repo_files(self):
        """R9: no bot token, chat id or IP address in any file of the bot; the example settings hold nulls."""
        token_re = re.compile(r"[0-9]{8,10}:[A-Za-z0-9_-]{35}")
        chat_re = re.compile(r"-100[0-9]{10}")
        ip_re = re.compile(r"\b(?!127\.0\.0\.1\b)(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b")
        for dp, _, fs in os.walk(TCA):
            if "__pycache__" in dp:
                continue
            for f in fs:
                text = open(os.path.join(dp, f), errors="replace").read()
                for r in (token_re, chat_re, ip_re):
                    self.assertIsNone(r.search(text), (f, r.pattern))
        ex = json.load(open(os.path.join(TCA, "settings.example.json")))
        for k in ("decimals", "totalSupply", "signingKey", "siteUrl", "roadmapUrl"):
            self.assertIsNone(ex[k], k)
        self.assertEqual(ex["sync"], {"script": None, "state": None, "envFile": None})
        self.assertEqual(ex["ownAddresses"], [])

    # ------------------------------------------------------------------ kept from the port
    def test_listen_exit_codes(self):
        """The listener exits 78 on a refused configuration (stays stopped) and 1 on a crash (systemd restarts it)."""
        env = dict(self.env, TL_LISTEN_ENV=f"{self.d}/no-such-credential.env")
        code, out = sh([sys.executable, "-I", TL, "listen", "--once"], env=env, check=False)
        self.assertEqual(code, 78, out)
        self.assertIn("refused", out)
        open(self.listen_env + ".half", "w").write(f"TELEGRAM_BOT_TOKEN={TOKEN}\n")
        code, out = sh([sys.executable, "-I", TL, "listen", "--once"], env=dict(self.env, TL_LISTEN_ENV=self.listen_env + ".half"), check=False)
        self.assertEqual(code, 78, out)
        self.assert_no_secret(out)
        os.makedirs(os.path.dirname(self.env["TL_LISTEN_STATE"]), exist_ok=True)
        open(self.env["TL_LISTEN_STATE"], "w").write("[1]\n")
        code, out = sh([sys.executable, "-I", TL, "listen", "--once"], env=self.env, check=False)
        self.assertEqual(code, 1, out)
        self.assertIn("listen crashed", out)
        self.assert_no_secret(out)
        os.unlink(self.env["TL_LISTEN_STATE"])
        self.listen(expect=0)
        unit = open(os.path.join(os.path.dirname(TL), "systemd", "hyvra-token-listen.service")).read()
        self.assertRegex(unit, r"(?m)^Restart=on-failure$")
        self.assertRegex(unit, r"(?m)^RestartPreventExitStatus=78$")

    def test_install_into_tree(self):
        """install.sh puts the files in place, the listener credential holds only the two Telegram lines (0600), and
        --enable is refused while the settings are incomplete. Nothing is started by the install."""
        root = f"{self.d}/root"
        os.makedirs(f"{root}/etc/hyvra")
        self.box_env(root)
        env = dict(self.env, TL_ROOT=root, SYSTEMCTL=f"{self.d}/stub-systemctl")
        sh(["bash", os.path.join(TCA, "install.sh")], env=env)
        cred = f"{root}/etc/hyvra/token-listen.env"
        self.assertEqual(oct(os.stat(cred).st_mode & 0o777), "0o600")
        self.assertEqual(open(cred).read(), f"TELEGRAM_BOT_TOKEN={TOKEN}\nTELEGRAM_CHAT_ID={CHAT}\n")
        for f in ("usr/local/lib/hyvra-release/token_ca.py", "usr/local/sbin/hyvra-token-ca", "etc/systemd/system/hyvra-token-ca.path",
                  "etc/systemd/system/hyvra-token-ca.service", "etc/systemd/system/hyvra-token-listen.service", "etc/hyvra/token-ca.json"):
            self.assertTrue(os.path.exists(f"{root}/{f}"), f)
        self.assertEqual(self.calls(), [], "nothing started")
        s = json.load(open(f"{root}/etc/hyvra/token-ca.json"))
        s["symbol"] = None
        open(f"{root}/etc/hyvra/token-ca.json", "w").write(json.dumps(s))
        code, out = sh(["bash", os.path.join(TCA, "install.sh"), "--enable"], env=env, check=False)
        self.assertNotEqual(code, 0)
        self.assertIn("settings incomplete", out)
        self.assertEqual(self.calls(), [])


    # ------------------------------------------------------------------ BACKLOG 99: the box's release env
    def test_install_maps_release_runner_env(self):
        """BACKLOG 99: install.sh reads the runner's /etc/hyvra-release/env (no hand copy), maps TELEGRAM_OPS_CHAT_ID to
        TELEGRAM_CHAT_ID in the 0600 credential, copies no other line, prints no value, and fails closed when the file
        or a key is missing. The pipeline unit reads that same two-line credential, never the full secrets file."""
        root = f"{self.d}/root"
        os.makedirs(f"{root}/etc/hyvra")
        env = dict(self.env, TL_ROOT=root, SYSTEMCTL=f"{self.d}/stub-systemctl")
        cred = f"{root}/etc/hyvra/token-listen.env"
        code, out = sh(["bash", os.path.join(TCA, "install.sh")], env=env, check=False)
        self.assertNotEqual(code, 0)
        self.assertIn("no /etc/hyvra-release/env", out)
        self.assertFalse(os.path.exists(cred))
        self.box_env(root, chat_key=None)
        code, out = sh(["bash", os.path.join(TCA, "install.sh")], env=env, check=False)
        self.assertNotEqual(code, 0)
        self.assertIn("lacks TELEGRAM_BOT_TOKEN or TELEGRAM_OPS_CHAT_ID", out)
        self.assertFalse(os.path.exists(cred))
        self.assert_no_secret(out)
        for key in ("TELEGRAM_OPS_CHAT_ID", "TELEGRAM_CHAT_ID"):
            self.box_env(root, chat_key=key)
            code, out = sh(["bash", os.path.join(TCA, "install.sh")], env=env, check=False)
            self.assertEqual(code, 0, out)
            self.assertEqual(oct(os.stat(cred).st_mode & 0o777), "0o600")
            self.assertEqual(open(cred).read(), f"TELEGRAM_BOT_TOKEN={TOKEN}\nTELEGRAM_CHAT_ID={CHAT}\n", key)
            self.assert_no_secret(out)
        unit = open(os.path.join(TCA, "systemd", "hyvra-token-ca.service")).read()
        live = "\n".join(l for l in unit.splitlines() if not l.startswith("#"))
        self.assertRegex(live, r"(?m)^Environment=SECRETS_ENV=/etc/hyvra/token-listen.env$")
        self.assertRegex(live, r"(?m)^ConditionPathExists=/etc/hyvra/token-listen.env$")
        self.assertNotIn("release.env", live)
        self.assertIn('E("SECRETS_ENV", "/etc/hyvra/token-listen.env")', open(os.path.join(TCA, "token_ca.py")).read())


if __name__ == "__main__":
    unittest.main(verbosity=2)
