"""Comprehensive test suite for hermes_tooling.lane_state."""

from __future__ import annotations

import ast
import copy
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import tempfile
import unittest

# Allow running directly as a script as well as via `python -m unittest` or `pytest`
_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from hermes_tooling.lane_state import (  # noqa: E402
    GEMINI_THROTTLE_CAP_PCT,
    GEMINI_THROTTLE_HOLD_PCT,
    TED_SATURATED_THRESHOLD,
    derive_lane_states,
    save_lane_state,
)

FIXED_NOW = datetime(2026, 12, 2, 10, 0, 0, tzinfo=timezone.utc)
FIXED_NOW_ISO = "2026-12-02T10:00:00Z"


class TestLaneStateSchemaAndEmptyInputs(unittest.TestCase):
    """Verify output schema, types, and empty/None artifact handling."""

    def test_empty_collections_produce_idle_and_clear_lanes(self) -> None:
        result = derive_lane_states({}, [], {}, {}, now=FIXED_NOW)

        self.assertEqual(set(result.keys()), {"generated_at", "lanes"})
        self.assertEqual(result["generated_at"], FIXED_NOW_ISO)
        self.assertEqual(set(result["lanes"].keys()), {"eng", "ted", "free", "research"})

        eng = result["lanes"]["eng"]
        self.assertEqual(
            set(eng.keys()),
            {"state", "active_workers", "free_slots", "open_prs", "runway_count", "reason"},
        )
        self.assertEqual(eng["state"], "IDLE")
        self.assertEqual(eng["active_workers"], 0)
        self.assertEqual(eng["free_slots"], 2)
        self.assertEqual(eng["open_prs"], 0)
        self.assertEqual(eng["runway_count"], 0)
        self.assertIsInstance(eng["reason"], str)
        self.assertTrue(len(eng["reason"]) > 0)

        ted = result["lanes"]["ted"]
        self.assertEqual(set(ted.keys()), {"state", "pending_count", "reason"})
        self.assertEqual(ted["state"], "CLEAR")
        self.assertEqual(ted["pending_count"], 0)

        for lane_name in ("free", "research"):
            lane = result["lanes"][lane_name]
            self.assertEqual(set(lane.keys()), {"state", "active_count", "reason"})
            self.assertEqual(lane["state"], "IDLE")
            self.assertEqual(lane["active_count"], 0)

    def test_none_inputs_handled_gracefully(self) -> None:
        result = derive_lane_states(None, None, None, None, max_concurrent=3, now=FIXED_NOW_ISO)
        self.assertEqual(result["generated_at"], FIXED_NOW_ISO)
        self.assertEqual(result["lanes"]["eng"]["state"], "IDLE")
        self.assertEqual(result["lanes"]["eng"]["free_slots"], 3)
        self.assertEqual(result["lanes"]["ted"]["state"], "CLEAR")
        self.assertEqual(result["lanes"]["free"]["state"], "IDLE")
        self.assertEqual(result["lanes"]["research"]["state"], "IDLE")

    def test_default_generated_at_is_valid_iso8601_utc(self) -> None:
        result = derive_lane_states({}, [], {}, {})
        ts = result["generated_at"]
        self.assertTrue(ts.endswith("Z"))
        parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        self.assertIsNotNone(parsed.tzinfo)

    def test_invalid_max_concurrent_raises_value_error(self) -> None:
        with self.assertRaises(ValueError):
            derive_lane_states({}, [], {}, {}, max_concurrent=-1)
        with self.assertRaises(ValueError):
            derive_lane_states({}, [], {}, {}, max_concurrent=True)  # type: ignore[arg-type]


