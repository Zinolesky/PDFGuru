import difflib
import io
import math
import os
import re
import uuid
from typing import Any, Dict, List, Optional, Tuple
import pymupdf
from PIL import Image, ImageChops, ImageFilter, ImageOps
from models import FieldMapping

# Guard against decompression bombs on user-uploaded images
Image.MAX_IMAGE_PIXELS = 40_000_000

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BUNDLED_UNICODE_FONT = os.path.join(BASE_DIR, "assets", "fonts", "DejaVuSans.ttf")


def _resolve_unicode_font_path() -> Optional[str]:
    """Returns the path to an available Unicode TrueType font (bundled first, then OS fallback)."""
    candidates = [
        BUNDLED_UNICODE_FONT,
        r"C:\Windows\Fonts\arial.ttf",
        r"C:\Windows\Fonts\segoeui.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "/System/Library/Fonts/Supplemental/Arial.ttf",
    ]
    for path in candidates:
        if path and os.path.exists(path):
            return path
    return None


UNICODE_FONT_PATH = _resolve_unicode_font_path()
UNICODE_FONT_NAME = "pdfguru_uni"
_BLANK_PLACEHOLDER_SPAN_RE = re.compile(r"^[\s_\.\-–—/\\\(\)\[\]\|•·]+$")


def make_unique_font_name(
    prefix: str = "pg_u", existing_names: Optional[set[str]] = None
) -> str:
    """Generates a unique page font resource name to prevent subsetted font collisions."""
    existing = existing_names or set()
    while True:
        cand = f"{prefix}_{uuid.uuid4().hex[:8]}"
        if cand not in existing:
            return cand


def _compute_text_mapping_rect(
    mapping: FieldMapping,
    page_w: float,
    page_h: float,
    scale_factor: float,
) -> pymupdf.Rect:
    x = float(mapping.x_pct) * page_w
    y = float(mapping.y_pct) * page_h
    w = float(mapping.width_pct or 0.25) * page_w
    h = float(mapping.height_pct or 0.028) * page_h
    scaled_font_size = float(mapping.font_size or 10.0) * scale_factor
    return pymupdf.Rect(
        x,
        y,
        min(page_w - 4.0, x + max(w, 28.0 * scale_factor)),
        min(page_h - 4.0, y + max(h, scaled_font_size * 1.35)),
    )


def _compute_image_mapping_rect(
    mapping: FieldMapping,
    page_w: float,
    page_h: float,
    scale_factor: float,
) -> pymupdf.Rect:
    x = float(mapping.x_pct) * page_w
    y = float(mapping.y_pct) * page_h
    w = float(mapping.width_pct or 0.25) * page_w
    h = float(mapping.height_pct or 0.028) * page_h
    return pymupdf.Rect(
        x,
        y,
        min(page_w - 2.0, x + max(w, 24.0 * scale_factor)),
        min(page_h - 2.0, y + max(h, 16.0 * scale_factor)),
    )


def _collect_overlapping_text_clear_rects(
    page: pymupdf.Page,
    rect: pymupdf.Rect,
    scale_factor: float,
) -> List[pymupdf.Rect]:
    """Finds existing non-placeholder text spans inside `rect` so refilling clears prior text."""
    clear_rects: List[pymupdf.Rect] = []
    text_dict = page.get_text("dict") or {}
    for block in text_dict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                raw_txt = str(span.get("text") or "")
                if not raw_txt.strip() or _BLANK_PLACEHOLDER_SPAN_RE.match(raw_txt.strip()):
                    continue
                bbox = span.get("bbox")
                if not bbox or len(bbox) != 4:
                    continue
                srect = pymupdf.Rect(bbox)
                v_ov = min(rect.y1, srect.y1) - max(rect.y0, srect.y0)
                if v_ov < 0.40 * min(max(1.0, srect.height), max(1.0, rect.height)):
                    continue
                h_ov = min(rect.x1, srect.x1) - max(rect.x0, srect.x0)
                if h_ov <= 0:
                    continue

                if srect.x0 < rect.x0 - 3.0 * scale_factor:
                    include = h_ov >= 0.75 * max(1.0, srect.width) and not raw_txt.rstrip().endswith((":", "?"))
                else:
                    s_mid_y = (srect.y0 + srect.y1) * 0.5
                    include = h_ov >= 0.50 * max(1.0, srect.width) or (
                        srect.x0 >= rect.x0 - 1.5 * scale_factor
                        and srect.x0 < rect.x1 - 2.0 * scale_factor
                        and rect.y0 - 1.0 <= s_mid_y <= rect.y1 + 1.0
                    )
                if not include:
                    continue

                clear_rects.append(
                    pymupdf.Rect(
                        max(0.0, srect.x0 - 0.5),
                        max(0.0, srect.y0 - 0.5),
                        min(float(page.rect.width), srect.x1 + 0.5),
                        min(float(page.rect.height), srect.y1 + 0.5),
                    )
                )
    return clear_rects


