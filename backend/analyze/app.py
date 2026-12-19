"""Lambda handler for S3 ObjectCreated events: score fog and write CLAHE + DynamoDB."""

from __future__ import annotations

import json
import os
import time
import urllib.parse
from decimal import Decimal
from typing import Any, Dict, List, Tuple

import boto3
from boto3.dynamodb.conditions import Key
from botocore.config import Config

from fog_metrics import analyze_image_bytes, classify_fog_score

_BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"
_DECODE_MAP = {ch: idx for idx, ch in enumerate(_BASE32)}

_s3_client = None
_ddb_resource = None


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


def _get_table():
    global _ddb_resource
    if _ddb_resource is None:
        _ddb_resource = boto3.resource("dynamodb")
    return _ddb_resource.Table(os.environ["REPORTS_TABLE"])


def decode_geohash(geohash: str) -> Tuple[float, float]:
    """Decode a geohash string into approximate (lat, lon) center coordinates."""
    lat_min, lat_max = -90.0, 90.0
    lon_min, lon_max = -180.0, 180.0
    even = True
    for ch in geohash.lower():
        bits = _DECODE_MAP.get(ch, 0)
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
    return round((lat_min + lat_max) / 2.0, 6), round((lon_min + lon_max) / 2.0, 6)


def _to_decimal(val: float) -> Decimal:
    return Decimal(str(round(float(val), 6)))


def _parse_s3_key(key: str, fallback_epoch: int) -> Tuple[str, int, str]:
    """Extract (geohash6, epoch, report_id) from raw/<geohash6>/<epoch>_<id>.<ext>."""
    parts = [p for p in key.split("/") if p]
    geohash6 = parts[1] if len(parts) >= 3 else "tdr1p4"
    filename = parts[-1] if parts else f"{fallback_epoch}_report.jpg"
    stem = filename.rsplit(".", 1)[0]
    if "_" in stem:
        epoch_part, report_id = stem.split("_", 1)
        try:
            epoch = int(epoch_part)
        except ValueError:
            epoch = fallback_epoch
    else:
        epoch = fallback_epoch
        report_id = stem or "report"
    return geohash6[:6], epoch, report_id


def _reconcile_summary(
    reports: List[Dict[str, Any]], now_epoch: int, half_life_minutes: float
) -> Dict[str, Any]:
    """Compute decayed summary and conflict flag for a cell's reports."""
    if not reports:
        return {
            "fog_score": 0,
            "bucket": "CLEAR",
            "confidence": 0.25,
            "conflict_flag": False,
            "report_count": 0,
            "low_light": False,
        }

    weighted_score_sum = 0.0
    total_weight = 0.0
    max_weight = 0.0
    recent_scores: List[int] = []

    for rep in reports:
        rep_epoch = int(rep.get("epoch", now_epoch))
        age_min = max(0.0, (now_epoch - rep_epoch) / 60.0)
        decay = 0.5 ** (age_min / max(1.0, half_life_minutes))
        v_confirm = int(rep.get("votes_confirm", 0))
        v_clear = int(rep.get("votes_clear", 0))
        vote_mult = max(0.25, 1.0 + 0.35 * v_confirm - 0.30 * v_clear)
        eff_weight = decay * vote_mult

        score = float(rep.get("fog_score", 0))
        if v_clear > v_confirm:
            score = score * max(0.3, 1.0 - 0.15 * (v_clear - v_confirm))

        weighted_score_sum += score * eff_weight
        total_weight += eff_weight
        if eff_weight > max_weight:
            max_weight = eff_weight
        if age_min <= half_life_minutes * 2.0:
            recent_scores.append(int(round(score)))

    avg_score = int(round(weighted_score_sum / total_weight)) if total_weight > 0 else 0
    conflict_flag = False
    if len(recent_scores) >= 2:
        has_clear_side = any(s < 50 for s in recent_scores)
        has_fog_side = any(s >= 50 for s in recent_scores)
        if has_clear_side and has_fog_side and (max(recent_scores) - min(recent_scores)) >= 35:
            conflict_flag = True

    base_conf = min(1.0, max_weight * 0.75 + min(0.25, total_weight * 0.15))
    if conflict_flag:
        base_conf *= 0.55
    confidence = round(max(0.25, min(1.0, base_conf)), 3)

    latest = max(reports, key=lambda r: int(r.get("epoch", 0)))
    return {
        "fog_score": max(0, min(100, avg_score)),
        "bucket": classify_fog_score(avg_score),
        "confidence": confidence,
        "conflict_flag": conflict_flag,
        "report_count": len(reports),
        "low_light": bool(latest.get("low_light", False)),
    }


