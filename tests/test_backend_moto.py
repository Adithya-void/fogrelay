"""End-to-end Moto-mocked AWS tests for presign, analyze, api, and decay Lambdas."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import boto3
import cv2
import pytest
from moto import mock_aws

ROOT = Path(__file__).resolve().parents[1]
ANALYZE_DIR = ROOT / "backend" / "analyze"
for p in (ROOT, ANALYZE_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from tests.test_fog_metrics import make_synthetic_road_frame  # noqa: E402


def _load_module(name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(name, str(file_path))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@mock_aws
def test_end_to_end_presign_analyze_api_and_decay(monkeypatch: pytest.MonkeyPatch) -> None:
    region = "ap-south-1"
    bucket_name = "fogrelay-test-bucket"
    table_name = "fogrelay-test-table"

    monkeypatch.setenv("AWS_DEFAULT_REGION", region)
    monkeypatch.setenv("IMAGES_BUCKET", bucket_name)
    monkeypatch.setenv("REPORTS_TABLE", table_name)
    monkeypatch.setenv("HALF_LIFE_MINUTES", "25")

    s3 = boto3.client("s3", region_name=region)
    s3.create_bucket(
        Bucket=bucket_name,
        CreateBucketConfiguration={"LocationConstraint": region},
    )

    ddb = boto3.client("dynamodb", region_name=region)
    ddb.create_table(
        TableName=table_name,
        BillingMode="PAY_PER_REQUEST",
        AttributeDefinitions=[
            {"AttributeName": "PK", "AttributeType": "S"},
            {"AttributeName": "SK", "AttributeType": "S"},
        ],
        KeySchema=[
            {"AttributeName": "PK", "KeyType": "HASH"},
            {"AttributeName": "SK", "KeyType": "RANGE"},
        ],
    )

    presign_mod = _load_module("presign_app", ROOT / "backend" / "presign" / "app.py")
    analyze_mod = _load_module("analyze_app", ROOT / "backend" / "analyze" / "app.py")
    api_mod = _load_module("api_app", ROOT / "backend" / "api" / "app.py")
    decay_mod = _load_module("decay_app", ROOT / "backend" / "decay" / "app.py")

    # 1. Presign upload with exact GPS, accuracy, road name, and live camera source
    exact_lat, exact_lon = 12.84587, 77.66113
    presign_res = presign_mod.handler(
        {
            "requestContext": {"http": {"method": "POST"}},
            "body": json.dumps(
                {
                    "lat": exact_lat,
                    "lon": exact_lon,
                    "accuracy_m": 14.5,
                    "heading_deg": 180,
                    "corridor_name": "Hosur Elevated Flyover",
                    "source": "camera_live",
                    "content_type": "image/jpeg",
                }
            ),
        },
        None,
    )
    assert presign_res["statusCode"] == 200
    presign_body = json.loads(presign_res["body"])
    raw_key = presign_body["key"]
    assert raw_key.startswith("raw/")
    assert len(presign_body["geohash6"]) == 6
    assert presign_body["status"] == "AWAITING_UPLOAD"

    # 2. Upload synthetic dense fog image to S3 & trigger AnalyzeFunction (without x-amz-meta)
    fog_frame = make_synthetic_road_frame(fog_alpha=0.80)
    ok, jpg_buf = cv2.imencode(".jpg", fog_frame)
    assert ok
    s3.put_object(
        Bucket=bucket_name,
        Key=raw_key,
        Body=jpg_buf.tobytes(),
        ContentType="image/jpeg",
    )

    analyze_res = analyze_mod.handler(
        {
            "Records": [
                {
                    "s3": {
                        "bucket": {"name": bucket_name},
                        "object": {"key": raw_key},
                    }
                }
            ]
        },
        None,
    )
    assert analyze_res["statusCode"] == 200
    processed = json.loads(analyze_res["body"])["processed"][0]
    assert processed["bucket"] == "DENSE_FOG"
    assert processed["clahe_key"].startswith("processed/")
    assert processed["corridor_name"] == "Hosur Elevated Flyover"
    assert processed["source"] == "camera_live"
    assert abs(processed["lat"] - exact_lat) < 0.0001
    assert abs(processed["lon"] - exact_lon) < 0.0001

    # Confirm CLAHE preview exists in S3
    head_clahe = s3.head_object(Bucket=bucket_name, Key=processed["clahe_key"])
    assert head_clahe["ContentLength"] > 0

    # 3. Query corridors (center + 8 neighbors + bbox + distance_km + explainability)
    corridors_res = api_mod.handler(
        {
            "requestContext": {"http": {"method": "GET", "path": "/corridors"}},
            "rawPath": "/corridors",
            "queryStringParameters": {"lat": str(exact_lat), "lon": str(exact_lon)},
        },
        None,
    )
    assert corridors_res["statusCode"] == 200
    corridors_body = json.loads(corridors_res["body"])
    assert len(corridors_body["queried_cells"]) == 9
    assert len(corridors_body["neighbor_bboxes"]) == 9
    assert len(corridors_body["corridors"]) == 1
    corridor = corridors_body["corridors"][0]
    assert corridor["bucket"] == "DENSE_FOG"
    assert corridor["source"] == "camera_live"
    assert len(corridor["cell_bbox"]) == 4
    assert corridor["distance_km"] == 0.0
    assert corridor["visibility_meters_est"] < 400
    assert corridor["advisory_speed_kmh"] == "25 km/h max"
    assert corridor["reports"][0]["clahe_url"].startswith("https://")
    assert corridor["reports"][0]["report_id"] == presign_body["report_id"]

    # 4. Submit driver confirmation vote
    vote_res = api_mod.handler(
        {
            "requestContext": {"http": {"method": "POST", "path": "/vote"}},
            "rawPath": "/vote",
            "body": json.dumps(
                {"pk": processed["pk"], "sk": processed["sk"], "vote": "confirm"}
            ),
        },
        None,
    )
    assert vote_res["statusCode"] == 200
    vote_body = json.loads(vote_res["body"])
    assert vote_body["updated_report"]["votes_confirm"] == 1

    # 5. Run scheduled EventBridge decay handler 90 minutes in the future
    future_epoch = presign_body["epoch"] + 90 * 60
    decay_res = decay_mod.handler({"now_epoch": future_epoch}, None)
    assert decay_res["statusCode"] == 200
    assert json.loads(decay_res["body"])["updated_cells"] == 1