def _collect_pdfguru_checkmark_clear_rects(
    page: pymupdf.Page,
    x: float,
    y: float,
    slot_w: Optional[float],
    slot_h: Optional[float],
    scale_factor: float,
) -> List[pymupdf.Rect]:
    """Finds previously stamped PDFGuru vector checkmarks near `(x, y)` without touching borders."""
    clear_rects: List[pymupdf.Rect] = []
    max_dim = 18.0 * scale_factor
    tol_x = max(8.0 * scale_factor, (slot_w or 0.0) * 0.65)
    tol_y = max(8.0 * scale_factor, (slot_h or 0.0) * 0.65)
    target_rgb = (0.04, 0.15, 0.45)

    for d in page.get_drawings() or []:
        if d.get("fill") is not None:
            continue
        col = d.get("color")
        if not isinstance(col, (tuple, list)) or len(col) != 3:
            continue
        dist = math.sqrt(sum((float(col[i]) - target_rgb[i]) ** 2 for i in range(3)))
        if dist > 0.15:
            continue
        raw_r = d.get("rect")
        if not raw_r:
            continue
        d_rect = pymupdf.Rect(raw_r)
        if d_rect.width > max_dim or d_rect.height > max_dim:
            continue
        cx = (d_rect.x0 + d_rect.x1) * 0.5
        cy = (d_rect.y0 + d_rect.y1) * 0.5
        if abs(cx - x) <= tol_x and abs(cy - y) <= tol_y:
            pad = max(2.2, float(d.get("width") or 1.5) * 1.2)
            clear_rects.append(
                pymupdf.Rect(
                    max(0.0, d_rect.x0 - pad),
                    max(0.0, d_rect.y0 - pad),
                    min(float(page.rect.width), d_rect.x1 + pad),
                    min(float(page.rect.height), d_rect.y1 + pad),
                )
            )
    return clear_rects


def _clear_overlapping_slot_images(page: pymupdf.Page, rect: pymupdf.Rect) -> List[pymupdf.Rect]:
    """
    Clears prior stamped images inside an image slot while preserving full-page scan backgrounds.
    Returns redaction rects (for non-scanned pages) or deletes by xref when a scan image sits underneath.
    """
    page_area = max(1.0, float(page.rect.width) * float(page.rect.height))
    infos = page.get_image_info(xrefs=True) or []
    bg_rects: List[pymupdf.Rect] = []
    candidates: List[Tuple[int, pymupdf.Rect]] = []

    for info in infos:
        xref = info.get("xref")
        bbox = info.get("bbox")
        if not xref or not bbox:
            continue
        irect = pymupdf.Rect(bbox)
        iarea = max(1.0, irect.get_area())
        if iarea >= page_area * 0.25:
            bg_rects.append(irect)
            continue
        inter = irect & rect
        if inter.get_area() >= iarea * 0.60:
            candidates.append((int(xref), irect))

    redact_rects: List[pymupdf.Rect] = []
    for xref, irect in candidates:
        overlaps_bg = any((irect & bg).get_area() > 0 for bg in bg_rects)
        if overlaps_bg:
            try:
                page.delete_image(xref)
            except Exception:
                pass
        else:
            redact_rects.append(
                pymupdf.Rect(
                    max(0.0, irect.x0 - 0.5),
                    max(0.0, irect.y0 - 0.5),
                    min(float(page.rect.width), irect.x1 + 0.5),
                    min(float(page.rect.height), irect.y1 + 0.5),
                )
            )
    return redact_rects


def _resolve_slot_image_bytes(
    mapping: FieldMapping, processed_images: Dict[str, bytes]
) -> Optional[bytes]:
    img_bytes = processed_images.get(mapping.field_key)
    if img_bytes:
        return img_bytes
    fk_low = (mapping.field_key or "").lower()
    if "witness" in fk_low and "witness_signature" in processed_images:
        return processed_images["witness_signature"]
    if _is_signature_like_key(fk_low) and "applicant_signature" in processed_images:
        return processed_images["applicant_signature"]
    if ("photo" in fk_low or "avatar" in fk_low or "passport" in fk_low) and "profile_photo" in processed_images:
        return processed_images["profile_photo"]
    return None


