"""Lambda handler generating S3 presigned PUT URLs for road fog snapshots."""

from __future__ import annotations

import json
import os
import time
import uuid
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

_s3_client = None


def _get_s3():
    global _s3_client
    if _s3_client is None:
        region = os.environ.get("AWS_REGION", os.environ.get("AWS_DEFAULT_REGION", "ap-south-1"))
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

    ext = _ALLOWED_TYPES[content_type]
    geohash6 = encode_geohash(lat, lon, 6)
    epoch = int(time.time())
    report_id = uuid.uuid4().hex[:10]
    key = f"raw/{geohash6}/{epoch}_{report_id}.{ext}"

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
        },
    )
