"""API Gateway Lambda handler for geospatial corridor queries and driver votes."""

from __future__ import annotations

import json
import math
import os
import time
from decimal import Decimal
from typing import Any, Dict, Iterable, List, Tuple

import boto3
from boto3.dynamodb.conditions import Key
from botocore.config import Config

_BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"
_DECODE_MAP = {ch: idx for idx, ch in enumerate(_BASE32)}

_ADVISORY_SPEEDS = {
    "CLEAR": "Normal",
    "HAZE": "60 km/h",
    "MODERATE": "40 km/h",
    "DENSE_FOG": "25 km/h max",
}
_SEED_REPORT_IDS = {"09c9eeacad", "0d05939c05", "3153552750"}

_ddb_resource = None
_s3_client = None


def _get_table():
    global _ddb_resource
    if _ddb_resource is None:
        _ddb_resource = boto3.resource("dynamodb")
    return _ddb_resource.Table(os.environ["REPORTS_TABLE"])


def _get_s3():
    global _s3_client
    if _s3_client is None:
        region = os.environ.get(
            "AWS_REGION", os.environ.get("AWS_DEFAULT_REGION", "ap-south-1")
        )
        _s3_client = boto3.client(
            "s3",
            region_name=region,
            endpoint_url=f"https://s3.{region}.amazonaws.com",
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "virtual"},
            ),
        )
    return _s3_client


def encode_geohash(lat: float, lon: float, precision: int = 6) -> str:
    """Encode (lat, lon) into a base32 geohash of given precision."""
    lat_min, lat_max = -90.0, 90.0
    lon_min, lon_max = -180.0, 180.0
    bits = (16, 8, 4, 2, 1)
    even = True
    geohash = []
    ch = 0
    bit_idx = 0

    while len(geohash) < precision:
        if even:
            mid = (lon_min + lon_max) / 2.0
            if lon >= mid:
                ch |= bits[bit_idx]
                lon_min = mid
            else:
                lon_max = mid
        else:
            mid = (lat_min + lat_max) / 2.0
            if lat >= mid:
                ch |= bits[bit_idx]
                lat_min = mid
            else:
                lat_max = mid
        even = not even
        if bit_idx < 4:
            bit_idx += 1
        else:
            geohash.append(_BASE32[ch])
            ch = 0
            bit_idx = 0

    return "".join(geohash)


def decode_geohash_bbox(
    geohash: str,
) -> Tuple[float, float, float, float]:
    """Return (lat_center, lon_center, lat_err, lon_err) for a geohash."""
    lat_min, lat_max = -90.0, 90.0
    lon_min, lon_max = -180.0, 180.0
    even = True
    for ch in geohash.lower():
        bits = _DECODE_MAP[ch]
        for mask in (16, 8, 4, 2, 1):
            if even:
                mid = (lon_min + lon_max) / 2.0
                if bits & mask:
                    lon_min = mid
                else:
                    lon_max = mid
            else:
                mid = (lat_min + lat_max) / 2.0
                if bits & mask:
                    lat_min = mid
                else:
                    lat_max = mid
            even = not even
    return (
        (lat_min + lat_max) / 2.0,
        (lon_min + lon_max) / 2.0,
        (lat_max - lat_min) / 2.0,
        (lon_max - lon_min) / 2.0,
    )


def geohash_bounds(geohash: str) -> List[float]:
    """Return [south, west, north, east] bounds for Leaflet rectangle overlay."""
    c_lat, c_lon, lat_err, lon_err = decode_geohash_bbox(geohash)
    return [
        round(c_lat - lat_err, 6),
        round(c_lon - lon_err, 6),
        round(c_lat + lat_err, 6),
        round(c_lon + lon_err, 6),
    ]