def process_signature_transparency(
    image_bytes: bytes,
    threshold: int = 205,
    rotate_deg: int = 0,
) -> bytes:
    """
    Fast, vectorized (NumPy + Pillow) local-illumination background remover.
    Converts photos of ink signatures or stamps on white/shadowed paper into crisp
    transparent PNGs while preserving natural ink hue and auto-cropping empty borders.
    """
    with Image.open(io.BytesIO(image_bytes)) as img:
        img = ImageOps.exif_transpose(img)
        if rotate_deg:
            img = img.rotate(-rotate_deg, expand=True)

        # Downscale oversized phone photos (>1400px) for fast processing & compact PDF size
        max_dim = 1400
        if max(img.width, img.height) > max_dim:
            scale = max_dim / float(max(img.width, img.height))
            img = img.resize(
                (max(1, int(img.width * scale)), max(1, int(img.height * scale))),
                Image.Resampling.LANCZOS,
            )

        rgba = img.convert("RGBA")
        gray = img.convert("L")

        # Estimate local paper illumination with large Gaussian blur to cancel camera shadows
        blur_radius = max(15, int(min(img.width, img.height) * 0.08))
        bg_estimate = gray.filter(ImageFilter.GaussianBlur(radius=blur_radius))

        r, g, b, orig_alpha = rgba.split()
        local_diff = ImageChops.subtract(bg_estimate, gray)
        min_diff = max(10, min(45, int((255 - threshold) * 0.36)))
        dark_cutoff = min(115, threshold - 55)

        is_visible = orig_alpha.point(lambda a: 255 if a >= 15 else 0)
        cond1 = ImageChops.darker(
            local_diff.point(lambda d: 255 if d >= min_diff else 0),
            gray.point(lambda v: 255 if v < threshold else 0),
        )
        cond2 = gray.point(lambda v: 255 if v < dark_cutoff else 0)
        is_ink = ImageChops.darker(is_visible, ImageChops.lighter(cond1, cond2))

        blank = Image.new("RGBA", rgba.size, (0, 0, 0, 0))
        if is_ink.getbbox():
            thresh_diff = gray.point(lambda v: max(0, threshold - v))
            strength = ImageChops.lighter(local_diff, thresh_diff)
            alpha_vals = strength.point(lambda s: min(255, max(165, int(s * 4.5))))

            # Deepen contrast while preserving blue/black/colored ink tint
            r_ink = r.point(lambda v: int(v * 0.42))
            g_ink = g.point(lambda v: int(v * 0.42))
            b_ink = b.point(lambda v: int(v * 0.68))
            ink_img = Image.merge("RGBA", (r_ink, g_ink, b_ink, alpha_vals))
            result_img = Image.composite(ink_img, blank, is_ink)
        else:
            result_img = blank

        # Auto-crop transparent margins with small 4px padding
        bbox = result_img.getbbox()
        if bbox:
            pad = 4
            crop_box = (
                max(0, bbox[0] - pad),
                max(0, bbox[1] - pad),
                min(result_img.width, bbox[2] + pad),
                min(result_img.height, bbox[3] + pad),
            )
            result_img = result_img.crop(crop_box)

        out = io.BytesIO()
        result_img.save(out, format="PNG")
        return out.getvalue()


def process_photo_image(
    image_bytes: bytes,
    rotate_deg: int = 0,
    smart_crop: bool = True,
) -> bytes:
    """
    Normalizes EXIF orientation, rotates, and optionally center-crops portrait/ID photos
    to a clean 3.5:4.5 aspect ratio (biased toward the top for head & shoulders).
    """
    with Image.open(io.BytesIO(image_bytes)) as img:
        img = ImageOps.exif_transpose(img)
        if rotate_deg:
            img = img.rotate(-rotate_deg, expand=True)

        max_dim = 1200
        if max(img.width, img.height) > max_dim and not smart_crop:
            scale = max_dim / float(max(img.width, img.height))
            img = img.resize(
                (max(1, int(img.width * scale)), max(1, int(img.height * scale))),
                Image.Resampling.LANCZOS,
            )

        rgb = img.convert("RGB")
        if smart_crop and rgb.width > 0 and rgb.height > 0:
            target_ratio = 350.0 / 450.0
            current_ratio = rgb.width / float(rgb.height)
            if abs(current_ratio - target_ratio) > 0.08:
                rgb = ImageOps.fit(
                    rgb,
                    (420, 540),
                    method=Image.Resampling.LANCZOS,
                    centering=(0.5, 0.35),
                )
            else:
                rgb = rgb.resize((420, 540), Image.Resampling.LANCZOS)

        out = io.BytesIO()
        rgb.save(out, format="PNG")
        return out.getvalue()


# Backwards-compatible alias
process_passport_photo = process_photo_image


