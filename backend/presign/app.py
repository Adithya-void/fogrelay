"""Lambda handler generating S3 presigned PUT URLs with exact GPS pending metadata."""

from __future__ import annotations

import json
import os
import time
import uuid
from decimal import Decimal
from typing import Any, Dict

import boto3
from botocore.config import Config

_BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"
_ALLOWED_TYPES = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
}
_ALLOWED_SOURCES = {"camera_live", "file_upload", "synthetic_seed"}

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
    table_name = os.environ.get("REPORTS_TABLE", "")
    if not table_name:
        return None
    if _ddb_resource is None:
        _ddb_resource = boto3.resource("dynamodb")
    return _ddb_resource.Table(table_name)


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


def _to_decimal(val: float) -> Decimal:
    return Decimal(str(round(float(val), 6)))


def _cors_headers() -> Dict[str, str]:
    origin = os.environ.get("ALLOWED_ORIGIN", "*")
    return {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST,OPTIONS",
        "Access-Control-Allow-Headers": "content-type,authorization",
    }


def _response(status: int, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "statusCode": status,
        "headers": _cors_headers(),
        "body": json.dumps(payload),
    }


def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    method = (
        event.get("requestContext", {}).get("http", {}).get("method")
        or event.get("httpMethod")
        or "POST"
    ).upper()
    if method == "OPTIONS":
        return _response(200, {"ok": True})

    try:
        raw_body = event.get("body") or "{}"
        body = json.loads(raw_body) if isinstance(raw_body, str) else raw_body
        lat = float(body["lat"])
        lon = float(body["lon"])
    except (KeyError, TypeError, ValueError):
        return _response(400, {"error": "Valid numeric 'lat' and 'lon' are required."})

    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        return _response(400, {"error": "Coordinates out of bounds."})

    content_type = str(body.get("content_type", "image/jpeg")).lower().strip()
    if content_type not in _ALLOWED_TYPES:
        return _response(
            400,
            {
                "error": "Unsupported content_type. Allowed: image/jpeg, image/png, image/webp."
            },
        )

    source = str(body.get("source", "file_upload")).lower().strip()
    if source not in _ALLOWED_SOURCES:
        source = "file_upload"

    corridor_name = str(body.get("corridor_name", "")).strip()[:80]
    accuracy_m = body.get("accuracy_m")
    heading_deg = body.get("heading_deg")

    ext = _ALLOWED_TYPES[content_type]
    geohash6 = encode_geohash(lat, lon, 6)
    epoch = int(time.time())
    report_id = uuid.uuid4().hex[:10]
    key = f"raw/{geohash6}/{epoch}_{report_id}.{ext}"

    table = _get_table()
    if table is not None:
        pending_item: Dict[str, Any] = {
            "PK": f"CELL#{geohash6}",
            "SK": f"PENDING#{report_id}",
            "report_id": report_id,
            "geohash6": geohash6,
            "lat": _to_decimal(lat),
            "lon": _to_decimal(lon),
            "corridor_name": corridor_name or f"Corridor {geohash6}",
            "source": source,
            "raw_key": key,
            "epoch": epoch,
            "expires_at": epoch + 3600,
        }
        if accuracy_m is not None:
            try:
                pending_item["accuracy_m"] = _to_decimal(float(accuracy_m))
            except (TypeError, ValueError):
                pass
        if heading_deg is not None:
            try:
                pending_item["heading_deg"] = _to_decimal(float(heading_deg))
            except (TypeError, ValueError):
                pass
        table.put_item(Item=pending_item)

    bucket = os.environ["IMAGES_BUCKET"]
    upload_url = _get_s3().generate_presigned_url(
        ClientMethod="put_object",
        Params={
            "Bucket": bucket,
            "Key": key,
            "ContentType": content_type,
        },
        ExpiresIn=300,
    )

    return _response(
        200,
        {
            "upload_url": upload_url,
            "key": key,
            "report_id": report_id,
            "geohash6": geohash6,
            "epoch": epoch,
            "content_type": content_type,
            "lat": round(lat, 6),
            "lon": round(lon, 6),
            "source": source,
            "status": "AWAITING_UPLOAD",
        },
    )
