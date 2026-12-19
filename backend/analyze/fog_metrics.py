"""Deterministic OpenCV Dark Channel Prior (DCP) fog visibility scorer."""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import List, Tuple

import cv2
import numpy as np

SKY_CROP_RATIO = 0.30
DCP_PATCH_SIZE = 15
DCP_OMEGA = 0.95
LOW_LIGHT_LUMINANCE_THRESHOLD = 45.0
GLARE_PIXEL_RATIO_THRESHOLD = 0.015

FOG_BUCKETS = (
    (25, "CLEAR"),
    (50, "HAZE"),
    (75, "MODERATE"),
    (101, "DENSE_FOG"),
)

ADVISORY_SPEEDS = {
    "CLEAR": "Normal",
    "HAZE": "60 km/h",
    "MODERATE": "40 km/h",
    "DENSE_FOG": "25 km/h max",
}


@dataclass(frozen=True)
class FogAnalysisResult:
    """Structured fog visibility metrics for a single road frame."""

    fog_score: int
    bucket: str
    transmission_deficit: float
    laplacian_var: float
    rms_contrast: float
    mean_luminance: float
    low_light: bool
    estimate_reliability: str
    sky_cropped_rows: int
    transmission_pct: int
    contrast_loss_pct: int
    blur_loss_pct: int
    visibility_meters_est: int
    visibility_basis: str
    advisory_speed_kmh: str
    glare_warning: bool
    warnings: List[str]

    def to_dict(self) -> dict:
        return asdict(self)


def classify_fog_score(fog_score: int) -> str:
    """Map numeric fog_score (0-100) into severity bucket."""
    clamped = max(0, min(100, int(fog_score)))
    for upper, label in FOG_BUCKETS:
        if clamped < upper:
            return label
    return "DENSE_FOG"


def estimate_visibility_meters(transmission_deficit: float) -> int:
    """Heuristic Koschmieder-inspired single-frame visibility estimate (meters)."""
    t_eff = float(np.clip(1.0 - float(transmission_deficit), 0.06, 0.98))
    beta_rel = max(0.22, float(-np.log(t_eff)))
    est = 3.0 * 90.0 / beta_rel
    return int(round(float(np.clip(est, 50.0, 1500.0))))


def _crop_sky(bgr: np.ndarray, ratio: float = SKY_CROP_RATIO) -> Tuple[np.ndarray, int]:
    height = bgr.shape[0]
    if height < 10:
        return bgr, 0
    crop_rows = int(height * ratio)
    return bgr[crop_rows:, :], crop_rows


def _estimate_atmospheric_light(bgr: np.ndarray, low_light: bool) -> np.ndarray:
    """Estimate atmospheric light A from full frame while guarding night frames."""
    img_norm = bgr.astype(np.float32) / 255.0
    min_channel = np.min(img_norm, axis=2)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (DCP_PATCH_SIZE, DCP_PATCH_SIZE))
    dark_channel = cv2.erode(min_channel, kernel)

    flat_dark = dark_channel.reshape(-1)
    flat_img = img_norm.reshape(-1, 3)
    top_count = max(1, int(flat_dark.size * 0.001))
    top_indices = np.argpartition(flat_dark, -top_count)[-top_count:]
    atmospheric_light = np.mean(flat_img[top_indices], axis=0)
    floor = 0.35 if low_light else 0.70
    return np.clip(atmospheric_light, floor, 1.0)


def _compute_dark_channel_transmission(
    roi_bgr: np.ndarray, atmospheric_light: np.ndarray
) -> float:
    """Compute mean transmission deficit (1 - t) on sky-cropped BGR ROI."""
    img_norm = roi_bgr.astype(np.float32) / 255.0
    patch_h = min(DCP_PATCH_SIZE, max(3, roi_bgr.shape[0] // 4))
    patch_w = min(DCP_PATCH_SIZE, max(3, roi_bgr.shape[1] // 4))
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (patch_w, patch_h))

    normed = img_norm / atmospheric_light.reshape((1, 1, 3))
    normed_dark = cv2.erode(np.min(normed, axis=2), kernel)
    transmission = np.clip(1.0 - DCP_OMEGA * normed_dark, 0.05, 1.0)
    mean_transmission = float(np.mean(transmission))
    return float(np.clip(1.0 - mean_transmission, 0.0, 1.0))


def generate_clahe_preview(bgr: np.ndarray) -> bytes:
    """Generate a CLAHE-enhanced JPEG preview preserving original dimensions."""
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
    l_chan, a_chan, b_chan = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8))
    enhanced_l = clahe.apply(l_chan)
    enhanced_bgr = cv2.cvtColor(
        cv2.merge((enhanced_l, a_chan, b_chan)), cv2.COLOR_LAB2BGR
    )
    ok, encoded = cv2.imencode(
        ".jpg", enhanced_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 88]
    )
    if not ok:
        raise ValueError("Failed to encode CLAHE JPEG preview")
    return encoded.tobytes()