class TestEngLaneStateMachine(unittest.TestCase):
    """Test all engineering lane states, transitions, and precedence rules."""

    def test_eng_idle_when_only_closed_cards_exist(self) -> None:
        cards = {
            "todo1": {"lane": "eng", "status": "done"},
            "todo2": {"lane": "eng", "status": "merged"},
            "todo3": {"lane": "eng", "status": "archived"},
        }
        result = derive_lane_states(cards, [], {"gemini_weekly_remaining_pct": 80}, {}, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "IDLE")
        self.assertEqual(eng["active_workers"], 0)
        self.assertEqual(eng["runway_count"], 0)
        self.assertEqual(eng["free_slots"], 2)

    def test_eng_dispatching_when_free_slots_and_eligible_card_exist(self) -> None:
        cards = {
            "todo534": {"lane": "eng", "status": "open"},
            "todo535": {"lane": "eng", "status": "blocked"},
        }
        heartbeats = {
            "worker-1": {"lane": "eng", "card_id": "todo533", "status": "running"},
        }
        result = derive_lane_states(
            cards, [], {"gemini_weekly_remaining_pct": 75}, heartbeats, max_concurrent=2, now=FIXED_NOW
        )
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "DISPATCHING")
        self.assertEqual(eng["active_workers"], 1)
        self.assertEqual(eng["free_slots"], 1)
        self.assertEqual(eng["runway_count"], 2)
        self.assertEqual(eng["open_prs"], 0)

    def test_eng_saturated_when_active_workers_reach_max_concurrent(self) -> None:
        cards = {
            "todo534": {"lane": "eng", "status": "in_progress"},
            "todo535": {"lane": "eng", "status": "open"},
        }
        heartbeats = {
            "w1": {"lane": "eng", "card_id": "todo534", "alive": True},
            "w2": {"lane": "eng", "card_id": "todo536", "alive": True},
        }
        result = derive_lane_states(
            cards, [], {"gemini_weekly_remaining_pct": 90}, heartbeats, max_concurrent=2, now=FIXED_NOW
        )
        eng = result["lanes"]["eng"]
        # w1 + todo534 deduplicated to 1; plus w2 => 2 active workers
        self.assertEqual(eng["state"], "SATURATED")
        self.assertEqual(eng["active_workers"], 2)
        self.assertEqual(eng["free_slots"], 0)
        self.assertEqual(eng["runway_count"], 1)

    def test_eng_saturated_when_active_workers_exceed_max_concurrent(self) -> None:
        heartbeats = [
            {"worker_id": "w1", "lane": "eng", "status": "running"},
            {"worker_id": "w2", "lane": "eng", "status": "running"},
            {"worker_id": "w3", "lane": "eng", "status": "running"},
        ]
        result = derive_lane_states({}, [], 50, heartbeats, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "SATURATED")
        self.assertEqual(eng["active_workers"], 3)
        self.assertEqual(eng["free_slots"], 0)

    def test_eng_blocked_when_all_runway_candidates_blocked_or_conflicting(self) -> None:
        cards = {
            "c1": {"lane": "eng", "status": "blocked"},
            "c2": {"lane": "eng", "status": "open", "blocked": True},
            "c3": {"lane": "eng", "status": "open", "conflicting": True},
            "c4": {"lane": "eng", "status": "open", "blocked_by": ["external-ticket"]},
            "c5": {"lane": "eng", "status": "open", "eligible": False},
        }
        result = derive_lane_states(cards, [], 80, {}, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "BLOCKED")
        self.assertEqual(eng["runway_count"], 5)
        self.assertEqual(eng["free_slots"], 2)

    def test_eng_blocked_by_active_worker_file_lock_conflict(self) -> None:
        cards = {
            "active-card": {
                "lane": "eng",
                "status": "in_progress",
                "files": ["src/workers/calcWorker.js"],
            },
            "candidate": {
                "lane": "eng",
                "status": "open",
                "files": ["src/workers/calcWorker.js"],
            },
        }
        result = derive_lane_states(cards, [], 80, {}, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "BLOCKED")
        self.assertEqual(eng["active_workers"], 1)
        self.assertEqual(eng["free_slots"], 1)
        self.assertEqual(eng["runway_count"], 1)

    def test_eng_dependency_resolved_when_blocker_card_is_done(self) -> None:
        cards = {
            "dep-1": {"lane": "eng", "status": "done"},
            "todo534": {"lane": "eng", "status": "open", "blocked_by": ["dep-1"]},
        }
        result = derive_lane_states(cards, [], 80, {}, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "DISPATCHING")
        self.assertEqual(eng["runway_count"], 1)

    def test_eng_dependency_blocks_when_blocker_card_still_open(self) -> None:
        cards = {
            "dep-1": {"lane": "eng", "status": "in_progress"},
            "todo534": {"lane": "eng", "status": "open", "depends_on": ["dep-1"]},
        }
        result = derive_lane_states(cards, [], 80, {}, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "BLOCKED")
        self.assertEqual(eng["active_workers"], 1)
        self.assertEqual(eng["runway_count"], 1)

    def test_eng_draining_when_open_unmerged_prs_exist(self) -> None:
        cards = {"todo534": {"lane": "eng", "status": "open"}}
        prs = [
            {"number": 340, "state": "open", "merged": False},
            {"number": 339, "state": "closed", "merged": True},
            {"number": 341, "state": "open", "draft": True},
            {"number": 342, "state": "open", "requires_verification": False, "requires_merge_gate": False},
        ]
        result = derive_lane_states(cards, prs, 90, {}, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "DRAINING")
        self.assertEqual(eng["open_prs"], 1)
        self.assertIn("PR", eng["reason"])

    def test_eng_draining_takes_precedence_over_throttled_and_saturated(self) -> None:
        cards = {"todo534": {"lane": "eng", "status": "open"}}
        prs = [{"number": 340, "state": "open"}, {"number": 341, "state": "open"}]
        heartbeats = {
            "w1": {"lane": "eng", "status": "running"},
            "w2": {"lane": "eng", "status": "running"},
        }
        result = derive_lane_states(cards, prs, {"gemini_weekly_remaining_pct": 2.0}, heartbeats, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "DRAINING")
        self.assertEqual(eng["open_prs"], 2)
        # HOLD quota still caps free_slots to 0
        self.assertEqual(eng["free_slots"], 0)

    def test_eng_idle_when_no_queued_cards_and_one_active_worker_below_cap(self) -> None:
        heartbeats = {"w1": {"lane": "eng", "status": "running"}}
        result = derive_lane_states({}, [], 80, heartbeats, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "IDLE")
        self.assertEqual(eng["active_workers"], 1)
        self.assertEqual(eng["free_slots"], 1)
        self.assertEqual(eng["runway_count"], 0)

    def test_stale_heartbeat_does_not_count_as_active_worker(self) -> None:
        cards = {
            "todo534": {"lane": "eng", "status": "in_progress"},
            "todo535": {"lane": "eng", "status": "open"},
        }
        heartbeats = {
            "w1": {
                "lane": "eng",
                "card_id": "todo534",
                "last_seen": "2026-12-02T09:00:00Z",
                "ttl_seconds": 300,
            },
            "w2": {"lane": "eng", "status": "dead"},
            "w3": {"lane": "eng", "alive": False},
        }
        result = derive_lane_states(cards, [], 80, heartbeats, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["active_workers"], 0)
        self.assertEqual(eng["free_slots"], 2)
        self.assertEqual(eng["state"], "DISPATCHING")


