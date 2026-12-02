"""Pure, deterministic lane-level state machine & reconciler.

Derives the macro operational state of the four Hermes lanes (``eng``, ``ted``,
``free``, ``research``) strictly from input artifacts (cards, open PRs, quota
readings, and worker heartbeats).

Architectural Invariants:
- **100% Derived State**: Lane states are computed purely from artifacts and
  never manually persisted as source-of-truth state.
- **Pure & Deterministic**: ``derive_lane_states`` performs zero I/O, never
  mutates its inputs, and always produces identical lane outputs for identical
  inputs.
- **Zero External Dependencies**: Python standard library only.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
import re
import tempfile
from typing import Any, Mapping, Sequence

# Quota thresholds (percentage of Gemini weekly quota remaining)
GEMINI_THROTTLE_CAP_PCT: float = 15.0
GEMINI_THROTTLE_HOLD_PCT: float = 3.0

# Ted lane threshold (> 3 pending items requires a batch flight deck)
TED_SATURATED_THRESHOLD: int = 3

# Canonical lane names
KNOWN_LANES: frozenset[str] = frozenset({"eng", "ted", "free", "research"})

_LANE_ALIASES: dict[str, str] = {
    "eng": "eng",
    "engineering": "eng",
    "ted": "ted",
    "human": "ted",
    "free": "free",
    "research": "research",
}

_TITLE_LANE_RE = re.compile(r"^\s*\[(eng|engineering|ted|free|research)\]", re.IGNORECASE)

_CLOSED_STATUSES: frozenset[str] = frozenset(
    {
        "done",
        "completed",
        "complete",
        "closed",
        "archived",
        "cancelled",
        "canceled",
        "merged",
        "dropped",
        "retired",
    }
)

_ACTIVE_CARD_STATUSES: frozenset[str] = frozenset(
    {
        "in_progress",
        "in-progress",
        "in progress",
        "in_flight",
        "in-flight",
        "in flight",
        "active",
        "running",
        "dispatched",
        "working",
        "executing",
    }
)

_BLOCKED_CARD_STATUSES: frozenset[str] = frozenset(
    {
        "blocked",
        "on_hold",
        "on-hold",
        "hold",
        "conflicting",
        "conflict",
    }
)

_INACTIVE_HEARTBEAT_STATUSES: frozenset[str] = frozenset(
    {
        "dead",
        "stale",
        "stopped",
        "exited",
        "idle",
        "done",
        "completed",
        "failed",
        "terminated",
        "offline",
        "finished",
    }
)


def _normalize_timestamp(now: datetime | str | None) -> datetime:
    """Return a timezone-aware UTC datetime for deterministic derivation."""
    if now is None:
        return datetime.now(timezone.utc)
    if isinstance(now, datetime):
        if now.tzinfo is None:
            return now.replace(tzinfo=timezone.utc)
        return now.astimezone(timezone.utc)
    if isinstance(now, str):
        parsed = datetime.fromisoformat(now.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    raise TypeError(f"Unsupported 'now' type: {type(now).__name__}")


def _format_iso8601(dt: datetime) -> str:
    """Format a UTC datetime as ISO-8601 with trailing 'Z'."""
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _parse_iso_datetime(value: Any) -> datetime | None:
    """Best-effort parser for ISO-8601 timestamps or epoch seconds."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return datetime.fromtimestamp(float(value), tz=timezone.utc)
    if isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                return parsed.replace(tzinfo=timezone.utc)
            return parsed.astimezone(timezone.utc)
        except ValueError:
            return None
    return None


def _normalize_status(raw: Any) -> str:
    if not isinstance(raw, str):
        return "open"
    cleaned = raw.strip().lower()
    return cleaned if cleaned else "open"


def _resolve_card_lane(card: Mapping[str, Any]) -> str | None:
    """Resolve the canonical lane name for a card, or None if unrecognized."""
    raw_lane = card.get("lane")
    if isinstance(raw_lane, str):
        mapped = _LANE_ALIASES.get(raw_lane.strip().lower())
        if mapped:
            return mapped

    title = card.get("title")
    if isinstance(title, str):
        match = _TITLE_LANE_RE.match(title)
        if match:
            return _LANE_ALIASES.get(match.group(1).lower())

    tags = card.get("tags") or card.get("labels")
    if isinstance(tags, (list, tuple, set)):
        for tag in tags:
            if isinstance(tag, str):
                mapped = _LANE_ALIASES.get(tag.strip().lower())
                if mapped:
                    return mapped

    return None