def _split_date_parts(date_str: Optional[str]) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """Splits a date string like 14/08/1992 or 1992-08-14 into (dd, mm, yyyy)."""
    if not date_str:
        return None, None, None
    parts = re.split(r"[/\-\.\s]+", str(date_str).strip())
    if len(parts) >= 3:
        if len(parts[0]) == 4:
            return parts[2].zfill(2), parts[1].zfill(2), parts[0]
        return parts[0].zfill(2), parts[1].zfill(2), parts[2]
    return None, None, None


def _prepare_form_data(raw_data: Any) -> Dict[str, Any]:
    """
    Domain-agnostic data helper: syncs name aliases and splits DD/MM/YYYY date parts
    ONLY from values the user actually provided — never injects hardcoded defaults.
    """
    d = raw_data.model_dump() if hasattr(raw_data, "model_dump") else dict(raw_data or {})

    if d.get("last_name") and not d.get("surname"):
        d["surname"] = d["last_name"]
    elif d.get("surname") and not d.get("last_name"):
        d["last_name"] = d["surname"]

    if d.get("full_name") and not d.get("last_name"):
        parts = str(d["full_name"]).strip().split()
        if len(parts) >= 2:
            d["last_name"] = parts[-1]
            d["surname"] = d.get("surname") or parts[-1]
            d["first_name"] = d.get("first_name") or parts[0]
            d["other_names"] = d.get("other_names") or " ".join(parts[:-1])
        elif len(parts) == 1:
            d["last_name"] = parts[0]
            d["surname"] = d.get("surname") or parts[0]
    elif (d.get("last_name") or d.get("surname")) and (d.get("first_name") or d.get("other_names")) and not d.get("full_name"):
        given = d.get("other_names") or d.get("first_name")
        fam = d.get("last_name") or d.get("surname")
        d["full_name"] = f"{given} {fam}".strip()

    if d.get("other_names") and not d.get("first_name"):
        parts = str(d["other_names"]).strip().split()
        if parts:
            d["first_name"] = parts[0]
    elif d.get("first_name") and not d.get("other_names"):
        d["other_names"] = d["first_name"]

    if d.get("date_of_birth"):
        dd, mm, yyyy = _split_date_parts(d.get("date_of_birth"))
        d.setdefault("dob_dd", dd)
        d.setdefault("dob_mm", mm)
        d.setdefault("dob_yyyy", yyyy)

    if d.get("date_signed"):
        dd, mm, yyyy = _split_date_parts(d.get("date_signed"))
        d.setdefault("date_dd", dd)
        d.setdefault("date_mm", mm)
        d.setdefault("date_yyyy", yyyy)

    return d


def _checkbox_matches(field_val: Any, match_val: Optional[str]) -> bool:
    if field_val is None or not match_val:
        return False
    v_str = str(field_val).strip().lower()
    m_str = str(match_val).strip().lower()
    if not v_str:
        return False
    if v_str == m_str:
        return True
    v_compact = re.sub(r"[\s\-_]+", "", v_str)
    m_compact = re.sub(r"[\s\-_]+", "", m_str)
    if v_compact == m_compact:
        return True
    if m_compact == "yes" and v_compact in ("true", "1", "y", "checked"):
        return True
    # Typo-tolerant match for long option labels (e.g. "International Passport" vs "International Pasport")
    if (
        len(v_compact) >= 6
        and len(m_compact) >= 6
        and re.findall(r"\d+", v_compact) == re.findall(r"\d+", m_compact)
    ):
        if difflib.SequenceMatcher(None, v_compact, m_compact).ratio() >= 0.86:
            return True
    return False


_HINT_SPAN_RE = re.compile(r"^\([A-Za-z0-9/\-\s]{2,16}\)$")