class TestQuotaThrottling(unittest.TestCase):
    """Test Gemini weekly quota thresholds, caps, HOLD behavior, and input formats."""

    def test_above_15_pct_not_throttled(self) -> None:
        cards = {"c1": {"lane": "eng", "status": "open"}}
        result = derive_lane_states(
            cards, [], {"gemini_weekly_remaining_pct": 15.01}, {}, max_concurrent=2, now=FIXED_NOW
        )
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "DISPATCHING")
        self.assertEqual(eng["free_slots"], 2)

    def test_at_15_pct_throttled_and_capped_at_one(self) -> None:
        cards = {"c1": {"lane": "eng", "status": "open"}}
        result = derive_lane_states(
            cards, [], {"gemini_weekly_remaining_pct": GEMINI_THROTTLE_CAP_PCT}, {}, max_concurrent=3, now=FIXED_NOW
        )
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "THROTTLED")
        self.assertEqual(eng["free_slots"], 1)
        self.assertIn("capped at 1", eng["reason"])

    def test_between_3_and_15_pct_with_one_active_worker_leaves_zero_free_slots(self) -> None:
        heartbeats = {"w1": {"lane": "eng", "status": "running"}}
        result = derive_lane_states({}, [], 3.01, heartbeats, max_concurrent=2, now=FIXED_NOW)
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "THROTTLED")
        self.assertEqual(eng["active_workers"], 1)
        self.assertEqual(eng["free_slots"], 0)

    def test_at_3_pct_triggers_hold_with_zero_free_slots(self) -> None:
        cards = {"c1": {"lane": "eng", "status": "open"}}
        result = derive_lane_states(
            cards, [], {"gemini_weekly_remaining_pct": GEMINI_THROTTLE_HOLD_PCT}, {}, max_concurrent=2, now=FIXED_NOW
        )
        eng = result["lanes"]["eng"]
        self.assertEqual(eng["state"], "THROTTLED")
        self.assertEqual(eng["free_slots"], 0)
        self.assertIn("HOLD", eng["reason"])

    def test_zero_and_negative_quota_trigger_hold(self) -> None:
        for val in (0, 0.0, -5.0):
            with self.subTest(quota=val):
                result = derive_lane_states({}, [], val, {}, max_concurrent=2, now=FIXED_NOW)
                eng = result["lanes"]["eng"]
                self.assertEqual(eng["state"], "THROTTLED")
                self.assertEqual(eng["free_slots"], 0)
                self.assertIn("HOLD", eng["reason"])

    def test_alternative_quota_shapes(self) -> None:
        cases = [
            ({"gemini": {"weekly_remaining_pct": 12}}, "THROTTLED", 1),
            ({"gemini_weekly": {"remaining_pct": 2.5}}, "THROTTLED", 0),
            ({"gemini_weekly_used_pct": 85.0}, "THROTTLED", 1),
            ({"used_pct": 97.5}, "THROTTLED", 0),
            ({"remaining": 10, "limit": 100}, "THROTTLED", 1),
            ({"used": 98, "limit": 100}, "THROTTLED", 0),
            ({"remaining": 0, "limit": 0}, "THROTTLED", 0),
            ({"gemini_weekly_remaining_ratio": 0.14}, "THROTTLED", 1),
            ({"gemini_weekly_remaining_ratio": 0.50}, "IDLE", 2),
        ]
        for quota_obj, expected_state, expected_slots in cases:
            with self.subTest(quota=quota_obj):
                result = derive_lane_states({}, [], quota_obj, {}, max_concurrent=2, now=FIXED_NOW)
                eng = result["lanes"]["eng"]
                self.assertEqual(eng["state"], expected_state)
                self.assertEqual(eng["free_slots"], expected_slots)


