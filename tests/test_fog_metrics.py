"""Unit tests for OpenCV Dark Channel Prior fog scoring and CLAHE preview."""

from __future__ import annotations

import sys
from pathlib import Path

import cv2
import numpy as np

ANALYZE_DIR = Path(__file__).resolve().parents[1] / "backend" / "analyze"
if str(ANALYZE_DIR) not in sys.path:
    sys.path.insert(0, str(ANALYZE_DIR))

from fog_metrics import analyze_frame, analyze_image_bytes  # noqa: E402


def make_synthetic_road_frame(
    fog_alpha: float = 0.0,
    sky_rgb: tuple[int, int, int] = (230, 175, 110),
    dark_night: bool = False,
    headlight_glare: bool = False,
) -> np.ndarray:
    """Create a deterministic BGR synthetic highway scene for CV testing."""
    h, w = 360, 640
    frame = np.zeros((h, w, 3), dtype=np.uint8)

    if dark_night:
        frame[: int(h * 0.30), :] = (18, 15, 12)
        frame[int(h * 0.30) :, :] = (24, 22, 20)
        for y in range(150, 340, 40):
            cv2.line(frame, (320, y), (320, y + 18), (65, 65, 65), 3)
        cv2.circle(frame, (285, 200), 4, (20, 20, 190), -1)
        cv2.circle(frame, (355, 200), 4, (20, 20, 190), -1)
        if headlight_glare:
            cv2.circle(frame, (190, 210), 42, (255, 255, 255), -1)
    else:
        frame[: int(h * 0.30), :] = sky_rgb
        frame[int(h * 0.30) :, :] = (40, 42, 46)
        frame[int(h * 0.30) :, :120] = (24, 105, 34)
        frame[int(h * 0.30) :, 520:] = (24, 105, 34)
        cv2.line(frame, (125, 120), (125, 355), (235, 240, 245), 6)
        cv2.line(frame, (515, 120), (515, 355), (235, 240, 245), 6)
        for y in range(125, 350, 36):
            cv2.line(frame, (320, y), (320, y + 18), (40, 215, 250), 8)
        cv2.rectangle(frame, (200, 175), (295, 240), (20, 30, 210), -1)
        cv2.rectangle(frame, (355, 205), (455, 275), (220, 110, 20), -1)
        cv2.rectangle(frame, (20, 145), (105, 200), (20, 165, 240), -1)

    if fog_alpha > 0.0:
        fog_layer = np.full_like(frame, (232, 232, 232), dtype=np.uint8)
        blurred = cv2.GaussianBlur(frame, (9, 9), 2.5 * fog_alpha + 0.5)
        frame = cv2.addWeighted(blurred, 1.0 - fog_alpha, fog_layer, fog_alpha, 0)

    return frame


def test_dense_fog_scores_higher_than_clear() -> None:
    clear_img = make_synthetic_road_frame(fog_alpha=0.0)
    moderate_img = make_synthetic_road_frame(fog_alpha=0.45)
    dense_img = make_synthetic_road_frame(fog_alpha=0.82)

    clear_res, clear_clahe = analyze_frame(clear_img)
    mod_res, _ = analyze_frame(moderate_img)
    dense_res, dense_clahe = analyze_frame(dense_img)

    assert clear_res.fog_score < mod_res.fog_score < dense_res.fog_score
    assert clear_res.bucket == "CLEAR"
    assert mod_res.bucket in {"HAZE", "MODERATE"}
    assert dense_res.bucket == "DENSE_FOG"
    assert clear_res.visibility_meters_est > mod_res.visibility_meters_est > dense_res.visibility_meters_est
    assert dense_res.advisory_speed_kmh == "25 km/h max"
    assert 0 <= dense_res.transmission_pct <= 100
    assert 0 <= dense_res.contrast_loss_pct <= 100
    assert 0 <= dense_res.blur_loss_pct <= 100
    assert len(clear_clahe) > 0 and len(dense_clahe) > 0

    decoded = cv2.imdecode(np.frombuffer(dense_clahe, dtype=np.uint8), cv2.IMREAD_COLOR)
    assert decoded is not None
    assert decoded.shape == dense_img.shape


def test_sky_crop_prevents_overcast_false_positive() -> None:
    overcast_clear = make_synthetic_road_frame(
        fog_alpha=0.0, sky_rgb=(245, 245, 245)
    )
    res, _ = analyze_frame(overcast_clear)

    assert res.sky_cropped_rows == int(360 * 0.30)
    assert res.bucket == "CLEAR"
    assert res.fog_score < 25


def test_night_frame_triggers_low_light_and_glare_flags() -> None:
    night_img = make_synthetic_road_frame(dark_night=True)
    ok, raw_jpg = cv2.imencode(".jpg", night_img)
    assert ok

    res, clahe_bytes = analyze_image_bytes(raw_jpg.tobytes())
    assert res.low_light is True
    assert res.estimate_reliability == "LOW_LIGHT_ESTIMATE"
    assert "LOW_LIGHT_ESTIMATE" in res.warnings
    assert len(clahe_bytes) > 0

    glare_img = make_synthetic_road_frame(dark_night=True, headlight_glare=True)
    glare_res, _ = analyze_frame(glare_img)
    assert glare_res.low_light is True
    assert glare_res.glare_warning is True
    assert "HEADLIGHT_GLARE_RISK" in glare_res.warnings