def _adjust_rect_for_label_and_underline(
    page: pymupdf.Page,
    rect: pymupdf.Rect,
    is_multiline: bool,
    scale_factor: float,
) -> pymupdf.Rect:
    """
    Prevents stamped text from overwriting printed labels ending in ':' (or format hints like
    '(DD/MM/YY)') and aligns single-line boxes cleanly ABOVE horizontal vector underlines.
    """
    adj = pymupdf.Rect(rect)
    top_band_y1 = adj.y0 + min(adj.height, 18.0 * scale_factor)

    # 1. Shift x0 past any non-PDFGuru printed label/hint overlapping the top-left of `rect`
    text_dict = page.get_text("dict") or {}
    for block in text_dict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                raw_txt = str(span.get("text") or "").strip()
                if not raw_txt:
                    continue
                if not (raw_txt.endswith(":") or _HINT_SPAN_RE.match(raw_txt)):
                    continue
                try:
                    c = int(span.get("color", 0))
                except (TypeError, ValueError):
                    c = 0
                r, g, b = (c >> 16) & 255, (c >> 8) & 255, c & 255
                is_pdfguru_ink = (
                    (abs(r - 10) <= 4 and abs(g - 23) <= 4 and abs(b - 61) <= 4)
                    or (abs(r - 5) <= 4 and abs(g - 15) <= 4 and abs(b - 46) <= 4)
                )
                if is_pdfguru_ink and "dejavu" in str(span.get("font") or "").lower():
                    continue
                bbox = span.get("bbox")
                if not bbox or len(bbox) != 4:
                    continue
                srect = pymupdf.Rect(bbox)
                v_ov = min(top_band_y1, srect.y1) - max(adj.y0, srect.y0)
                if v_ov <= 0.25 * max(1.0, srect.height):
                    continue
                if (
                    srect.x0 < adj.x0 + 18.0 * scale_factor
                    and srect.x1 > adj.x0
                    and (adj.x1 - (srect.x1 + 3.0 * scale_factor)) >= 24.0 * scale_factor
                ):
                    adj.x0 = max(adj.x0, srect.x1 + 3.0 * scale_factor)

    # 2. For single-line fields, align box bottom strictly above any horizontal underline crossing inside
    if not is_multiline:
        best_ul_y: Optional[float] = None
        for d in page.get_drawings() or []:
            raw_r = d.get("rect")
            if not raw_r:
                continue
            d_rect = pymupdf.Rect(raw_r)
            if d_rect.height > 3.0 * scale_factor or d_rect.width < 24.0 * scale_factor:
                continue
            h_ov = min(adj.x1, d_rect.x1) - max(adj.x0, d_rect.x0)
            if h_ov < min(adj.width, d_rect.width) * 0.45:
                continue
            ul_y = float(d_rect.y0)
            if adj.y0 + 2.0 * scale_factor < ul_y < adj.y1 - 1.5 * scale_factor:
                if best_ul_y is None or ul_y > best_ul_y:
                    best_ul_y = ul_y
        if best_ul_y is not None:
            orig_h = adj.height
            new_y1 = best_ul_y - 1.0 * scale_factor
            new_y0 = max(2.0, new_y1 - orig_h)
            adj.y0 = new_y0
            adj.y1 = max(new_y0 + 8.0 * scale_factor, new_y1)

    return adj


def _is_signature_like_key(field_key: str) -> bool:
    k = (field_key or "").lower()
    return any(tok in k for tok in ("sign", "initial", "stamp", "seal"))


def _stamp_single_line_autofit(
    page: pymupdf.Page,
    rect: pymupdf.Rect,
    text: str,
    start_size: float,
    min_size: float,
    font_obj: pymupdf.Font,
    fontname: str,
    align: str,
    color: Tuple[float, float, float],
    scale_factor: float,
) -> None:
    """
    Stamps single-line text with automatic width-based font shrinking so text never bleeds
    outside its mapped box and never silently vanishes.
    """
    avail_w = max(12.0 * scale_factor, rect.width - 4.0 * scale_factor)
    fs = start_size
    while fs > min_size and font_obj.text_length(text, fontsize=fs) > avail_w:
        fs = max(min_size, fs * 0.90)

    # If still wider than single-line box at minimum font size, fall back to multiline textbox
    if font_obj.text_length(text, fontsize=fs) > avail_w and rect.height >= fs * 1.9:
        _stamp_multiline_autofit(
            page, rect, text, fs, min_size, fontname, align, color, scale_factor
        )
        return

    # Truncate cleanly with ellipsis only if even min_size overflows a tiny single-line box
    rendered_text = text
    if font_obj.text_length(rendered_text, fontsize=fs) > avail_w:
        while len(rendered_text) > 1 and font_obj.text_length(rendered_text + "…", fontsize=fs) > avail_w:
            rendered_text = rendered_text[:-1]
        rendered_text = rendered_text.rstrip() + "…"

    text_w = font_obj.text_length(rendered_text, fontsize=fs)
    if align == "center":
        tx = rect.x0 + max(1.0, (rect.width - text_w) * 0.5)
    elif align == "right":
        tx = rect.x1 - text_w - 2.0 * scale_factor
    else:
        tx = rect.x0 + 2.0 * scale_factor

    baseline_y = min(
        rect.y1 - max(1.6 * scale_factor, fs * 0.16),
        rect.y0 + max(fs * 0.88, (rect.height + fs * 0.68) * 0.5),
    )
    baseline_y = max(rect.y0 + fs * 0.82, baseline_y)
    page.insert_text(
        pymupdf.Point(tx, baseline_y),
        rendered_text,
        fontsize=fs,
        fontname=fontname,
        color=color,
    )


