#!/usr/bin/env python3
"""Tests of the team commands (/help, /status, /roadmap) that the /token listener answers in the team group
(crypto-telegram-ops "Team bot with commands"): ONE getUpdates consumer per bot token, so the same listener serves
both. A fake bot object records the replies; the runner's state dir is a temp folder written in release.py's own
format. No network, no chain, no keys.
  python3 -I app/scripts/token-ca/test/test_team_commands.py"""
import importlib.util, json, os, sys, tempfile, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TCA = os.path.dirname(HERE)
BACKEND = os.path.dirname(os.path.dirname(os.path.dirname(TCA)))
CHAT, ADMIN, MEMBER = -(10 ** 12) - 1234567890, 111, 222
RELEASE_PY = os.path.join(BACKEND, "app/scripts/release/release.py")  # a release runner, when the project has one


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeBot:
    def __init__(self, username="hyvra_test_ops_bot"):
        self.chat, self.username, self.sent, self.admin_calls = str(CHAT), username, [], 0

    def say(self, text, reply_to=None, markup=None):
        self.sent.append({"text": text, "reply_to": reply_to, "markup": markup})
        return True

    def admins(self):
        self.admin_calls += 1
        return {ADMIN}


class TeamCommands(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="tca-team-")
        self.state_dir = os.path.join(self.d, "state")
        os.makedirs(self.state_dir)
        self.flag = os.path.join(self.d, "ALLOW_REAL_RELEASE")
        settings = {"chainId": 99901, "rpcUrl": "http://127.0.0.1:1", "symbol": "HYVR", "decimals": 18,
                    "totalSupply": "1000", "repoDir": self.d, "releaseHomeDir": self.state_dir,
                    "releaseArmedFlag": self.flag, "roadmapUrl": "https://example.test/roadmap/"}
        with open(os.path.join(self.d, "settings.json"), "w") as f:
            json.dump(settings, f)
        os.environ.update(TL_SETTINGS=os.path.join(self.d, "settings.json"), TL_HOME=os.path.join(self.d, "home"),
                          TL_SPOOL=os.path.join(self.d, "spool", "request.json"))
        self.T = load_module("token_ca_team", os.path.join(TCA, "token_ca.py"))
        self.T._now = lambda: 1796130000  # 2026-12-01T13:00:00Z, two hours before slot 1
        self.bot = FakeBot()
        self.started = 1796130000 - 60

    def runner(self, statuses, pause=None, armed=False, launch="2026-12-01T15:00:00Z"):
        slots, st = [], {"slots": {}}
        for i, s in enumerate(statuses, 1):
            at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(self.T.parse_iso(launch) + 3600 * (i - 1)))
            slots.append({"slot": i, "id": f"U{i}", "title": f"Title {i}", "at": at})
            st["slots"][str(i)] = {"status": s, "attempts": 0, "done": []}
        with open(os.path.join(self.state_dir, "schedule.json"), "w") as f:
            json.dump({"launchAt": launch, "slotMinutes": 60, "slots": slots, "base": "a" * 40, "queueTip": "b" * 40}, f)
        with open(os.path.join(self.state_dir, "state.json"), "w") as f:
            json.dump(st, f)
        if pause:
            with open(os.path.join(self.state_dir, "PAUSE"), "w") as f:
                f.write(pause + "\n")
        if armed:
            open(self.flag, "w").close()

    def msg(self, text, sender=MEMBER, chat=CHAT, ctype="supergroup", date=None, is_bot=False):
        return {"message_id": 77, "date": date if date is not None else self.started + 30, "text": text,
                "chat": {"id": chat, "type": ctype}, "from": {"id": sender, "is_bot": is_bot}}

    def ask(self, text, **kw):
        self.bot.sent.clear()
        word = self.T.listener_handle(self.bot, self.msg(text, **kw), self.started)
        return word, [s["text"] for s in self.bot.sent]

    # ------------------------------------------------------------------ tests
    def test_help_lists_the_commands_for_everyone(self):
        word, sent = self.ask("/help")
        self.assertEqual(word, "answered")
        self.assertEqual(len(sent), 1)
        for c in ("/status", "/roadmap", "/help", "/token"):
            self.assertIn(c, sent[0])
        self.assertIn("admins only", sent[0])
        self.assertEqual(self.bot.admin_calls, 0, "team commands are for everyone in the group: no admin lookup")
        self.assertEqual(self.bot.sent[0]["reply_to"], 77)

    def test_status_not_armed_in_plain_words(self):
        self.runner(["released", "released", "held", "pending", "pending"])
        word, sent = self.ask("/status")
        self.assertEqual(word, "answered")
        t = sent[0]
        self.assertIn("Not armed yet: no update goes out until the lead arms the runner.", t)
        self.assertIn("Released 2 of 5.", t)
        self.assertIn("Held: Update 3, Title 3. A held update is not released; the others continue.", t)
        self.assertIn("Next: Update 4, Title 4, at 18:00 UTC Tue Dec 1 (21:00 MSK, 1:00 PM EST Tue Dec 1).", t)
        for jargon in ("ALLOW", "state.json", "slot", "PAUSE"):
            self.assertNotIn(jargon, t)

    def test_status_armed_running_and_paused(self):
        self.runner(["released", "pending"], armed=True)
        self.assertIn("Running: updates go out on their own at their times.", self.ask("/status")[1][0])
        self.runner(["released", "pending"], armed=True, pause="paused by hand at 2026-12-01T12:00:00Z: ship a fix")
        t = self.ask("/status")[1][0]
        self.assertIn("Paused: ship a fix. No update goes out until it is resumed.", t)
        self.assertNotIn("Running", t)

    def test_status_without_runner_files(self):
        t = self.ask("/status")[1][0]
        self.assertIn("I cannot read the release runner's schedule on this server right now", t)
        self.assertIn("Not armed yet", t)

    def test_status_rolled_back_and_going_out(self):
        self.runner(["released", "rolled_back", "in_progress", "pending"], armed=True)
        t = self.ask("/status")[1][0]
        self.assertIn("Going out now: Update 3, Title 3.", t)
        self.assertIn("Rolled back: Update 2, Title 2. The lead is on it.", t)

    def test_roadmap_next_three_in_three_zones(self):
        self.runner(["released", "pending", "pending", "pending", "pending"])
        word, sent = self.ask("/roadmap")
        t = sent[0]
        self.assertTrue(t.startswith("Roadmap: https://example.test/roadmap/"), t)
        self.assertIn("Update 2, Title 2: 16:00 UTC Tue Dec 1 (19:00 MSK, 11:00 AM EST Tue Dec 1)", t)
        self.assertIn("Update 4, Title 4: 18:00 UTC Tue Dec 1 (21:00 MSK, 1:00 PM EST Tue Dec 1)", t)
        self.assertNotIn("Update 5", t)
        self.assertIn("not armed yet", t)

    def test_roadmap_paused_and_empty(self):
        self.runner(["released", "pending"], armed=True, pause="gas check")
        self.assertIn("Updates are paused right now, so these times can move.", self.ask("/roadmap")[1][0])
        self.runner(["released", "released"], armed=True)
        os.unlink(os.path.join(self.state_dir, "PAUSE"))
        self.assertIn("No more updates are waiting right now.", self.ask("/roadmap")[1][0])

    @unittest.skipUnless(os.path.exists(RELEASE_PY), "no release runner in this repo")
    def test_zones_match_the_runner(self):
        """The team reads the same three-zone time from /roadmap as from the runner's own posts (DST included)."""
        R = load_module("release_for_team", os.path.join(BACKEND, "app/scripts/release/release.py"))
        for iso in ("2026-12-01T15:00:00Z", "2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z", "2027-03-14T07:30:00Z"):
            self.assertEqual(self.T.zones(iso), R.zones(iso), iso)

    @unittest.skipUnless(os.path.exists(RELEASE_PY), "no release runner in this repo")
    def test_armed_flag_default_is_the_runner_flag(self):
        R = load_module("release_for_flag", os.path.join(BACKEND, "app/scripts/release/release.py"))
        with open(os.path.join(TCA, "token_ca.py")) as f:
            self.assertIn(f'S("releaseArmedFlag", "{R.REAL_FLAG}")', f.read())
        with open(os.path.join(TCA, "settings.example.json")) as f:
            self.assertEqual(json.load(f)["releaseArmedFlag"], R.REAL_FLAG)

    @unittest.skipUnless(os.path.exists(RELEASE_PY), "no release runner in this repo")
    def test_token_steps_armed_flag_is_the_runner_flag(self):
        # /token picks the owner-fix path only when the runner is armed; the flag must be the runner's own
        # (it was ALLOW_REAL_DEPLOY, a file nothing creates, so an armed runner took the short path)
        R = load_module("release_for_allow", os.path.join(BACKEND, "app/scripts/release/release.py"))
        with open(os.path.join(TCA, "token_ca.py")) as f:
            src = f.read()
        self.assertIn(f'S("allowFile", "{R.REAL_FLAG}")', src)
        self.assertNotIn("ALLOW_REAL_DEPLOY", src)
        with open(os.path.join(TCA, "settings.example.json")) as f:
            self.assertEqual(json.load(f)["allowFile"], R.REAL_FLAG)

    def test_ignored(self):
        self.runner(["pending"])
        cases = [dict(text="/status", chat=-100999), dict(text="/status", ctype="private", chat=MEMBER),
                 dict(text="/status", is_bot=True, sender=999), dict(text="/status", date=self.started - 3600),
                 dict(text="/status@another_bot"), dict(text="please /status"), dict(text="/statusx")]
        for c in cases:
            self.assertEqual(self.ask(c.pop("text"), **c), ("ignored", []), c)
        self.assertEqual(self.ask("/status@Hyvra_Test_Ops_Bot")[0], "answered")
        self.bot.username = None  # getMe failed: only the bare command is ours
        self.assertEqual(self.ask("/status@hyvra_test_ops_bot")[0], "ignored")
        self.assertEqual(self.ask("/roadmap")[0], "answered")

    def test_rate_limit_per_person(self):
        self.runner(["pending"])
        words = [self.ask("/status")[0] for _ in range(7)]
        self.assertEqual(words.count("answered"), 5)
        self.assertEqual(self.ask("/status", sender=ADMIN)[0], "answered")

    def test_token_flow_untouched(self):
        """/token is still the admins-only flow: a member's /token is ignored, an admin's bare /token gets the prompt."""
        self.assertEqual(self.ask("/token")[0], "ignored")
        word, sent = self.ask("/token", sender=ADMIN)
        self.assertEqual(word, "asked")
        self.assertIn("contract address", sent[0])

    def test_command_menu(self):
        calls = []

        class B(FakeBot):
            def call(self, method, fields, timeout=30):
                calls.append((method, fields))
                return {"ok": True, "result": {"username": "hyvra_test_ops_bot"} if method == "getMe" else True}
        b = B(username=None)
        self.T.team_setup(b)
        self.assertEqual(b.username, "hyvra_test_ops_bot")
        method, fields = calls[1]
        self.assertEqual(method, "setMyCommands")
        self.assertEqual(json.loads(fields["scope"]), {"type": "chat", "chat_id": CHAT})
        self.assertEqual([c["command"] for c in json.loads(fields["commands"])], ["help", "status", "roadmap", "token"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