def _normalize_cards(
    cards: Mapping[str, Any] | Sequence[Mapping[str, Any]] | None,
) -> dict[str, dict[str, Any]]:
    """Normalize cards input into a fresh ``{card_id: card_record}`` dictionary.

    Never mutates the caller's input structures.
    """
    normalized: dict[str, dict[str, Any]] = {}
    if not cards:
        return normalized

    if isinstance(cards, Mapping):
        # Support wrapper shape {"cards": [...] or {...}}
        if (
            len(cards) == 1
            and "cards" in cards
            and isinstance(cards["cards"], (Mapping, list, tuple))
        ):
            return _normalize_cards(cards["cards"])

        for key, value in cards.items():
            if not isinstance(value, Mapping):
                continue
            card_id = str(value.get("id") or key)
            record = dict(value)
            record["id"] = card_id
            normalized[card_id] = record
        return normalized

    if isinstance(cards, Sequence) and not isinstance(cards, (str, bytes)):
        for idx, value in enumerate(cards):
            if not isinstance(value, Mapping):
                continue
            card_id = str(value.get("id") or f"card-{idx}")
            record = dict(value)
            record["id"] = card_id
            normalized[card_id] = record
        return normalized

    return normalized


def _extract_locks(record: Mapping[str, Any]) -> set[str]:
    """Extract declared file/scope lock keys from a card or heartbeat."""
    locks: set[str] = set()
    for field in ("locks", "files", "touches", "scope_locks"):
        raw = record.get(field)
        if isinstance(raw, str) and raw.strip():
            locks.add(raw.strip())
        elif isinstance(raw, (list, tuple, set)):
            for item in raw:
                if isinstance(item, str) and item.strip():
                    locks.add(item.strip())
    return locks


def _normalize_heartbeats(
    heartbeats: Mapping[str, Any] | Sequence[Mapping[str, Any]] | None,
    cards_by_id: Mapping[str, Mapping[str, Any]],
    ref_time: datetime,
) -> list[dict[str, Any]]:
    """Normalize heartbeat artifacts into records with ``is_active`` evaluated."""
    raw_entries: list[tuple[str | None, str | None, Mapping[str, Any]]] = []

    if not heartbeats:
        return []

    if isinstance(heartbeats, Mapping):
        if (
            len(heartbeats) == 1
            and next(iter(heartbeats.keys())) in ("heartbeats", "workers")
            and isinstance(next(iter(heartbeats.values())), (Mapping, list, tuple))
        ):
            return _normalize_heartbeats(
                next(iter(heartbeats.values())), cards_by_id, ref_time
            )

        for key, value in heartbeats.items():
            key_str = str(key)
            key_lane = _LANE_ALIASES.get(key_str.strip().lower())
            if isinstance(value, Mapping):
                raw_entries.append((key_str, key_lane, value))
            elif isinstance(value, (list, tuple)):
                for idx, item in enumerate(value):
                    if isinstance(item, Mapping):
                        raw_entries.append((f"{key_str}-{idx}", key_lane, item))
    elif isinstance(heartbeats, Sequence) and not isinstance(heartbeats, (str, bytes)):
        for idx, item in enumerate(heartbeats):
            if isinstance(item, Mapping):
                raw_entries.append((f"hb-{idx}", None, item))

    result: list[dict[str, Any]] = []
    for default_id, inferred_key_lane, entry in raw_entries:
        worker_id = str(
            entry.get("worker_id")
            or entry.get("id")
            or entry.get("name")
            or default_id
            or ""
        )
        card_id_raw = entry.get("card_id") or entry.get("task_id")
        card_id = str(card_id_raw) if card_id_raw is not None and str(card_id_raw).strip() else None

        # Resolve lane: explicit -> card's lane -> key lane -> default "eng"
        lane: str | None = None
        if isinstance(entry.get("lane"), str):
            lane = _LANE_ALIASES.get(entry["lane"].strip().lower())
        if lane is None and card_id and card_id in cards_by_id:
            lane = _resolve_card_lane(cards_by_id[card_id])
        if lane is None and inferred_key_lane is not None:
            lane = inferred_key_lane
        if lane is None:
            lane = "eng"

        is_active = _is_heartbeat_active(entry, ref_time)
        result.append(
            {
                "worker_id": worker_id,
                "card_id": card_id,
                "lane": lane,
                "is_active": is_active,
                "locks": _extract_locks(entry),
            }
        )

    return result