def get_geohash_with_neighbors(lat: float, lon: float, precision: int = 6) -> List[str]:
    """Return center precision-6 geohash plus all 8 surrounding neighbor cells."""
    center = encode_geohash(lat, lon, precision)
    c_lat, c_lon, lat_err, lon_err = decode_geohash_bbox(center)
    d_lat = lat_err * 2.0
    d_lon = lon_err * 2.0

    cells: List[str] = []
    for lat_step in (-1, 0, 1):
        for lon_step in (-1, 0, 1):
            n_lat = max(-89.999, min(89.999, c_lat + lat_step * d_lat))
            n_lon = ((c_lon + lon_step * d_lon + 180.0) % 360.0) - 180.0
            gh = encode_geohash(n_lat, n_lon, precision)
            if gh not in cells:
                cells.append(gh)
    return cells


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in kilometers between two GPS coordinates."""
    r = 6371.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return round(2.0 * r * math.asin(min(1.0, math.sqrt(a))), 2)


def _classify(fog_score: int) -> str:
    if fog_score < 25:
        return "CLEAR"
    if fog_score < 50:
        return "HAZE"
    if fog_score < 75:
        return "MODERATE"
    return "DENSE_FOG"


def _estimate_vis_from_td(td: float) -> int:
    t_eff = max(0.06, min(0.98, 1.0 - td))
    beta = max(0.22, -math.log(t_eff))
    return int(round(max(50.0, min(1500.0, 270.0 / beta))))


def _enrich_report_metrics(item: Dict[str, Any]) -> Dict[str, Any]:
    td = float(item.get("transmission_deficit", 0.0))
    lap_var = float(item.get("laplacian_var", 0.0))
    rms = float(item.get("rms_contrast", 0.0))

    if "transmission_pct" not in item:
        item["transmission_pct"] = int(round(max(0.0, min(100.0, td * 100.0))))
    if "contrast_loss_pct" not in item:
        item["contrast_loss_pct"] = int(round(max(0.0, min(1.0, 1.0 - rms / 45.0)) * 100.0))
    if "blur_loss_pct" not in item:
        blur = max(0.0, min(1.0, 1.0 - (math.log1p(max(0.0, lap_var)) / math.log1p(300.0))))
        item["blur_loss_pct"] = int(round(blur * 100.0))
    if "visibility_meters_est" not in item:
        item["visibility_meters_est"] = _estimate_vis_from_td(td)
    if "visibility_basis" not in item:
        item["visibility_basis"] = "DCP_ESTIMATE"
    if "advisory_speed_kmh" not in item:
        item["advisory_speed_kmh"] = _ADVISORY_SPEEDS.get(str(item.get("bucket", "CLEAR")), "Normal")
    if "glare_warning" not in item:
        item["glare_warning"] = False
    if "warnings" not in item:
        warns = []
        if item.get("low_light"):
            warns.append("LOW_LIGHT_ESTIMATE")
        item["warnings"] = warns

    if "source" not in item:
        rid = str(item.get("report_id", ""))
        item["source"] = "synthetic_seed" if rid in _SEED_REPORT_IDS else "file_upload"
    return item


def _reconcile_live(
    reports: Iterable[Dict[str, Any]], now_epoch: int, half_life: float
) -> Dict[str, Any]:
    rep_list = list(reports)
    if not rep_list:
        return {
            "fog_score": 0,
            "bucket": "CLEAR",
            "confidence": 0.25,
            "conflict_flag": False,
            "conflict_reason": "",
            "report_count": 0,
            "low_light": False,
            "glare_warning": False,
        }

    weighted_sum = 0.0
    total_weight = 0.0
    max_weight = 0.0
    recent_scores: List[int] = []
    for rep in rep_list:
        rep_epoch = int(rep.get("epoch", now_epoch))
        age_min = max(0.0, (now_epoch - rep_epoch) / 60.0)
        v_confirm = int(rep.get("votes_confirm", 0))
        v_clear = int(rep.get("votes_clear", 0))
        decay = 0.5 ** (age_min / max(1.0, half_life))
        vote_mult = max(0.25, 1.0 + 0.35 * v_confirm - 0.30 * v_clear)
        w = decay * vote_mult
        score = float(rep.get("fog_score", 0))
        if v_clear > v_confirm:
            score = score * max(0.3, 1.0 - 0.15 * (v_clear - v_confirm))
        weighted_sum += score * w
        total_weight += w
        if w > max_weight:
            max_weight = w
        if age_min <= half_life * 2.0:
            recent_scores.append(int(round(score)))

    avg_score = int(round(weighted_sum / total_weight)) if total_weight > 0 else 0
    avg_score = max(0, min(100, avg_score))
    conflict = False
    reason = ""
    if len(recent_scores) >= 2:
        if any(s < 50 for s in recent_scores) and any(s >= 50 for s in recent_scores):
            if max(recent_scores) - min(recent_scores) >= 35:
                conflict = True
                reason = "Conflicting recent CLEAR and FOG reports in cell"

    conf = min(1.0, max_weight * 0.75 + min(0.25, total_weight * 0.15))
    if conflict:
        conf *= 0.55
    latest = max(rep_list, key=lambda r: int(r.get("epoch", 0)))
    return {
        "fog_score": avg_score,
        "bucket": _classify(avg_score),
        "confidence": round(max(0.25, min(1.0, conf)), 3),
        "conflict_flag": conflict,
        "conflict_reason": reason,
        "report_count": len(rep_list),
        "low_light": bool(latest.get("low_light", False)),
        "glare_warning": bool(latest.get("glare_warning", False)),
    }


def _to_json_safe(obj: Any) -> Any:
    if isinstance(obj, Decimal):
        return int(obj) if obj == obj.to_integral_value() else float(obj)
    if isinstance(obj, list):
        return [_to_json_safe(v) for v in obj]
    if isinstance(obj, dict):
        return {k: _to_json_safe(v) for k, v in obj.items()}
    return obj


def _presign_get(bucket: str, key: str) -> str:
    if not bucket or not key:
        return ""
    return _get_s3().generate_presigned_url(
        ClientMethod="get_object",
        Params={"Bucket": bucket, "Key": key},
        ExpiresIn=900,
    )


def _cors_headers() -> Dict[str, str]:
    origin = os.environ.get("ALLOWED_ORIGIN", "*")
    return {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "content-type,authorization",
    }


def _response(status: int, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "statusCode": status,
        "headers": _cors_headers(),
        "body": json.dumps(_to_json_safe(payload)),
    }


def _handle_get_corridors(event: Dict[str, Any]) -> Dict[str, Any]:
    table = _get_table()
    bucket = os.environ.get("IMAGES_BUCKET", "")
    half_life = float(os.environ.get("HALF_LIFE_MINUTES", "25"))
    params = event.get("queryStringParameters") or {}
    now_epoch = int(params.get("now") or time.time())
    include_all = str(params.get("include_all", "")).lower() in {"1", "true", "yes"}

    queried_cells: List[str] = []
    neighbor_bboxes: List[Dict[str, Any]] = []
    user_lat: float | None = None
    user_lon: float | None = None
    cell_reports: Dict[str, List[Dict[str, Any]]] = {}

    if "lat" in params and "lon" in params:
        try:
            user_lat = float(params["lat"])
            user_lon = float(params["lon"])
        except ValueError:
            return _response(400, {"error": "Invalid lat/lon query parameters."})
        center_gh = encode_geohash(user_lat, user_lon, 6)
        queried_cells = get_geohash_with_neighbors(user_lat, user_lon, 6)
        neighbor_bboxes = [
            {
                "geohash6": gh,
                "bbox": geohash_bounds(gh),
                "is_center": gh == center_gh,
            }
            for gh in queried_cells
        ]
        if not include_all:
            for gh in queried_cells:
                pk = f"CELL#{gh}"
                res = table.query(
                    KeyConditionExpression=Key("PK").eq(pk)
                    & Key("SK").begins_with("REPORT#")
                )
                if res.get("Items"):
                    cell_reports[pk] = res["Items"]

    if include_all or ("lat" not in params or "lon" not in params):
        scan_kwargs: Dict[str, Any] = {}
        while True:
            page = table.scan(**scan_kwargs)
            for item in page.get("Items", []):
                if item.get("SK", "").startswith("REPORT#"):
                    cell_reports.setdefault(item["PK"], []).append(item)
            last_key = page.get("LastEvaluatedKey")
            if not last_key:
                break
            scan_kwargs["ExclusiveStartKey"] = last_key

    corridors: List[Dict[str, Any]] = []
    for pk, reports in cell_reports.items():
        reports_sorted = sorted(
            reports, key=lambda r: int(r.get("epoch", 0)), reverse=True
        )
        summary = _reconcile_live(reports_sorted, now_epoch, half_life)
        latest = _enrich_report_metrics(dict(reports_sorted[0]))
        gh6 = str(latest.get("geohash6", pk.replace("CELL#", "")))

        enriched_reports = []
        for rep in reports_sorted[:6]:
            item = _enrich_report_metrics(dict(rep))
            item["raw_url"] = _presign_get(bucket, rep.get("raw_key", ""))
            item["clahe_url"] = _presign_get(bucket, rep.get("clahe_key", ""))
            enriched_reports.append(item)

        c_lat = float(latest.get("lat", 0.0))
        c_lon = float(latest.get("lon", 0.0))
        corridor_obj: Dict[str, Any] = {
            "pk": pk,
            "geohash6": gh6,
            "cell_bbox": geohash_bounds(gh6),
            "corridor_name": latest.get("corridor_name", pk),
            "source": latest.get("source", "file_upload"),
            "lat": latest.get("lat"),
            "lon": latest.get("lon"),
            "visibility_meters_est": latest.get("visibility_meters_est"),
            "advisory_speed_kmh": _ADVISORY_SPEEDS.get(summary["bucket"], "Normal"),
            "transmission_pct": latest.get("transmission_pct"),
            "contrast_loss_pct": latest.get("contrast_loss_pct"),
            "blur_loss_pct": latest.get("blur_loss_pct"),
            **summary,
            "latest_epoch": int(latest.get("epoch", now_epoch)),
            "reports": enriched_reports,
        }
        if user_lat is not None and user_lon is not None:
            corridor_obj["distance_km"] = haversine_km(user_lat, user_lon, c_lat, c_lon)
        corridors.append(corridor_obj)

    if user_lat is not None and user_lon is not None:
        corridors.sort(key=lambda c: float(c.get("distance_km", 99999.0)))
    else:
        corridors.sort(key=lambda c: int(c.get("latest_epoch", 0)), reverse=True)

    return _response(
        200,
        {
            "queried_cells": queried_cells,
            "neighbor_bboxes": neighbor_bboxes,
            "corridors": corridors,
            "evaluated_at": now_epoch,
        },
    )


def _handle_post_vote(event: Dict[str, Any]) -> Dict[str, Any]:
    table = _get_table()
    half_life = float(os.environ.get("HALF_LIFE_MINUTES", "25"))
    try:
        raw_body = event.get("body") or "{}"
        body = json.loads(raw_body) if isinstance(raw_body, str) else raw_body
        pk = str(body["pk"])
        sk = str(body["sk"])
        vote = str(body["vote"]).lower().strip()
    except (KeyError, TypeError, ValueError):
        return _response(400, {"error": "Body must include pk, sk, and vote."})

    if vote not in {"confirm", "clear"}:
        return _response(400, {"error": "vote must be 'confirm' or 'clear'."})

    attr = "votes_confirm" if vote == "confirm" else "votes_clear"
    updated = table.update_item(
        Key={"PK": pk, "SK": sk},
        UpdateExpression=f"ADD {attr} :inc",
        ExpressionAttributeValues={":inc": 1},
        ReturnValues="ALL_NEW",
    )

    now_epoch = int(time.time())
    res = table.query(
        KeyConditionExpression=Key("PK").eq(pk) & Key("SK").begins_with("REPORT#")
    )
    reports = res.get("Items", [])
    summary = _reconcile_live(reports, now_epoch, half_life)
    if reports:
        latest = max(reports, key=lambda r: int(r.get("epoch", 0)))
        table.put_item(
            Item={
                "PK": pk,
                "SK": "META#SUMMARY",
                "geohash6": latest.get("geohash6", pk.replace("CELL#", "")),
                "lat": latest.get("lat", Decimal("0")),
                "lon": latest.get("lon", Decimal("0")),
                "corridor_name": latest.get("corridor_name", pk),
                "source": latest.get("source", "file_upload"),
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

    return _response(
        200,
        {
            "updated_report": updated.get("Attributes", {}),
            "summary": summary,
        },
    )


def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    method = (
        event.get("requestContext", {}).get("http", {}).get("method")
        or event.get("httpMethod")
        or "GET"
    ).upper()
    path = (
        event.get("rawPath")
        or event.get("path")
        or event.get("requestContext", {}).get("http", {}).get("path")
        or "/corridors"
    )

    if method == "OPTIONS":
        return _response(200, {"ok": True})
    if method == "GET" and path.endswith("/corridors"):
        return _handle_get_corridors(event)
    if method == "POST" and path.endswith("/vote"):
        return _handle_post_vote(event)
    return _response(404, {"error": f"Route not found: {method} {path}"})