def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    s3 = _get_s3()
    table = _get_table()
    ttl_seconds = int(os.environ.get("REPORT_TTL_SECONDS", "86400"))
    half_life = float(os.environ.get("HALF_LIFE_MINUTES", "25"))
    processed_items: List[Dict[str, Any]] = []

    for record in event.get("Records", []):
        bucket = record["s3"]["bucket"]["name"]
        raw_key = urllib.parse.unquote_plus(record["s3"]["object"]["key"])
        if not raw_key.startswith("raw/"):
            continue

        obj = s3.get_object(Bucket=bucket, Key=raw_key)
        metadata = obj.get("Metadata") or {}
        raw_bytes = obj["Body"].read()

        now_epoch = int(time.time())
        geohash6, epoch, report_id = _parse_s3_key(raw_key, now_epoch)
        pk = f"CELL#{geohash6}"
        pending_sk = f"PENDING#{report_id}"

        pending: Dict[str, Any] = {}
        try:
            p_resp = table.get_item(Key={"PK": pk, "SK": pending_sk})
            pending = p_resp.get("Item") or {}
        except Exception:
            pending = {}

        center_lat, center_lon = decode_geohash(geohash6)
        lat = float(pending.get("lat", metadata.get("lat", center_lat)))
        lon = float(pending.get("lon", metadata.get("lon", center_lon)))
        corridor_name = str(
            pending.get(
                "corridor_name", metadata.get("corridor_name", f"Corridor {geohash6}")
            )
        )
        source = str(pending.get("source", metadata.get("source", "file_upload")))

        analysis, clahe_bytes = analyze_image_bytes(raw_bytes)
        clahe_key = f"processed/{geohash6}/{epoch}_{report_id}_clahe.jpg"
        s3.put_object(
            Bucket=bucket,
            Key=clahe_key,
            Body=clahe_bytes,
            ContentType="image/jpeg",
        )

        sk = f"REPORT#{epoch}#{report_id}"
        report_item: Dict[str, Any] = {
            "PK": pk,
            "SK": sk,
            "report_id": report_id,
            "geohash6": geohash6,
            "epoch": epoch,
            "lat": _to_decimal(lat),
            "lon": _to_decimal(lon),
            "corridor_name": corridor_name,
            "source": source,
            "fog_score": analysis.fog_score,
            "bucket": analysis.bucket,
            "transmission_deficit": _to_decimal(analysis.transmission_deficit),
            "transmission_pct": analysis.transmission_pct,
            "contrast_loss_pct": analysis.contrast_loss_pct,
            "blur_loss_pct": analysis.blur_loss_pct,
            "laplacian_var": _to_decimal(analysis.laplacian_var),
            "rms_contrast": _to_decimal(analysis.rms_contrast),
            "mean_luminance": _to_decimal(analysis.mean_luminance),
            "visibility_meters_est": analysis.visibility_meters_est,
            "visibility_basis": analysis.visibility_basis,
            "advisory_speed_kmh": analysis.advisory_speed_kmh,
            "low_light": analysis.low_light,
            "glare_warning": analysis.glare_warning,
            "warnings": analysis.warnings,
            "estimate_reliability": analysis.estimate_reliability,
            "raw_key": raw_key,
            "clahe_key": clahe_key,
            "votes_confirm": 0,
            "votes_clear": 0,
            "expires_at": epoch + ttl_seconds,
        }
        if "accuracy_m" in pending:
            report_item["accuracy_m"] = pending["accuracy_m"]
        if "heading_deg" in pending:
            report_item["heading_deg"] = pending["heading_deg"]
        table.put_item(Item=report_item)

        if pending:
            try:
                table.delete_item(Key={"PK": pk, "SK": pending_sk})
            except Exception:
                pass

        resp = table.query(
            KeyConditionExpression=Key("PK").eq(pk) & Key("SK").begins_with("REPORT#")
        )
        reports = resp.get("Items", [])
        summary = _reconcile_summary(reports, now_epoch, half_life)
        table.put_item(
            Item={
                "PK": pk,
                "SK": "META#SUMMARY",
                "geohash6": geohash6,
                "lat": _to_decimal(lat),
                "lon": _to_decimal(lon),
                "corridor_name": corridor_name,
                "source": source,
                "fog_score": summary["fog_score"],
                "bucket": summary["bucket"],
                "confidence": _to_decimal(summary["confidence"]),
                "conflict_flag": summary["conflict_flag"],
                "report_count": summary["report_count"],
                "low_light": summary["low_light"],
                "glare_warning": analysis.glare_warning,
                "visibility_meters_est": analysis.visibility_meters_est,
                "advisory_speed_kmh": analysis.advisory_speed_kmh,
                "latest_raw_key": raw_key,
                "latest_clahe_key": clahe_key,
                "updated_at": now_epoch,
            }
        )

        processed_items.append(
            {
                "pk": pk,
                "sk": sk,
                "report_id": report_id,
                "lat": lat,
                "lon": lon,
                "corridor_name": corridor_name,
                "source": source,
                "fog_score": analysis.fog_score,
                "bucket": analysis.bucket,
                "visibility_meters_est": analysis.visibility_meters_est,
                "advisory_speed_kmh": analysis.advisory_speed_kmh,
                "clahe_key": clahe_key,
                "low_light": analysis.low_light,
            }
        )

    return {"statusCode": 200, "body": json.dumps({"processed": processed_items})}