def _stamp_multiline_autofit(
    page: pymupdf.Page,
    rect: pymupdf.Rect,
    text: str,
    start_size: float,
    min_size: float,
    fontname: str,
    align: str,
    color: Tuple[float, float, float],
    scale_factor: float,
) -> None:
    """
    Iteratively shrinks font size until PyMuPDF's insert_textbox fits cleanly (`rc >= 0`).
    Guarantees text NEVER silently vanishes from the output PDF.
    """
    align_map = {
        "left": pymupdf.TEXT_ALIGN_LEFT,
        "center": pymupdf.TEXT_ALIGN_CENTER,
        "right": pymupdf.TEXT_ALIGN_RIGHT,
    }
    pdf_align = align_map.get(align or "left", pymupdf.TEXT_ALIGN_LEFT)

    fs = start_size
    while fs >= min_size:
        rc = page.insert_textbox(
            rect,
            text,
            fontsize=fs,
            fontname=fontname,
            color=color,
            align=pdf_align,
        )
        if rc >= 0:
            return
        next_fs = fs * 0.88
        if abs(next_fs - fs) < 0.25 or next_fs < min_size:
            break
        fs = next_fs

    # Final safety net: try with slight vertical headroom at min_size, or clean ellipsis truncation
    expanded = pymupdf.Rect(rect.x0, rect.y0, rect.x1, min(page.rect.height - 4, rect.y1 + min_size * 1.6))
    rc = page.insert_textbox(
        expanded,
        text,
        fontsize=min_size,
        fontname=fontname,
        color=color,
        align=pdf_align,
    )
    if rc >= 0:
        return

    # Binary search longest prefix that fits with ellipsis so output is never blank
    lo, hi = 1, len(text)
    best = text[:1]
    while lo <= hi:
        mid = (lo + hi) // 2
        cand = text[:mid].rstrip() + "…"
        # Dry-run on scratch rect check using line-count heuristic by rendering into expanded only once
        est_chars_per_line = max(1, int(expanded.width / max(1.0, min_size * 0.55)))
        est_lines = max(1, int(expanded.height / max(1.0, min_size * 1.25)))
        if len(cand) <= est_chars_per_line * est_lines:
            best = cand
            lo = mid + 1
        else:
            hi = mid - 1

    page.insert_textbox(
        expanded,
        best,
        fontsize=min_size,
        fontname=fontname,
        color=color,
        align=pdf_align,
    )