class TestTedFreeResearchLanes(unittest.TestCase):
    """Test ted, free, and research lane derivations."""

    def test_ted_state_boundaries(self) -> None:
        def make_ted_cards(n_open: int, n_done: int = 2) -> dict[str, dict[str, str]]:
            items: dict[str, dict[str, str]] = {}
            for i in range(n_open):
                items[f"ted-open-{i}"] = {"lane": "ted", "status": "pending"}
            for j in range(n_done):
                items[f"ted-done-{j}"] = {"lane": "ted", "status": "done"}
            return items

        self.assertEqual(TED_SATURATED_THRESHOLD, 3)

        # 0 pending -> CLEAR
        res0 = derive_lane_states(make_ted_cards(0), [], None, {}, now=FIXED_NOW)
        self.assertEqual(res0["lanes"]["ted"]["state"], "CLEAR")
        self.assertEqual(res0["lanes"]["ted"]["pending_count"], 0)

        # 1..3 pending -> AWAITING_INPUT
        for count in (1, 2, 3):
            with self.subTest(pending=count):
                res = derive_lane_states(make_ted_cards(count), [], None, {}, now=FIXED_NOW)
                self.assertEqual(res["lanes"]["ted"]["state"], "AWAITING_INPUT")
                self.assertEqual(res["lanes"]["ted"]["pending_count"], count)

        # > 3 pending -> SATURATED (requires batch flight deck)
        for count in (4, 7):
            with self.subTest(pending=count):
                res = derive_lane_states(make_ted_cards(count), [], None, {}, now=FIXED_NOW)
                self.assertEqual(res["lanes"]["ted"]["state"], "SATURATED")
                self.assertEqual(res["lanes"]["ted"]["pending_count"], count)
                self.assertIn("batch flight deck", res["lanes"]["ted"]["reason"].lower())

    def test_ted_lane_inferred_from_title_prefix(self) -> None:
        cards = {
            "t1": {"title": "[TED] Sign off pricing copy", "status": "open"},
        }
        res = derive_lane_states(cards, [], None, {}, now=FIXED_NOW)
        self.assertEqual(res["lanes"]["ted"]["state"], "AWAITING_INPUT")
        self.assertEqual(res["lanes"]["ted"]["pending_count"], 1)

    def test_free_and_research_idle_vs_in_flight(self) -> None:
        # Queued (not active) cards keep free/research IDLE
        queued_cards = {
            "f1": {"lane": "free", "status": "todo"},
            "r1": {"lane": "research", "status": "open"},
        }
        res_idle = derive_lane_states(queued_cards, [], None, {}, now=FIXED_NOW)
        self.assertEqual(res_idle["lanes"]["free"]["state"], "IDLE")
        self.assertEqual(res_idle["lanes"]["free"]["active_count"], 0)
        self.assertEqual(res_idle["lanes"]["research"]["state"], "IDLE")
        self.assertEqual(res_idle["lanes"]["research"]["active_count"], 0)

        # Active via card + heartbeat deduplicated, plus an extra heartbeat
        active_cards = {
            "f1": {"lane": "free", "status": "in_progress"},
            "r1": {"lane": "research", "status": "in_flight"},
        }
        heartbeats = {
            "hb-free-1": {"lane": "free", "card_id": "f1", "status": "running"},
            "hb-free-2": {"lane": "free", "status": "running"},
            "hb-res-1": {"lane": "research", "card_id": "r1", "status": "active"},
            "hb-res-dead": {"lane": "research", "status": "stopped"},
        }
        res_active = derive_lane_states(active_cards, [], None, heartbeats, now=FIXED_NOW)
        self.assertEqual(res_active["lanes"]["free"]["state"], "IN_FLIGHT")
        self.assertEqual(res_active["lanes"]["free"]["active_count"], 2)
        self.assertEqual(res_active["lanes"]["research"]["state"], "IN_FLIGHT")
        self.assertEqual(res_active["lanes"]["research"]["active_count"], 1)


