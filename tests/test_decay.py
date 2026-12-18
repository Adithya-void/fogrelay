"""Unit tests for exponential decay, vote weighting, and conflict detection."""

from __future__ import annotations

import sys
from pathlib import Path

DECAY_DIR = Path(__file__).resolve().parents[1] / "backend" / "decay"
if str(DECAY_DIR) not in sys.path:
    sys.path.insert(0, str(DECAY_DIR))

from app import compute_report_weight, reconcile_cell_reports  # noqa: E402


def test_fresh_clear_outweighs_stale_dense_fog() -> None:
    now = 1_766_000_000
    reports = [
        {
            "fog_score": 88,
            "bucket": "DENSE_FOG",
            "epoch": now - 75 * 60,  # 3 half-lives old -> weight 0.125
            "votes_confirm": 0,
            "votes_clear": 0,
        },
        {
            "fog_score": 10,
            "bucket": "CLEAR",
            "epoch": now - 2 * 60,  # very fresh -> weight ~0.946
            "votes_confirm": 0,
            "votes_clear": 0,
        },
    ]

    summary = reconcile_cell_reports(reports, now_epoch=now, half_life_minutes=25.0)
    assert summary["bucket"] == "CLEAR"
    assert summary["fog_score"] < 25


def test_confirm_votes_slow_decay_relative_to_unvoted() -> None:
    now = 1_766_000_000
    age_min = 35.0
    w_unvoted = compute_report_weight(age_min, votes_confirm=0, votes_clear=0)
    w_confirmed = compute_report_weight(age_min, votes_confirm=3, votes_clear=0)
    assert w_confirmed > w_unvoted * 1.8

    unvoted_summary = reconcile_cell_reports(
        [{"fog_score": 80, "epoch": now - 35 * 60, "votes_confirm": 0, "votes_clear": 0}],
        now_epoch=now,
    )
    confirmed_summary = reconcile_cell_reports(
        [{"fog_score": 80, "epoch": now - 35 * 60, "votes_confirm": 3, "votes_clear": 0}],
        now_epoch=now,
    )
    assert confirmed_summary["confidence"] > unvoted_summary["confidence"]


def test_conflicting_recent_reports_lower_confidence_and_set_conflict_flag() -> None:
    now = 1_766_000_000
    agreeing = [
        {"fog_score": 82, "epoch": now - 3 * 60, "votes_confirm": 0, "votes_clear": 0},
        {"fog_score": 78, "epoch": now - 5 * 60, "votes_confirm": 0, "votes_clear": 0},
    ]
    conflicting = [
        {"fog_score": 85, "epoch": now - 3 * 60, "votes_confirm": 0, "votes_clear": 0},
        {"fog_score": 12, "epoch": now - 5 * 60, "votes_confirm": 0, "votes_clear": 0},
    ]

    agree_summary = reconcile_cell_reports(agreeing, now_epoch=now)
    conflict_summary = reconcile_cell_reports(conflicting, now_epoch=now)

    assert agree_summary["conflict_flag"] is False
    assert conflict_summary["conflict_flag"] is True
    assert conflict_summary["confidence"] < agree_summary["confidence"]