def analyze_frame(bgr: np.ndarray) -> Tuple[FogAnalysisResult, bytes]:
    """Score road fog severity on a BGR OpenCV frame and produce CLAHE preview bytes."""
    if bgr is None or bgr.size == 0:
        raise ValueError("Input frame is empty or invalid")

    roi, cropped_rows = _crop_sky(bgr)
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)

    mean_luminance = float(np.mean(gray))
    low_light = mean_luminance < LOW_LIGHT_LUMINANCE_THRESHOLD
    glare_ratio = float(np.mean(gray >= 235))
    glare_warning = bool(low_light and glare_ratio > GLARE_PIXEL_RATIO_THRESHOLD)

    warnings: List[str] = []
    if low_light:
        warnings.append("LOW_LIGHT_ESTIMATE")
    if glare_warning:
        warnings.append("HEADLIGHT_GLARE_RISK")
    estimate_reliability = "LOW_LIGHT_ESTIMATE" if low_light else "STANDARD"

    atmospheric_light = _estimate_atmospheric_light(bgr, low_light=low_light)
    transmission_deficit = _compute_dark_channel_transmission(roi, atmospheric_light)
    laplacian_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    rms_contrast = float(np.std(gray.astype(np.float32)))

    blur_deficit = float(
        np.clip(1.0 - (np.log1p(laplacian_var) / np.log1p(300.0)), 0.0, 1.0)
    )
    contrast_deficit = float(np.clip(1.0 - (rms_contrast / 45.0), 0.0, 1.0))

    raw_score = 100.0 * (
        0.55 * transmission_deficit + 0.25 * contrast_deficit + 0.20 * blur_deficit
    )
    fog_score = int(round(float(np.clip(raw_score, 0.0, 100.0))))
    bucket = classify_fog_score(fog_score)
    visibility_m = estimate_visibility_meters(transmission_deficit)
    advisory_speed = ADVISORY_SPEEDS.get(bucket, "Normal")

    clahe_bytes = generate_clahe_preview(bgr)
    result = FogAnalysisResult(
        fog_score=fog_score,
        bucket=bucket,
        transmission_deficit=round(transmission_deficit, 4),
        laplacian_var=round(laplacian_var, 2),
        rms_contrast=round(rms_contrast, 2),
        mean_luminance=round(mean_luminance, 2),
        low_light=low_light,
        estimate_reliability=estimate_reliability,
        sky_cropped_rows=cropped_rows,
        transmission_pct=int(round(transmission_deficit * 100.0)),
        contrast_loss_pct=int(round(contrast_deficit * 100.0)),
        blur_loss_pct=int(round(blur_deficit * 100.0)),
        visibility_meters_est=visibility_m,
        visibility_basis="DCP_ESTIMATE",
        advisory_speed_kmh=advisory_speed,
        glare_warning=glare_warning,
        warnings=warnings,
    )
    return result, clahe_bytes


def analyze_image_bytes(image_bytes: bytes) -> Tuple[FogAnalysisResult, bytes]:
    """Decode raw image bytes and score fog visibility."""
    arr = np.frombuffer(image_bytes, dtype=np.uint8)
    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if bgr is None:
        raise ValueError("Could not decode image bytes")
    return analyze_frame(bgr)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Run FogRelay OpenCV DCP scorer across an image directory."
    )
    parser.add_argument("target", help="Image file or directory to analyze")
    parser.add_argument(
        "--save-clahe",
        default="",
        help="Optional directory to write CLAHE preview JPEGs",
    )
    args = parser.parse_args()

    target_path = Path(args.target)
    if target_path.is_file():
        files = [target_path]
    else:
        exts = {".jpg", ".jpeg", ".png", ".webp"}
        files = sorted(
            p for p in target_path.iterdir() if p.is_file() and p.suffix.lower() in exts
        )

    out_dir = Path(args.save_clahe) if args.save_clahe else None
    if out_dir:
        out_dir.mkdir(parents=True, exist_ok=True)

    header = (
        f"{'File':<30} {'Score':>5} {'Bucket':<10} {'Vis(m)':>7} {'TD':>6} "
        f"{'LapVar':>8} {'RMS':>6} {'Lum':>6} {'LowLight':<8}"
    )
    print(header)
    print("-" * len(header))
    for path in files:
        res, clahe_bytes = analyze_image_bytes(path.read_bytes())
        if out_dir:
            (out_dir / f"{path.stem}_clahe.jpg").write_bytes(clahe_bytes)
        print(
            f"{path.name:<30} {res.fog_score:>5} {res.bucket:<10} "
            f"{res.visibility_meters_est:>7} {res.transmission_deficit:>6.3f} "
            f"{res.laplacian_var:>8.1f} {res.rms_contrast:>6.1f} "
            f"{res.mean_luminance:>6.1f} {str(res.low_light):<8}"
        )


if __name__ == "__main__":
    main()