class TestPureFunctionalInvariants(unittest.TestCase):
    """Verify purity, determinism, non-mutation, and stdlib-only invariants."""

    def test_inputs_are_never_mutated_and_output_is_deterministic(self) -> None:
        cards = {
            "todo534": {"lane": "eng", "status": "open", "files": ["a.py"]},
            "todo535": {"lane": "eng", "status": "in_progress", "files": ["b.py"]},
            "ted1": {"lane": "ted", "status": "pending"},
            "res1": {"lane": "research", "status": "in_flight"},
        }
        prs = [{"number": 401, "state": "open", "merged": False}]
        quota = {"gemini": {"weekly_remaining_pct": 12.5}}
        heartbeats = {
            "w1": {"lane": "eng", "card_id": "todo535", "alive": True},
            "w2": {"lane": "free", "status": "running"},
        }

        cards_before = copy.deepcopy(cards)
        prs_before = copy.deepcopy(prs)
        quota_before = copy.deepcopy(quota)
        heartbeats_before = copy.deepcopy(heartbeats)

        first = derive_lane_states(cards, prs, quota, heartbeats, max_concurrent=2, now=FIXED_NOW)
        second = derive_lane_states(cards, prs, quota, heartbeats, max_concurrent=2, now=FIXED_NOW)

        self.assertEqual(first, second)
        self.assertEqual(cards, cards_before)
        self.assertEqual(prs, prs_before)
        self.assertEqual(quota, quota_before)
        self.assertEqual(heartbeats, heartbeats_before)

    def test_module_imports_only_python_stdlib(self) -> None:
        module_path = _REPO_ROOT / "hermes_tooling" / "lane_state.py"
        tree = ast.parse(module_path.read_text(encoding="utf-8"))
        stdlib_names = set(sys.stdlib_module_names)

        imported_roots: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imported_roots.add(alias.name.split(".")[0])
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported_roots.add(node.module.split(".")[0])

        non_stdlib = imported_roots - stdlib_names
        self.assertEqual(non_stdlib, set(), f"Non-stdlib imports found: {non_stdlib}")


class TestSaveLaneStateAtomicWriter(unittest.TestCase):
    """Test atomic JSON persistence in save_lane_state."""

    def test_atomic_write_roundtrip_and_parent_creation(self) -> None:
        state = derive_lane_states(
            cards={"t1": {"lane": "ted", "title": "審核方案", "status": "pending"}},
            prs=[],
            quota={"gemini_weekly_remaining_pct": 42.0},
            heartbeats={},
            now=FIXED_NOW,
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            target = Path(tmpdir) / "nested" / "state" / "lane-state.json"
            written_path = save_lane_state(state, target)

            self.assertEqual(Path(written_path), target.resolve())
            self.assertTrue(target.exists())

            loaded = json.loads(target.read_text(encoding="utf-8"))
            self.assertEqual(loaded, state)

            # Ensure no stray temp files remain
            leftovers = [p.name for p in target.parent.iterdir() if p.name.endswith(".tmp")]
            self.assertEqual(leftovers, [])

    def test_atomic_overwrite_replaces_existing_and_preserves_on_error(self) -> None:
        initial_state = derive_lane_states({}, [], 80, {}, now=FIXED_NOW)
        updated_state = derive_lane_states(
            {"c1": {"lane": "eng", "status": "open"}}, [], 80, {}, now=FIXED_NOW
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            target = Path(tmpdir) / "lane-state.json"
            save_lane_state(initial_state, target)
            save_lane_state(updated_state, target)
            self.assertEqual(json.loads(target.read_text(encoding="utf-8")), updated_state)

            # Attempting to write a non-serializable payload must fail without corrupting target
            bad_state = {"generated_at": FIXED_NOW_ISO, "bad": {1, 2, 3}}
            with self.assertRaises(TypeError):
                save_lane_state(bad_state, target)

            # Existing target file must remain intact and no temp files leaked
            self.assertEqual(json.loads(target.read_text(encoding="utf-8")), updated_state)
            leftovers = [p.name for p in target.parent.iterdir() if p.name.endswith(".tmp")]
            self.assertEqual(leftovers, [])


if __name__ == "__main__":
    unittest.main()
