"""Exponential half-life confidence decay and conflict reconciliation."""

from __future__ import annotations

import json
import os
import time
from collections import defaultdict
from decimal import Decimal
from typing import Any, Dict, Iterable, List

import boto3

_ddb_resource = None


def _get_table():
    global _ddb_resource
    if _ddb_resource is None:
        _ddb_resource = boto3.resource("dynamodb")
    return _ddb_resource.Table(os.environ["REPORTS_TABLE"])


def classify_fog_score(fog_score: int) -> str:
    """Map numeric fog_score (0-100) into severity bucket."""
    if fog_score < 25:
        return "CLEAR"
    if fog_score < 50:
        return "HAZE"
    if fog_score < 75:
        return "MODERATE"
    return "DENSE_FOG"


def compute_report_weight(
    age_minutes: float,
    votes_confirm: int = 0,
    votes_clear: int = 0,
    half_life_minutes: float = 25.0,
) -> float:
    """Exponential half-life weight adjusted by driver confirmation/clear votes."""
    safe_half_life = max(1.0, float(half_life_minutes))
    base_decay = 0.5 ** (max(0.0, float(age_minutes)) / safe_half_life)
    vote_multiplier = max(
        0.25, 1.0 + 0.35 * max(0, int(votes_confirm)) - 0.30 * max(0, int(votes_clear))
    )
    return base_decay * vote_multiplier


def reconcile_cell_reports(
    reports: Iterable[Dict[str, Any]],
    now_epoch: int,
    half_life_minutes: float = 25.0,
) -> Dict[str, Any]:
    """Aggregate cell reports using exponential decay, vote weighting, and conflict flags."""
    report_list = list(reports)
    if not report_list:
        return {
            "fog_score": 0,
            "bucket": "CLEAR",
            "confidence": 0.25,
            "conflict_flag": False,
            "conflict_reason": "",
            "report_count": 0,
            "low_light": False,
        }

    weighted_sum = 0.0
    total_weight = 0.0
    max_weight = 0.0
    recent_scores: List[int] = []

    for rep in report_list:
        rep_epoch = int(rep.get("epoch", now_epoch))
        age_min = max(0.0, (now_epoch - rep_epoch) / 60.0)
        v_confirm = int(rep.get("votes_confirm", 0))
        v_clear = int(rep.get("votes_clear", 0))
        weight = compute_report_weight(
            age_minutes=age_min,
            votes_confirm=v_confirm,
            votes_clear=v_clear,
            half_life_minutes=half_life_minutes,
        )

        score = float(rep.get("fog_score", 0))
        if v_clear > v_confirm:
            score = score * max(0.3, 1.0 - 0.15 * (v_clear - v_confirm))

        weighted_sum += score * weight
        total_weight += weight
        if weight > max_weight:
            max_weight = weight

        if age_min <= half_life_minutes * 2.0:
            recent_scores.append(int(round(score)))

    avg_score = int(round(weighted_sum / total_weight)) if total_weight > 0 else 0
    avg_score = max(0, min(100, avg_score))

    conflict_flag = False
    conflict_reason = ""
    if len(recent_scores) >= 2:
        has_clear_side = any(s < 50 for s in recent_scores)
        has_fog_side = any(s >= 50 for s in recent_scores)
        spread = max(recent_scores) - min(recent_scores)
        if has_clear_side and has_fog_side and spread >= 35:
            conflict_flag = True
            conflict_reason = "Conflicting recent CLEAR and FOG reports in cell"

    base_conf = min(1.0, max_weight * 0.75 + min(0.25, total_weight * 0.15))
    if conflict_flag:
        base_conf *= 0.55
    confidence = round(max(0.25, min(1.0, base_conf)), 3)

    latest = max(report_list, key=lambda r: int(r.get("epoch", 0)))
    return {
        "fog_score": avg_score,
        "bucket": classify_fog_score(avg_score),
        "confidence": confidence,
        "conflict_flag": conflict_flag,
        "conflict_reason": conflict_reason,
        "report_count": len(report_list),
        "low_light": bool(latest.get("low_light", False)),
    }


def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    """EventBridge Scheduler handler recalculating all active cell summaries."""
    table = _get_table()
    now_epoch = int(event.get("now_epoch") or time.time())
    half_life = float(os.environ.get("HALF_LIFE_MINUTES", "25"))

    cells: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    summaries: Dict[str, Dict[str, Any]] = {}

    scan_kwargs: Dict[str, Any] = {}
    while True:
        page = table.scan(**scan_kwargs)
        for item in page.get("Items", []):
            pk = item.get("PK", "")
            sk = item.get("SK", "")
            if sk.startswith("REPORT#"):
                cells[pk].append(item)
            elif sk == "META#SUMMARY":
                summaries[pk] = item
        last_key = page.get("LastEvaluatedKey")
        if not last_key:
            break
        scan_kwargs["ExclusiveStartKey"] = last_key

    updated = 0
    for pk, reports in cells.items():
        summary = reconcile_cell_reports(
            reports, now_epoch=now_epoch, half_life_minutes=half_life
        )
        existing = summaries.get(pk, {})
        latest = max(reports, key=lambda r: int(r.get("epoch", 0)))
        geohash6 = latest.get("geohash6", pk.replace("CELL#", ""))
        table.put_item(
            Item={
                "PK": pk,
                "SK": "META#SUMMARY",
                "geohash6": geohash6,
                "lat": existing.get("lat", latest.get("lat", Decimal("0"))),
                "lon": existing.get("lon", latest.get("lon", Decimal("0"))),
                "corridor_name": existing.get(
                    "corridor_name", latest.get("corridor_name", f"Corridor {geohash6}")
                ),
                "fog_score": summary["fog_score"],
                "bucket": summary["bucket"],
                "confidence": Decimal(str(summary["confidence"])),
                "conflict_flag": summary["conflict_flag"],
                "conflict_reason": summary["conflict_reason"],
                "report_count": summary["report_count"],
                "low_light": summary["low_light"],
                "latest_raw_key": latest.get("raw_key", ""),
                "latest_clahe_key": latest.get("clahe_key", ""),
                "updated_at": now_epoch,
            }
        )
        updated += 1

    return {
        "statusCode": 200,
        "body": json.dumps({"updated_cells": updated, "evaluated_at": now_epoch}),
    }