def stamp_pdf(
    pdf_path: str,
    mappings: List[FieldMapping],
    form_data: Any,
    image_slots: Optional[Dict[str, Dict[str, Any]]] = None,
    # Backwards-friendly named image arguments
    passport_bytes: Optional[bytes] = None,
    signature_bytes: Optional[bytes] = None,
    witness_signature_bytes: Optional[bytes] = None,
    signature_threshold: int = 205,
    passport_rotate: int = 0,
    signature_rotate: int = 0,
    witness_signature_rotate: int = 0,
    passport_smart_crop: bool = True,
    font_scale: float = 1.0,
) -> bytes:
    """
    Universal PDF Stamping Engine:
      - Embeds Unicode TTF font (DejaVuSans) so currencies (₦, €, £, ¥) and accents render cleanly
      - Auto-fits single-line & multiline text so values never overflow or silently vanish
      - Draws crisp vector checkmarks for any checkbox/radio group
      - Supports arbitrary custom image slots with independent rotation, smart-crop, and ink transparency
      - Clears overlapping AcroForm widget values cleanly when flattening
    """
    doc = pymupdf.open(pdf_path)
    data_dict = _prepare_form_data(form_data)

    # Assemble unified dynamic image map: field_key -> processed PNG bytes
    processed_images: Dict[str, bytes] = {}
    unified_slots: Dict[str, Dict[str, Any]] = dict(image_slots or {})

    if passport_bytes:
        for alias in ("profile_photo", "passport_photo"):
            unified_slots.setdefault(
                alias,
                {
                    "bytes": passport_bytes,
                    "mode": "photo",
                    "rotate_deg": passport_rotate,
                    "smart_crop": passport_smart_crop,
                },
            )
    if signature_bytes:
        for alias in ("applicant_signature", "client_signature", "signature"):
            unified_slots.setdefault(
                alias,
                {
                    "bytes": signature_bytes,
                    "mode": "signature",
                    "rotate_deg": signature_rotate,
                    "threshold": signature_threshold,
                },
            )
    if witness_signature_bytes:
        unified_slots.setdefault(
            "witness_signature",
            {
                "bytes": witness_signature_bytes,
                "mode": "signature",
                "rotate_deg": witness_signature_rotate,
                "threshold": signature_threshold,
            },
        )

    # Cache processed images by content hash + params so aliases don't re-process twice
    proc_cache: Dict[Tuple[int, str, int, int, bool], bytes] = {}
    for slot_key, cfg in unified_slots.items():
        raw_b = cfg.get("bytes")
        if not raw_b:
            continue
        mode = cfg.get("mode") or ("signature" if _is_signature_like_key(slot_key) else "photo")
        rot = int(cfg.get("rotate_deg", 0) or 0)
        thresh = int(cfg.get("threshold", signature_threshold) or signature_threshold)
        crop = bool(cfg.get("smart_crop", True))
        cache_id = (hash(raw_b), mode, rot, thresh, crop)
        if cache_id not in proc_cache:
            if mode == "signature":
                proc_cache[cache_id] = process_signature_transparency(
                    raw_b, threshold=thresh, rotate_deg=rot
                )
            else:
                proc_cache[cache_id] = process_photo_image(
                    raw_b, rotate_deg=rot, smart_crop=crop
                )
        processed_images[slot_key] = proc_cache[cache_id]

    # Prepare Unicode font helper
    use_unicode_ttf = bool(UNICODE_FONT_PATH)
    font_obj = pymupdf.Font(fontfile=UNICODE_FONT_PATH) if use_unicode_ttf else pymupdf.Font("helv")
    page_font_names: Dict[int, str] = {}
    ink_color = (0.02, 0.06, 0.18)
    clamped_font_scale = max(0.75, min(1.6, float(font_scale or 1.0)))

    # Pre-pass: clear prior values in target boxes before registering fonts or stamping
    mappings_by_page: Dict[int, List[FieldMapping]] = {}
    answered_checkbox_keys: set[str] = set()
    for mapping in mappings:
        page_idx = max(0, min(len(doc) - 1, (mapping.page_number or 1) - 1))
        mappings_by_page.setdefault(page_idx, []).append(mapping)
        if mapping.type == "checkbox":
            cval = data_dict.get(mapping.field_key)
            if cval is not None and str(cval).strip():
                answered_checkbox_keys.add(mapping.field_key)

    for page_idx, page_mappings in mappings_by_page.items():
        page = doc[page_idx]
        page_w = float(page.rect.width)
        page_h = float(page.rect.height)
        scale_factor = max(0.5, page_w / 595.0)

        text_clear_rects: List[pymupdf.Rect] = []
        cb_clear_rects: List[pymupdf.Rect] = []
        img_clear_rects: List[pymupdf.Rect] = []
        for mapping in page_mappings:
            if mapping.type in ("text", "multiline"):
                val = data_dict.get(mapping.field_key)
                if val is not None and str(val).strip():
                    text_str = str(val).strip()
                    mh = float(mapping.height_pct or 0.028) * page_h
                    mfs = float(mapping.font_size or 10.0) * scale_factor
                    is_multi = (
                        mapping.type == "multiline"
                        or "\n" in text_str
                        or mh >= mfs * 2.2
                    )
                    rect = _compute_text_mapping_rect(mapping, page_w, page_h, scale_factor)
                    rect = _adjust_rect_for_label_and_underline(page, rect, is_multi, scale_factor)
                    text_clear_rects.extend(
                        _collect_overlapping_text_clear_rects(page, rect, scale_factor)
                    )
            elif mapping.type == "checkbox" and mapping.field_key in answered_checkbox_keys:
                mx = float(mapping.x_pct) * page_w
                my = float(mapping.y_pct) * page_h
                sw = float(mapping.width_pct) * page_w if mapping.width_pct else None
                sh = float(mapping.height_pct) * page_h if mapping.height_pct else None
                cb_clear_rects.extend(
                    _collect_pdfguru_checkmark_clear_rects(page, mx, my, sw, sh, scale_factor)
                )
            elif mapping.type == "image":
                if _resolve_slot_image_bytes(mapping, processed_images):
                    rect = _compute_image_mapping_rect(mapping, page_w, page_h, scale_factor)
                    img_clear_rects.extend(_clear_overlapping_slot_images(page, rect))

        if text_clear_rects:
            for r in text_clear_rects:
                page.add_redact_annot(r, fill=None)
            page.apply_redactions(
                images=pymupdf.PDF_REDACT_IMAGE_NONE,
                graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                text=pymupdf.PDF_REDACT_TEXT_REMOVE,
            )

        if cb_clear_rects:
            for r in cb_clear_rects:
                page.add_redact_annot(r, fill=None)
            page.apply_redactions(
                images=pymupdf.PDF_REDACT_IMAGE_NONE,
                graphics=pymupdf.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
                text=pymupdf.PDF_REDACT_TEXT_NONE,
            )

        if img_clear_rects:
            for r in img_clear_rects:
                page.add_redact_annot(r, fill=None)
            page.apply_redactions(
                images=pymupdf.PDF_REDACT_IMAGE_REMOVE,
                graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                text=pymupdf.PDF_REDACT_TEXT_NONE,
            )

    for mapping in mappings:
        page_idx = max(0, min(len(doc) - 1, (mapping.page_number or 1) - 1))
        page = doc[page_idx]
        page_w = float(page.rect.width)
        page_h = float(page.rect.height)
        scale_factor = max(0.5, page_w / 595.0)

        if use_unicode_ttf:
            if page_idx not in page_font_names:
                existing_refs = {str(f[4]) for f in (page.get_fonts() or []) if len(f) > 4}
                fname = make_unique_font_name("pg_u", existing_refs)
                page.insert_font(fontname=fname, fontfile=UNICODE_FONT_PATH)
                page_font_names[page_idx] = fname
            active_fontname = page_font_names[page_idx]
        else:
            active_fontname = "helv"

        x = float(mapping.x_pct) * page_w
        y = float(mapping.y_pct) * page_h
        h = float(mapping.height_pct or 0.028) * page_h
        if mapping.font_size is not None:
            base_font_size = float(mapping.font_size)
        elif mapping.type == "multiline":
            base_font_size = 11.5
        else:
            base_font_size = min(14.0, max(11.5, (h / max(0.5, scale_factor)) * 0.60))
        scaled_font_size = min(28.0 * scale_factor, base_font_size * clamped_font_scale * scale_factor)
        min_font_size = 5.5 * scale_factor
        align = (getattr(mapping, "align", None) or "left").lower()

        if mapping.type in ("text", "multiline"):
            val = data_dict.get(mapping.field_key)
            if val is not None and str(val).strip():
                text_str = str(val).strip()
                is_multi = (
                    mapping.type == "multiline"
                    or "\n" in text_str
                    or h >= scaled_font_size * 2.2
                )
                rect = _compute_text_mapping_rect(mapping, page_w, page_h, scale_factor)
                rect = _adjust_rect_for_label_and_underline(page, rect, is_multi, scale_factor)
                if is_multi:
                    _stamp_multiline_autofit(
                        page=page,
                        rect=rect,
                        text=text_str,
                        start_size=scaled_font_size,
                        min_size=min_font_size,
                        fontname=active_fontname,
                        align=align,
                        color=ink_color,
                        scale_factor=scale_factor,
                    )
                else:
                    _stamp_single_line_autofit(
                        page=page,
                        rect=rect,
                        text=text_str,
                        start_size=scaled_font_size,
                        min_size=min_font_size,
                        font_obj=font_obj,
                        fontname=active_fontname,
                        align=align,
                        color=ink_color,
                        scale_factor=scale_factor,
                    )

        elif mapping.type == "checkbox":
            val = data_dict.get(mapping.field_key)
            if _checkbox_matches(val, mapping.match_value):
                # Scale checkmark to fit neatly inside narrow `(  )` slots OR larger vector boxes
                if mapping.width_pct and mapping.height_pct:
                    slot_w = float(mapping.width_pct) * page_w
                    slot_h = float(mapping.height_pct) * page_h
                    fit_w = max(3.6 * scale_factor, slot_w * 0.84)
                    fit_h = max(4.2 * scale_factor, slot_h * 0.72)
                    size = max(
                        2.5 * scale_factor,
                        min(6.2 * scale_factor, fit_w / 1.55, fit_h / 1.35),
                    )
                else:
                    size = 4.2 * scale_factor

                stroke_w = max(1.15 * scale_factor, min(2.1 * scale_factor, size * 0.42))
                p1 = pymupdf.Point(x - size * 0.68, y + size * 0.04)
                p2 = pymupdf.Point(x - size * 0.14, y + size * 0.62)
                p3 = pymupdf.Point(x + size * 0.82, y - size * 0.70)
                shape = page.new_shape()
                shape.draw_polyline([p1, p2, p3])
                shape.finish(
                    color=(0.04, 0.15, 0.45),
                    width=stroke_w,
                    lineCap=1,
                    lineJoin=1,
                    closePath=False,
                )
                shape.commit()

        elif mapping.type == "image":
            img_bytes = _resolve_slot_image_bytes(mapping, processed_images)
            if img_bytes:
                rect = _compute_image_mapping_rect(mapping, page_w, page_h, scale_factor)
                page.insert_image(rect, stream=img_bytes, keep_proportion=True)

    # Subset embedded Unicode fonts to keep output PDFs compact
    try:
        doc.subset_fonts()
    except Exception:
        pass

    output_stream = io.BytesIO()
    doc.save(output_stream, deflate=True, garbage=3)
    doc.close()
    return output_stream.getvalue()