def _is_heartbeat_active(entry: Mapping[str, Any], ref_time: datetime) -> bool:
    """Determine whether a single heartbeat record represents an active worker."""
    if entry.get("alive") is False:
        return False
    if entry.get("stale") is True:
        return False
    if entry.get("active") is False:
        return False

    raw_status = entry.get("status") if "status" in entry else entry.get("state")
    if isinstance(raw_status, str) and raw_status.strip().lower() in _INACTIVE_HEARTBEAT_STATUSES:
        return False

    expires_at = _parse_iso_datetime(entry.get("expires_at"))
    if expires_at is not None and ref_time > expires_at:
        return False

    ttl_raw = entry.get("ttl_seconds")
    if ttl_raw is None:
        ttl_raw = entry.get("stale_after_seconds")
    if isinstance(ttl_raw, (int, float)) and not isinstance(ttl_raw, bool):
        ts = _parse_iso_datetime(
            entry.get("last_seen")
            or entry.get("updated_at")
            or entry.get("timestamp")
            or entry.get("heartbeat_at")
        )
        if ts is not None and (ref_time - ts).total_seconds() > float(ttl_raw):
            return False

    return True


def _count_open_gate_prs(
    prs: Sequence[Mapping[str, Any]] | Mapping[str, Any] | None,
) -> int:
    """Count unmerged open PRs requiring verification or merge gate."""
    if not prs:
        return 0

    pr_list: list[Mapping[str, Any]] = []
    if isinstance(prs, Mapping):
        if len(prs) == 1 and next(iter(prs.keys())) in ("prs", "open", "items"):
            inner = next(iter(prs.values()))
            if isinstance(inner, (Mapping, list, tuple)):
                return _count_open_gate_prs(inner)
        for value in prs.values():
            if isinstance(value, Mapping):
                pr_list.append(value)
    elif isinstance(prs, Sequence) and not isinstance(prs, (str, bytes)):
        for item in prs:
            if isinstance(item, Mapping):
                pr_list.append(item)

    count = 0
    for pr in pr_list:
        # Ignore non-eng PRs only if explicitly tagged to another lane
        pr_lane = pr.get("lane")
        if isinstance(pr_lane, str):
            mapped_lane = _LANE_ALIASES.get(pr_lane.strip().lower())
            if mapped_lane and mapped_lane != "eng":
                continue

        # Check open / unmerged state
        raw_state = pr.get("state") if "state" in pr else pr.get("status")
        if isinstance(raw_state, str) and raw_state.strip().lower() not in ("open", "opened", ""):
            continue
        if pr.get("merged") is True or pr.get("is_merged") is True:
            continue
        if pr.get("merged_at"):
            continue
        if pr.get("draft") is True or pr.get("is_draft") is True:
            continue

        # Allow explicit opt-out when a PR does not require verification or merge gate
        req_ver = pr.get("requires_verification")
        req_gate = pr.get("requires_merge_gate")
        if req_ver is False and req_gate is False:
            continue
        if req_ver is False and req_gate is None and pr.get("needs_verification") is not True:
            continue
        if req_gate is False and req_ver is None and pr.get("needs_merge_gate") is not True:
            continue

        count += 1

    return count


def _extract_gemini_weekly_pct(
    quota: Mapping[str, Any] | float | int | None,
) -> float | None:
    """Extract Gemini weekly remaining quota percentage (0..100), or None if absent."""
    if quota is None:
        return None
    if isinstance(quota, bool):
        return None
    if isinstance(quota, (int, float)):
        return float(quota)
    if not isinstance(quota, Mapping) or not quota:
        return None

    # Direct remaining percentage keys
    for key in (
        "gemini_weekly_remaining_pct",
        "gemini_weekly_pct",
        "weekly_remaining_pct",
        "weekly_pct",
        "remaining_pct",
    ):
        val = quota.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return float(val)

    # Direct ratio keys (0.0..1.0)
    for key in ("gemini_weekly_remaining_ratio", "weekly_remaining_ratio", "remaining_ratio"):
        val = quota.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return float(val) * 100.0

    # Nested gemini_weekly / gemini structures
    for nested_key in ("gemini_weekly", "gemini", "weekly"):
        nested = quota.get(nested_key)
        if isinstance(nested, (int, float)) and not isinstance(nested, bool):
            return float(nested)
        if isinstance(nested, Mapping):
            extracted = _extract_gemini_weekly_pct(nested)
            if extracted is not None:
                return extracted

    # Used percentage keys (remaining = 100 - used)
    for key in ("gemini_weekly_used_pct", "weekly_used_pct", "used_pct"):
        val = quota.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return max(0.0, 100.0 - float(val))

    # Remaining / used with limit
    limit = quota.get("limit") if "limit" in quota else quota.get("total")
    if isinstance(limit, (int, float)) and not isinstance(limit, bool):
        limit_f = float(limit)
        if limit_f <= 0:
            return 0.0
        remaining = quota.get("remaining")
        if isinstance(remaining, (int, float)) and not isinstance(remaining, bool):
            return (float(remaining) / limit_f) * 100.0
        used = quota.get("used")
        if isinstance(used, (int, float)) and not isinstance(used, bool):
            return max(0.0, ((limit_f - float(used)) / limit_f) * 100.0)

    return None


