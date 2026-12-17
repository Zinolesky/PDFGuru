import base64
import io
import math
from typing import Any, Dict, List, Optional, Tuple

import pymupdf
from PIL import Image

from pdf_service import (
    UNICODE_FONT_PATH,
    make_unique_font_name,
    process_signature_transparency,
)


def _hex_to_rgb01(hex_str: Optional[str], default: Tuple[float, float, float] = (0.0, 0.0, 0.0)) -> Tuple[float, float, float]:
    clean = str(hex_str or "").strip().lstrip("#")
    if len(clean) == 3 and all(c in "0123456789abcdefABCDEF" for c in clean):
        clean = "".join(c * 2 for c in clean)
    if len(clean) != 6:
        return default
    try:
        r = int(clean[0:2], 16) / 255.0
        g = int(clean[2:4], 16) / 255.0
        b = int(clean[4:6], 16) / 255.0
        return (r, g, b)
    except ValueError:
        return default


def _int_color_to_hex(color_int: Any) -> str:
    try:
        val = int(color_int) & 0xFFFFFF
        return f"#{val:06x}"
    except (TypeError, ValueError):
        return "#0f172a"


def _sample_span_bg_hex(pix: pymupdf.Pixmap, rect: pymupdf.Rect) -> str:
    """Samples bright perimeter pixels around a span rectangle to estimate paper/background color."""
    if pix.width < 4 or pix.height < 4 or pix.n < 3:
        return "#ffffff"

    x0 = max(0, min(pix.width - 1, int(rect.x0)))
    y0 = max(0, min(pix.height - 1, int(rect.y0)))
    x1 = max(0, min(pix.width - 1, int(rect.x1)))
    y1 = max(0, min(pix.height - 1, int(rect.y1)))

    xs = [max(0, x0 - 1), min(pix.width - 1, x1 + 1), max(0, min(pix.width - 1, (x0 + x1) // 2))]
    ys = [max(0, y0 - 1), min(pix.height - 1, y1 + 1)]

    samples: List[Tuple[int, int, int]] = []
    raw = pix.samples
    stride = pix.stride
    n = pix.n
    for py in ys:
        for px in xs:
            idx = py * stride + px * n
            if idx + 2 < len(raw):
                samples.append((raw[idx], raw[idx + 1], raw[idx + 2]))

    if not samples:
        return "#ffffff"

    # Prefer lightest half of perimeter samples to avoid picking glyph strokes
    samples.sort(key=lambda c: c[0] + c[1] + c[2], reverse=True)
    top = samples[: max(1, len(samples) // 2)]
    r = round(sum(c[0] for c in top) / len(top))
    g = round(sum(c[1] for c in top) / len(top))
    b = round(sum(c[2] for c in top) / len(top))
    return f"#{r:02x}{g:02x}{b:02x}"


def extract_page_text_spans(pdf_bytes: bytes, page_number: int = 1) -> Dict[str, Any]:
    """Extracts clickable/editable text spans with normalized rects and sampled background colors."""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        page_count = len(doc)
        if page_count == 0:
            return {"page_number": 1, "page_count": 0, "width": 595.0, "height": 842.0, "spans": []}

        target_page = max(1, min(page_count, int(page_number or 1)))
        page = doc[target_page - 1]
        pw = max(1.0, float(page.rect.width))
        ph = max(1.0, float(page.rect.height))

        pix = page.get_pixmap(matrix=pymupdf.Matrix(1, 1), alpha=False)
        text_dict = page.get_text("dict")

        spans_out: List[Dict[str, Any]] = []
        idx_counter = 0
        for block in text_dict.get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    raw_text = span.get("text") or ""
                    if not raw_text.strip():
                        continue
                    bbox = span.get("bbox")
                    if not bbox or len(bbox) != 4:
                        continue
                    x0, y0, x1, y1 = [float(v) for v in bbox]
                    if x1 <= x0 or y1 <= y0:
                        continue

                    idx_counter += 1
                    span_rect = pymupdf.Rect(x0, y0, x1, y1)
                    font_size = round(max(5.0, float(span.get("size") or 10.0)), 2)
                    flags = int(span.get("flags") or 0)
                    font_name = str(span.get("font") or "")
                    is_bold = bool(flags & 16) or ("bold" in font_name.lower())

                    spans_out.append(
                        {
                            "id": f"span_{target_page}_{idx_counter}",
                            "text": raw_text.strip(),
                            "x_pct": round(max(0.0, min(1.0, x0 / pw)), 4),
                            "y_pct": round(max(0.0, min(1.0, y0 / ph)), 4),
                            "w_pct": round(max(0.005, min(1.0, (x1 - x0) / pw)), 4),
                            "h_pct": round(max(0.008, min(1.0, (y1 - y0) / ph)), 4),
                            "font_size": font_size,
                            "is_bold": is_bold,
                            "color_hex": _int_color_to_hex(span.get("color", 0)),
                            "bg_color_hex": _sample_span_bg_hex(pix, span_rect),
                        }
                    )

        return {
            "page_number": target_page,
            "page_count": page_count,
            "width": round(pw, 2),
            "height": round(ph, 2),
            "spans": spans_out,
        }
    finally:
        doc.close()


def _decode_data_url(data_url: Optional[str]) -> Optional[bytes]:
    if not data_url or not isinstance(data_url, str):
        return None
    raw = data_url.strip()
    if "," in raw and raw.lower().startswith("data:"):
        raw = raw.split(",", 1)[1]
    try:
        return base64.b64decode(raw, validate=False)
    except Exception:
        return None


def _norm_rect_to_pdf(edit: Dict[str, Any], pw: float, ph: float) -> pymupdf.Rect:
    x_pct = max(0.0, min(1.0, float(edit.get("x_pct") or 0.0)))
    y_pct = max(0.0, min(1.0, float(edit.get("y_pct") or 0.0)))
    w_pct = max(0.005, min(1.0, float(edit.get("w_pct") or 0.1)))
    h_pct = max(0.005, min(1.0, float(edit.get("h_pct") or 0.03)))
    x0 = x_pct * pw
    y0 = y_pct * ph
    x1 = min(pw, max(x0 + 2.0, (x_pct + w_pct) * pw))
    y1 = min(ph, max(y0 + 2.0, (y_pct + h_pct) * ph))
    return pymupdf.Rect(x0, y0, x1, y1)


def _insert_fitted_text(
    page: pymupdf.Page,
    rect: pymupdf.Rect,
    text: str,
    *,
    font_size: float,
    color: Tuple[float, float, float],
    align: str = "left",
    fontname: Optional[str] = None,
) -> None:
    align_map = {
        "left": pymupdf.TEXT_ALIGN_LEFT,
        "center": pymupdf.TEXT_ALIGN_CENTER,
        "right": pymupdf.TEXT_ALIGN_RIGHT,
    }
    align_flag = align_map.get(align, pymupdf.TEXT_ALIGN_LEFT)
    font_kwargs: Dict[str, Any] = (
        {"fontname": fontname or make_unique_font_name("pg_ed"), "fontfile": UNICODE_FONT_PATH}
        if UNICODE_FONT_PATH
        else {"fontname": "helv"}
    )

    cur_fs = max(5.0, min(72.0, float(font_size or 11.0)))
    # Give a tiny vertical slack for single-line replacements whose span box is tight
    expanded = pymupdf.Rect(rect.x0, rect.y0, min(page.rect.width, rect.x1 + 2.0), min(page.rect.height, rect.y1 + 3.0))

    while cur_fs >= 5.0:
        rc = page.insert_textbox(
            expanded,
            text,
            fontsize=cur_fs,
            color=color,
            align=align_flag,
            overlay=True,
            **font_kwargs,
        )
        if rc >= 0:
            return
        cur_fs = round(cur_fs - 0.8, 1)

    # Last-resort baseline draw so text is never silently dropped
    baseline_y = min(page.rect.height - 2.0, rect.y0 + max(7.0, rect.height * 0.78))
    page.insert_text(
        pymupdf.Point(rect.x0, baseline_y),
        text.replace("\n", " "),
        fontsize=max(6.0, min(14.0, float(font_size or 10.0))),
        color=color,
        overlay=True,
        **font_kwargs,
    )


def apply_pdf_edits(
    pdf_bytes: bytes,
    edits: List[Dict[str, Any]],
    uploaded_images: Optional[Dict[str, bytes]] = None,
) -> bytes:
    """
    Applies a batch of edits onto a PDF:
      - Pass 1: True redactions (`redact`, `text_replace`) via `apply_redactions()`.
      - Pass 2: Replacement text, text boxes, ink polylines, highlights, shapes, and images.
    """
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    images_map = uploaded_images or {}

    try:
        edits_by_page: Dict[int, List[Dict[str, Any]]] = {}
        for edit in edits or []:
            if not isinstance(edit, dict):
                continue
            p_num = max(1, min(len(doc), int(edit.get("page_number") or 1)))
            edits_by_page.setdefault(p_num, []).append(edit)

        for p_num, page_edits in edits_by_page.items():
            page = doc[p_num - 1]
            pw = float(page.rect.width)
            ph = float(page.rect.height)

            # Pass 1: Redactions first so underlying text/pixels are permanently removed
            has_redactions = False
            for edit in page_edits:
                kind = edit.get("kind")
                if kind == "redact":
                    rect = _norm_rect_to_pdf(edit, pw, ph)
                    fill_rgb = _hex_to_rgb01(edit.get("fill_color"), default=(0.0, 0.0, 0.0))
                    page.add_redact_annot(rect, fill=fill_rgb)
                    has_redactions = True
                elif kind == "text_replace":
                    rect = _norm_rect_to_pdf(edit, pw, ph)
                    bg_rgb = _hex_to_rgb01(edit.get("bg_color"), default=(1.0, 1.0, 1.0))
                    page.add_redact_annot(rect, fill=bg_rgb)
                    has_redactions = True

            if has_redactions:
                page.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_PIXELS)

            existing_refs = {str(f[4]) for f in (page.get_fonts() or []) if len(f) > 4}
            page_fontname = (
                make_unique_font_name("pg_ed", existing_refs) if UNICODE_FONT_PATH else "helv"
            )

            # Pass 2: Replacement text & overlay annotations
            for edit in page_edits:
                kind = edit.get("kind")

                if kind == "text_replace":
                    new_text = str(edit.get("text") or "")
                    if not new_text:
                        continue
                    rect = _norm_rect_to_pdf(edit, pw, ph)
                    color_rgb = _hex_to_rgb01(edit.get("color"), default=(0.06, 0.09, 0.16))
                    _insert_fitted_text(
                        page,
                        rect,
                        new_text,
                        font_size=float(edit.get("font_size") or 10.5),
                        color=color_rgb,
                        align=str(edit.get("align") or "left"),
                        fontname=page_fontname,
                    )

                elif kind == "text":
                    txt = str(edit.get("text") or "")
                    if not txt.strip():
                        continue
                    rect = _norm_rect_to_pdf(edit, pw, ph)
                    bg_hex = edit.get("bg_color")
                    if bg_hex:
                        shape = page.new_shape()
                        shape.draw_rect(rect)
                        shape.finish(color=None, fill=_hex_to_rgb01(bg_hex, default=(1.0, 1.0, 1.0)))
                        shape.commit()
                    color_rgb = _hex_to_rgb01(edit.get("color"), default=(0.06, 0.09, 0.16))
                    _insert_fitted_text(
                        page,
                        rect,
                        txt,
                        font_size=float(edit.get("font_size") or 12.0),
                        color=color_rgb,
                        align=str(edit.get("align") or "left"),
                        fontname=page_fontname,
                    )

                elif kind == "ink":
                    raw_pts = edit.get("points") or []
                    pts = [
                        pymupdf.Point(
                            max(0.0, min(1.0, float(pt[0]))) * pw,
                            max(0.0, min(1.0, float(pt[1]))) * ph,
                        )
                        for pt in raw_pts
                        if isinstance(pt, (list, tuple)) and len(pt) >= 2
                    ]
                    if len(pts) < 2:
                        continue
                    shape = page.new_shape()
                    shape.draw_polyline(pts)
                    shape.finish(
                        color=_hex_to_rgb01(edit.get("color"), default=(0.06, 0.09, 0.16)),
                        width=max(0.5, min(24.0, float(edit.get("stroke_width") or 2.2))),
                        stroke_opacity=max(0.1, min(1.0, float(edit.get("opacity") or 1.0))),
                        lineCap=1,
                        lineJoin=1,
                    )
                    shape.commit()

                elif kind == "highlight":
                    rect = _norm_rect_to_pdf(edit, pw, ph)
                    shape = page.new_shape()
                    shape.draw_rect(rect)
                    shape.finish(
                        color=None,
                        fill=_hex_to_rgb01(edit.get("color"), default=(0.98, 0.80, 0.08)),
                        fill_opacity=max(0.1, min(0.85, float(edit.get("opacity") or 0.35))),
                    )
                    shape.commit()

                elif kind in ("rect", "ellipse"):
                    rect = _norm_rect_to_pdf(edit, pw, ph)
                    shape = page.new_shape()
                    if kind == "rect":
                        shape.draw_rect(rect)
                    else:
                        shape.draw_oval(rect)
                    stroke_rgb = _hex_to_rgb01(edit.get("color"), default=(0.94, 0.27, 0.27))
                    fill_rgb = (
                        _hex_to_rgb01(edit.get("fill_color"))
                        if edit.get("fill_color")
                        else None
                    )
                    opacity = max(0.1, min(1.0, float(edit.get("opacity") or 1.0)))
                    shape.finish(
                        color=stroke_rgb,
                        fill=fill_rgb,
                        width=max(0.5, min(20.0, float(edit.get("stroke_width") or 2.0))),
                        stroke_opacity=opacity,
                        fill_opacity=opacity * 0.35 if fill_rgb is not None else 1.0,
                    )
                    shape.commit()

                elif kind in ("line", "arrow"):
                    x1 = max(0.0, min(1.0, float(edit.get("x1_pct") if edit.get("x1_pct") is not None else (edit.get("x_pct") or 0.0)))) * pw
                    y1 = max(0.0, min(1.0, float(edit.get("y1_pct") if edit.get("y1_pct") is not None else (edit.get("y_pct") or 0.0)))) * ph
                    x2 = max(0.0, min(1.0, float(edit.get("x2_pct") if edit.get("x2_pct") is not None else ((edit.get("x_pct") or 0.0) + (edit.get("w_pct") or 0.1))))) * pw
                    y2 = max(0.0, min(1.0, float(edit.get("y2_pct") if edit.get("y2_pct") is not None else ((edit.get("y_pct") or 0.0) + (edit.get("h_pct") or 0.0))))) * ph
                    p1 = pymupdf.Point(x1, y1)
                    p2 = pymupdf.Point(x2, y2)
                    stroke_rgb = _hex_to_rgb01(edit.get("color"), default=(0.94, 0.27, 0.27))
                    stroke_w = max(0.8, min(18.0, float(edit.get("stroke_width") or 2.2)))
                    opacity = max(0.1, min(1.0, float(edit.get("opacity") or 1.0)))

                    shape = page.new_shape()
                    shape.draw_line(p1, p2)
                    shape.finish(
                        color=stroke_rgb,
                        width=stroke_w,
                        stroke_opacity=opacity,
                        lineCap=1,
                    )
                    if kind == "arrow":
                        dx = x2 - x1
                        dy = y2 - y1
                        length = math.hypot(dx, dy)
                        if length > 2.0:
                            ux, uy = dx / length, dy / length
                            head_len = min(length * 0.45, max(8.0, stroke_w * 4.2))
                            head_half_w = head_len * 0.52
                            bx = x2 - ux * head_len
                            by = y2 - uy * head_len
                            left_pt = pymupdf.Point(bx - uy * head_half_w, by + ux * head_half_w)
                            right_pt = pymupdf.Point(bx + uy * head_half_w, by - ux * head_half_w)
                            shape.draw_polyline([p2, left_pt, right_pt])
                            shape.finish(
                                color=stroke_rgb,
                                fill=stroke_rgb,
                                width=0.5,
                                closePath=True,
                                stroke_opacity=opacity,
                                fill_opacity=opacity,
                            )
                    shape.commit()

                elif kind == "image":
                    img_id = str(edit.get("image_id") or "")
                    img_bytes = images_map.get(img_id) or _decode_data_url(edit.get("data_url"))
                    if not img_bytes:
                        continue
                    if edit.get("make_transparent"):
                        img_bytes = process_signature_transparency(img_bytes)
                    rect = _norm_rect_to_pdf(edit, pw, ph)
                    page.insert_image(rect, stream=img_bytes, keep_proportion=True, overlay=True)

        return doc.tobytes(garbage=3, deflate=True)
    finally:
        doc.close()


def compress_pdf_bytes(pdf_bytes: bytes, level: str = "balanced") -> Dict[str, Any]:
    """Compresses a PDF via structural garbage collection and optional image downsampling."""
    presets = {
        "light": (2200, 84),
        "balanced": (1500, 70),
        "extreme": (1050, 48),
    }
    max_dim, quality = presets.get((level or "balanced").lower(), presets["balanced"])
    orig_size = len(pdf_bytes)

    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        processed_xrefs: set[int] = set()
        for page in doc:
            for img_tuple in page.get_images(full=True):
                xref = int(img_tuple[0])
                smask = int(img_tuple[1] or 0)
                if xref in processed_xrefs or smask != 0:
                    continue
                processed_xrefs.add(xref)
                try:
                    extracted = doc.extract_image(xref)
                    raw_img = extracted.get("image")
                    w = int(extracted.get("width") or 0)
                    h = int(extracted.get("height") or 0)
                    if not raw_img or w < 80 or h < 80:
                        continue
                    with Image.open(io.BytesIO(raw_img)) as im:
                        if im.mode in ("RGBA", "LA", "PA"):
                            continue
                        if im.mode != "RGB":
                            im = im.convert("RGB")
                        if max(im.width, im.height) > max_dim:
                            scale = max_dim / float(max(im.width, im.height))
                            im = im.resize(
                                (max(1, int(im.width * scale)), max(1, int(im.height * scale))),
                                Image.Resampling.LANCZOS,
                            )
                        buf = io.BytesIO()
                        im.save(buf, format="JPEG", quality=quality, optimize=True)
                        jpg_bytes = buf.getvalue()
                    if len(jpg_bytes) < len(raw_img):
                        page.replace_image(xref, stream=jpg_bytes)
                except Exception:
                    continue

        out_bytes = doc.tobytes(garbage=4, deflate=True, clean=True)
    finally:
        doc.close()

    if len(out_bytes) >= orig_size:
        lossless_doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
        try:
            lossless_bytes = lossless_doc.tobytes(garbage=4, deflate=True)
        finally:
            lossless_doc.close()
        if len(lossless_bytes) < orig_size:
            out_bytes = lossless_bytes
        else:
            out_bytes = pdf_bytes

    return {
        "bytes": out_bytes,
        "original_size": orig_size,
        "compressed_size": len(out_bytes),
    }


def protect_pdf_bytes(
    pdf_bytes: bytes,
    user_password: str,
    owner_password: Optional[str] = None,
    allow_print: bool = True,
    allow_copy: bool = False,
    allow_modify: bool = False,
) -> bytes:
    """Encrypts a PDF with AES-256 and configured user/owner permissions."""
    if not user_password:
        raise ValueError("Password is required")

    perms = int(getattr(pymupdf, "PDF_PERM_ACCESSIBILITY", 0))
    if allow_print:
        perms |= int(getattr(pymupdf, "PDF_PERM_PRINT", 4))
    if allow_copy:
        perms |= int(getattr(pymupdf, "PDF_PERM_COPY", 16))
    if allow_modify:
        perms |= int(getattr(pymupdf, "PDF_PERM_MODIFY", 8)) | int(getattr(pymupdf, "PDF_PERM_ANNOTATE", 32))

    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        return doc.tobytes(
            encryption=pymupdf.PDF_ENCRYPT_AES_256,
            user_pw=user_password,
            owner_pw=owner_password or user_password,
            permissions=perms,
            garbage=3,
            deflate=True,
        )
    finally:
        doc.close()


def unlock_pdf_bytes(pdf_bytes: bytes, password: str) -> bytes:
    """Decrypts a password-protected PDF and returns an unencrypted PDF byte stream."""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        if doc.needs_pass:
            if not password or doc.authenticate(password) <= 0:
                raise ValueError("Incorrect PDF password")
        return doc.tobytes(garbage=3, deflate=True)
    finally:
        doc.close()


def crop_pdf_bytes(
    pdf_bytes: bytes,
    *,
    top_pct: float = 0.0,
    right_pct: float = 0.0,
    bottom_pct: float = 0.0,
    left_pct: float = 0.0,
    page_numbers: Optional[List[int]] = None,
) -> bytes:
    """Trims normalized percentage margins from the cropbox of target pages."""
    t = max(0.0, min(0.75, float(top_pct or 0.0)))
    r = max(0.0, min(0.75, float(right_pct or 0.0)))
    b = max(0.0, min(0.75, float(bottom_pct or 0.0)))
    l_margin = max(0.0, min(0.75, float(left_pct or 0.0)))
    if (l_margin + r) >= 0.8 or (t + b) >= 0.8:
        raise ValueError("Crop margins are too large (left+right and top+bottom must be < 80%)")

    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        target_set = set(page_numbers) if page_numbers else None
        for idx, page in enumerate(doc):
            if target_set is not None and (idx + 1) not in target_set:
                continue
            mb = page.mediabox
            mw = float(mb.width)
            mh = float(mb.height)
            new_crop = pymupdf.Rect(
                mb.x0 + l_margin * mw,
                mb.y0 + t * mh,
                mb.x1 - r * mw,
                mb.y1 - b * mh,
            )
            page.set_cropbox(new_crop)
        return doc.tobytes(garbage=3, deflate=True)
    finally:
        doc.close()


def flatten_pdf_bytes(pdf_bytes: bytes, strip_metadata: bool = True) -> bytes:
    """Bakes interactive form widgets and annotations into static page content and optionally scrubs metadata."""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        doc.bake(annots=True, widgets=True)
        if strip_metadata:
            doc.set_metadata({})
            try:
                doc.del_xml_metadata()
            except Exception:
                pass
        return doc.tobytes(garbage=4, deflate=True)
    finally:
        doc.close()
