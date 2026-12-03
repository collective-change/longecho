#!/usr/bin/env python3
"""production-watch.py - Synthetic production watchdog for Hermes cron.

Follows the Hermes monitor pattern:
- Clean run -> prints NOTHING (empty stdout = silence in chat).
- Funnel failure -> prints one concise alert line dispatched to Ted's '工作' thread (telegram:8949762543:1471).
- Recovery -> prints one line confirming recovery.

Runs the synthetic funnel check against production.
"""

from __future__ import annotations

import json
import math
import os
import re
import time
import urllib.error
import urllib.request

STATE_FILE = os.path.join(
    os.environ.get("LOCALAPPDATA", ""),
    "hermes",
    "state",
    "mipa-production-watch.json",
)

ALERT_CHANNEL = "telegram:8949762543:1471"
BASE_URL = "https://collective-change.org"


def validate_spa_html(body: str, content_type: str | None) -> tuple[bool, str]:
    if content_type and "text/html" not in content_type.lower():
        return False, f"unexpected_content_type_{content_type}"

    trimmed = (body or "").strip()
    if len(trimmed) < 64:
        return False, "empty_or_truncated_html"

    if "Firebase Hosting Setup Complete" in trimmed:
        return False, "firebase_hosting_placeholder"

    title_match = re.search(r"<title[^>]*>(.*?)</title>", trimmed, re.IGNORECASE | re.DOTALL)
    title = title_match.group(1).strip() if title_match else ""
    if not title:
        return False, "missing_html_title"
    if re.search(r"page not found|site not found", title, re.IGNORECASE):
        return False, f"error_page_title_{title}"

    if not re.search(r'id=["\']q-app["\']', trimmed, re.IGNORECASE) and "<!-- quasar:entry-point -->" not in trimmed:
        return False, "missing_q_app_root"

    return True, "ok"


def check_url(url: str, timeout: int = 15) -> tuple[bool, int, str]:
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "mipa-production-watch/2.0"},
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            if status != 200:
                return False, status, f"http_{status}"
            content_type = resp.headers.get("Content-Type") if resp.headers else None
            body = resp.read().decode("utf-8", errors="replace")
            shell_ok, shell_err = validate_spa_html(body, content_type)
            if not shell_ok:
                return False, status, shell_err
            return True, status, ""
    except urllib.error.HTTPError as e:
        return False, e.code, str(e)
    except Exception as e:
        return False, 0, str(e)


def signed_sqrt_leverage(net_benefit_npv: float, total_roi: float, direct_cost: float) -> float:
    if direct_cost <= 0:
        return 0.0
    raw = (net_benefit_npv * total_roi / direct_cost) * (1.0 if net_benefit_npv >= 0 else -1.0)
    if raw == 0:
        return 0.0
    return math.copysign(math.sqrt(abs(raw)), raw)


def evaluate_synthetic_funnel() -> tuple[bool, str]:
    # 1. Landing page (strict HTTP 200 + SPA HTML shell)
    ok, code, err = check_url(BASE_URL)
    if not ok:
        return False, f"landing_failed_status_{code}_{err}"

    # 2. Auth / registration route (strict HTTP 200 + SPA HTML shell; never accept 404)
    ok, code, err = check_url(f"{BASE_URL}/auth?tab=register")
    if not ok:
        return False, f"auth_route_failed_status_{code}_{err}"

    # 3. Model calculation sanity: signedSqrt leverage (todo242)
    try:
        pos_lev = signed_sqrt_leverage(220000.0, 4.4, 50000.0)
        neg_lev = signed_sqrt_leverage(-50000.0, -0.5, 100000.0)
        zero_lev = signed_sqrt_leverage(1000.0, 2.0, 0.0)
        if abs(pos_lev - 4.4) > 1e-9:
            return False, f"calculation_engine_invalid_pos_leverage_{pos_lev}"
        if abs(neg_lev - (-0.5)) > 1e-9:
            return False, f"calculation_engine_invalid_neg_leverage_{neg_lev}"
        if zero_lev != 0.0:
            return False, f"calculation_engine_invalid_zero_cost_leverage_{zero_lev}"
    except Exception as e:
        return False, f"calculation_engine_error_{e}"

    # 4. Public dossier route (strict HTTP 200 + SPA HTML shell)
    ok, code, err = check_url(f"{BASE_URL}/m/sample")
    if not ok:
        return False, f"dossier_route_failed_status_{code}_{err}"

    return True, "ok"


def load_state() -> dict:
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {"last_status": "ok", "last_err": ""}


def save_state(state: dict):
    try:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(state, f)
    except Exception:
        pass


def main():
    prev = load_state()
    prev_status = prev.get("last_status", "ok")

    healthy, reason = evaluate_synthetic_funnel()

    if not healthy:
        # Funnel failure: alert to Ted's '工作' thread
        save_state({"last_status": "fail", "last_err": reason, "timestamp": time.time()})
        print(f"🚨 [MIPA-PROD-ALERT] production=FAIL reason={reason} channel={ALERT_CHANNEL}")
    else:
        if prev_status == "fail":
            # State recovered
            save_state({"last_status": "ok", "last_err": "", "timestamp": time.time()})
            print("✅ [MIPA-PROD-RECOVERED] production=OK all 4 funnel steps restored")
        else:
            # Still healthy: silent output per Hermes house rule
            save_state({"last_status": "ok", "last_err": "", "timestamp": time.time()})


if __name__ == "__main__":
    main()