def _is_card_blocked_or_conflicting(
    card: Mapping[str, Any],
    cards_by_id: Mapping[str, Mapping[str, Any]],
    active_locks: set[str],
) -> bool:
    """Return True if a candidate open card is blocked or conflicting."""
    status = _normalize_status(card.get("status") if "status" in card else card.get("state"))
    if status in _BLOCKED_CARD_STATUSES:
        return True

    if card.get("eligible") is False:
        return True

    # Explicit blocked flag (bool True or non-empty string/collection)
    blocked = card.get("blocked")
    if blocked:
        return True

    # Explicit conflict flags
    if card.get("conflicting") or card.get("conflict") or card.get("has_conflict"):
        return True

    # Dependencies / blocked_by references
    for dep_field in ("blocked_by", "depends_on", "dependencies"):
        deps = card.get(dep_field)
        if isinstance(deps, str) and deps.strip():
            deps = [deps.strip()]
        if isinstance(deps, (list, tuple, set)):
            for dep in deps:
                dep_id = str(dep).strip()
                if not dep_id:
                    continue
                if dep_id in cards_by_id:
                    dep_card = cards_by_id[dep_id]
                    dep_status = _normalize_status(
                        dep_card.get("status") if "status" in dep_card else dep_card.get("state")
                    )
                    if dep_status not in _CLOSED_STATUSES:
                        return True
                else:
                    # Unresolved external dependency blocks execution
                    return True

    # File/scope lock overlap with an active worker
    if active_locks:
        card_locks = _extract_locks(card)
        if card_locks and (card_locks & active_locks):
            return True

    return False


def _collect_active_workers_for_lane(
    lane: str,
    cards_by_id: Mapping[str, Mapping[str, Any]],
    heartbeats_norm: Sequence[Mapping[str, Any]],
) -> tuple[int, set[str], set[str]]:
    """Derive active worker count, active card IDs, and active locks for a lane.

    Deduplicates workers present in both ``heartbeats`` and ``cards`` (by
    ``card_id``). If a heartbeat exists for a card and is explicitly
    dead/stale, the card is not double-counted as active.
    """
    active_identities: set[str] = set()
    active_card_ids: set[str] = set()
    inactive_heartbeat_cards: set[str] = set()
    active_locks: set[str] = set()

    for hb in heartbeats_norm:
        if hb["lane"] != lane:
            continue
        card_id = hb["card_id"]
        if hb["is_active"]:
            identity = f"card:{card_id}" if card_id else f"worker:{hb['worker_id']}"
            active_identities.add(identity)
            if card_id:
                active_card_ids.add(card_id)
                if card_id in cards_by_id:
                    active_locks.update(_extract_locks(cards_by_id[card_id]))
            active_locks.update(hb["locks"])
        elif card_id:
            inactive_heartbeat_cards.add(card_id)

    for card_id, card in cards_by_id.items():
        if _resolve_card_lane(card) != lane:
            continue
        status = _normalize_status(card.get("status") if "status" in card else card.get("state"))
        if status in _ACTIVE_CARD_STATUSES:
            if card_id in inactive_heartbeat_cards and card_id not in active_card_ids:
                # Heartbeat explicitly reports this worker as stale/dead
                continue
            active_identities.add(f"card:{card_id}")
            active_card_ids.add(card_id)
            active_locks.update(_extract_locks(card))

    return len(active_identities), active_card_ids, active_locks


def _derive_eng_lane(
    cards_by_id: Mapping[str, Mapping[str, Any]],
    open_prs: int,
    gemini_weekly_pct: float | None,
    heartbeats_norm: Sequence[Mapping[str, Any]],
    max_concurrent: int,
) -> dict[str, Any]:
    active_workers, active_card_ids, active_locks = _collect_active_workers_for_lane(
        "eng", cards_by_id, heartbeats_norm
    )

    # Identify open runway cards (open/queued/blocked, not closed and not active)
    runway_cards: list[Mapping[str, Any]] = []
    for card_id, card in cards_by_id.items():
        if _resolve_card_lane(card) != "eng":
            continue
        if card_id in active_card_ids:
            continue
        status = _normalize_status(card.get("status") if "status" in card else card.get("state"))
        if status in _CLOSED_STATUSES or status in _ACTIVE_CARD_STATUSES:
            continue
        runway_cards.append(card)

    runway_count = len(runway_cards)
    eligible_count = sum(
        1
        for card in runway_cards
        if not _is_card_blocked_or_conflicting(card, cards_by_id, active_locks)
    )

    # Effective concurrency cap under quota rules
    is_hold = gemini_weekly_pct is not None and gemini_weekly_pct <= GEMINI_THROTTLE_HOLD_PCT
    is_capped = (
        gemini_weekly_pct is not None
        and not is_hold
        and gemini_weekly_pct <= GEMINI_THROTTLE_CAP_PCT
    )

    if is_hold:
        effective_cap = 0
    elif is_capped:
        effective_cap = min(max_concurrent, 1)
    else:
        effective_cap = max_concurrent

    free_slots = max(0, effective_cap - active_workers)

    # Deterministic priority cascade
    if open_prs > 0:
        state = "DRAINING"
        noun = "PR" if open_prs == 1 else "PRs"
        reason = f"{open_prs} unmerged open {noun} requiring verification or merge gate."
    elif is_hold:
        state = "THROTTLED"
        reason = (
            f"HOLD: Gemini weekly quota at {gemini_weekly_pct:.1f}% "
            f"(<= {GEMINI_THROTTLE_HOLD_PCT:.0f}%); dispatching paused."
        )
    elif is_capped:
        state = "THROTTLED"
        reason = (
            f"Gemini weekly quota at {gemini_weekly_pct:.1f}% "
            f"(<= {GEMINI_THROTTLE_CAP_PCT:.0f}%); concurrency capped at {effective_cap}."
        )
    elif active_workers >= max_concurrent:
        state = "SATURATED"
        reason = (
            f"Active engineering workers ({active_workers}) at or above "
            f"max_concurrent ({max_concurrent})."
        )
    elif free_slots > 0 and eligible_count > 0:
        state = "DISPATCHING"
        reason = (
            f"{free_slots} free slot(s) available with {eligible_count} eligible "
            f"engineering card(s) ready (runway={runway_count})."
        )
    elif runway_count > 0 and eligible_count == 0:
        state = "BLOCKED"
        reason = (
            f"All {runway_count} runway card(s) are blocked or conflicting; "
            f"0 eligible candidates."
        )
    else:
        state = "IDLE"
        if active_workers == 0:
            reason = "0 open engineering cards and 0 active workers."
        else:
            reason = (
                f"0 queued engineering cards remaining ({active_workers} active "
                f"worker(s) finishing in flight)."
            )

    return {
        "state": state,
        "active_workers": active_workers,
        "free_slots": free_slots,
        "open_prs": open_prs,
        "runway_count": runway_count,
        "reason": reason,
    }


def _derive_ted_lane(cards_by_id: Mapping[str, Mapping[str, Any]]) -> dict[str, Any]:
    pending_count = 0
    for card in cards_by_id.values():
        if _resolve_card_lane(card) != "ted":
            continue
        status = _normalize_status(card.get("status") if "status" in card else card.get("state"))
        if status in _CLOSED_STATUSES:
            continue
        pending_count += 1

    if pending_count == 0:
        state = "CLEAR"
        reason = "0 pending items awaiting Ted."
    elif pending_count <= TED_SATURATED_THRESHOLD:
        state = "AWAITING_INPUT"
        noun = "item" if pending_count == 1 else "items"
        reason = f"{pending_count} pending {noun} awaiting Ted input."
    else:
        state = "SATURATED"
        reason = (
            f"{pending_count} pending items awaiting Ted (> {TED_SATURATED_THRESHOLD}); "
            f"requires batch flight deck."
        )

    return {
        "state": state,
        "pending_count": pending_count,
        "reason": reason,
    }


def _derive_activity_lane(
    lane: str,
    cards_by_id: Mapping[str, Mapping[str, Any]],
    heartbeats_norm: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    active_count, _, _ = _collect_active_workers_for_lane(
        lane, cards_by_id, heartbeats_norm
    )

    if active_count > 0:
        state = "IN_FLIGHT"
        noun = "task" if active_count == 1 else "tasks"
        reason = f"{active_count} active {lane} {noun} in flight."
    else:
        state = "IDLE"
        reason = f"0 active {lane} tasks."

    return {
        "state": state,
        "active_count": active_count,
        "reason": reason,
    }


def derive_lane_states(
    cards: Mapping[str, Any] | Sequence[Mapping[str, Any]] | None,
    prs: Sequence[Mapping[str, Any]] | Mapping[str, Any] | None,
    quota: Mapping[str, Any] | float | int | None,
    heartbeats: Mapping[str, Any] | Sequence[Mapping[str, Any]] | None,
    max_concurrent: int = 2,
    *,
    now: datetime | str | None = None,
) -> dict[str, Any]:
    """Derive deterministic operational macro-states for all lanes.

    Args:
        cards: Mapping of card_id -> card dict (or sequence of card dicts).
        prs: Sequence or mapping of PR dicts representing repository PRs.
        quota: Quota mapping (or remaining weekly percentage number) for Gemini
            weekly quota throttling.
        heartbeats: Mapping or sequence of worker heartbeat records.
        max_concurrent: Maximum concurrent engineering workers (default 2).
        now: Optional UTC datetime or ISO-8601 string for deterministic
            ``generated_at`` timestamps and heartbeat TTL evaluation.

    Returns:
        Dictionary with ``generated_at`` (ISO-8601 UTC string) and ``lanes``
        containing derived states for ``eng``, ``ted``, ``free``, and
        ``research``.

    Raises:
        ValueError: If ``max_concurrent`` is negative or boolean.
    """
    if isinstance(max_concurrent, bool) or not isinstance(max_concurrent, int):
        raise ValueError("max_concurrent must be a non-negative integer")
    if max_concurrent < 0:
        raise ValueError("max_concurrent must be >= 0")

    ref_time = _normalize_timestamp(now)
    cards_by_id = _normalize_cards(cards)
    heartbeats_norm = _normalize_heartbeats(heartbeats, cards_by_id, ref_time)
    open_prs = _count_open_gate_prs(prs)
    gemini_weekly_pct = _extract_gemini_weekly_pct(quota)

    return {
        "generated_at": _format_iso8601(ref_time),
        "lanes": {
            "eng": _derive_eng_lane(
                cards_by_id=cards_by_id,
                open_prs=open_prs,
                gemini_weekly_pct=gemini_weekly_pct,
                heartbeats_norm=heartbeats_norm,
                max_concurrent=max_concurrent,
            ),
            "ted": _derive_ted_lane(cards_by_id=cards_by_id),
            "free": _derive_activity_lane(
                lane="free",
                cards_by_id=cards_by_id,
                heartbeats_norm=heartbeats_norm,
            ),
            "research": _derive_activity_lane(
                lane="research",
                cards_by_id=cards_by_id,
                heartbeats_norm=heartbeats_norm,
            ),
        },
    }


def save_lane_state(
    state: Mapping[str, Any],
    file_path: str | os.PathLike[str],
) -> str:
    """Atomically write derived lane state to ``file_path`` as UTF-8 JSON.

    Writes to a temporary file in the destination directory, flushes and fsyncs
    it to disk, and atomically replaces the target via ``os.replace``. Cleans
    up the temporary file if serialization or I/O fails.
    """
    target_path = os.path.abspath(os.fspath(file_path))
    parent_dir = os.path.dirname(target_path)
    if parent_dir:
        os.makedirs(parent_dir, exist_ok=True)

    payload = json.dumps(state, indent=2, ensure_ascii=False) + "\n"

    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=parent_dir,
            prefix=f".{os.path.basename(target_path)}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = tmp_file.name
            tmp_file.write(payload)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())

        os.replace(tmp_path, target_path)
        tmp_path = None
        return target_path
    finally:
        if tmp_path is not None and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
