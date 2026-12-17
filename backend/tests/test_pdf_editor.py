import io
import json
import os
import tempfile

import pymupdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

os.environ.setdefault("GEMINI_API_KEY", "your_gemini_api_key_here")
if not os.environ.get("PDFGURU_DB_PATH"):
    _tmp_fd, _tmp_path = tempfile.mkstemp(suffix="_pdfguru_editor_test.db")
    os.close(_tmp_fd)
    os.environ["PDFGURU_DB_PATH"] = _tmp_path

import main  # noqa: E402


@pytest.fixture(scope="module")
def client():
    with TestClient(main.app) as test_client:
        yield test_client


def _make_sample_png_bytes(width: int = 240, height: int = 120) -> bytes:
    img = Image.new("RGB", (width, height), color=(250, 250, 250))
    draw = ImageDraw.Draw(img)
    draw.line([(20, 80), (100, 40), (180, 75), (220, 50)], fill=(15, 25, 90), width=4)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_editable_pdf_bytes() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text(pymupdf.Point(60, 90), "SECRET_TOKEN_XYZ", fontsize=12, fontname="helv")
    page.insert_text(pymupdf.Point(60, 140), "ORIGINAL_TITLE_2025", fontsize=14, fontname="helv")
    page.insert_text(pymupdf.Point(60, 200), "Keep this paragraph intact.", fontsize=11, fontname="helv")

    w = pymupdf.Widget()
    w.field_name = "SampleField"
    w.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    w.field_value = "BakedValue"
    w.rect = pymupdf.Rect(60, 250, 260, 275)
    page.add_widget(w)

    doc.set_metadata({"author": "TestAuthor", "title": "EditableDoc"})
    out = doc.tobytes()
    doc.close()
    return out


def _make_image_heavy_pdf_bytes() -> bytes:
    img = Image.new("RGB", (1800, 1800), color=(235, 240, 248))
    draw = ImageDraw.Draw(img)
    for i in range(0, 1800, 60):
        draw.line([(0, i), (1800, 1800 - i)], fill=(30, 80, 160), width=6)
        draw.rectangle([i // 2, i // 2, i // 2 + 120, i // 2 + 80], outline=(180, 50, 40), width=4)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    png_bytes = buf.getvalue()

    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_image(pymupdf.Rect(40, 40, 555, 555), stream=png_bytes)
    out = doc.tobytes()
    doc.close()
    return out


def test_edit_text_spans_redaction_text_replace_and_annotations(client):  # noqa: F811
    pdf_bytes = _make_editable_pdf_bytes()

    span_res = client.post(
        "/api/edit/text-spans",
        data={"page_number": "1"},
        files={"pdf_file": ("editable.pdf", pdf_bytes, "application/pdf")},
    )
    assert span_res.status_code == 200
    spans_data = span_res.json()
    assert spans_data["page_count"] == 1
    spans = spans_data["spans"]
    secret_span = next(s for s in spans if "SECRET_TOKEN_XYZ" in s["text"])
    title_span = next(s for s in spans if "ORIGINAL_TITLE_2025" in s["text"])

    edits = [
        {
            "kind": "redact",
            "page_number": 1,
            "x_pct": secret_span["x_pct"],
            "y_pct": secret_span["y_pct"],
            "w_pct": secret_span["w_pct"],
            "h_pct": secret_span["h_pct"],
            "fill_color": "#000000",
        },
        {
            "kind": "text_replace",
            "page_number": 1,
            "x_pct": title_span["x_pct"],
            "y_pct": title_span["y_pct"],
            "w_pct": max(title_span["w_pct"], 0.35),
            "h_pct": title_span["h_pct"],
            "text": "UPDATED_TITLE_2026",
            "font_size": title_span["font_size"],
            "color": "#0f172a",
            "bg_color": "#ffffff",
        },
        {
            "kind": "text",
            "page_number": 1,
            "x_pct": 0.12,
            "y_pct": 0.45,
            "w_pct": 0.3,
            "h_pct": 0.05,
            "text": "Added Note €",
            "font_size": 12,
            "color": "#1e293b",
        },
        {
            "kind": "ink",
            "page_number": 1,
            "points": [[0.1, 0.55], [0.2, 0.58], [0.3, 0.54]],
            "color": "#ef4444",
            "stroke_width": 2.5,
        },
        {
            "kind": "highlight",
            "page_number": 1,
            "x_pct": 0.1,
            "y_pct": 0.22,
            "w_pct": 0.3,
            "h_pct": 0.03,
            "color": "#fde047",
            "opacity": 0.35,
        },
        {
            "kind": "rect",
            "page_number": 1,
            "x_pct": 0.1,
            "y_pct": 0.62,
            "w_pct": 0.2,
            "h_pct": 0.08,
            "color": "#2563eb",
            "stroke_width": 2,
        },
        {
            "kind": "arrow",
            "page_number": 1,
            "x1_pct": 0.4,
            "y1_pct": 0.65,
            "x2_pct": 0.55,
            "y2_pct": 0.7,
            "color": "#dc2626",
            "stroke_width": 2,
        },
        {
            "kind": "image",
            "page_number": 1,
            "x_pct": 0.6,
            "y_pct": 0.6,
            "w_pct": 0.2,
            "h_pct": 0.1,
            "image_id": "sig1",
            "make_transparent": True,
        },
    ]

    png_bytes = _make_sample_png_bytes()
    apply_res = client.post(
        "/api/edit/apply",
        data={"edits_json": json.dumps(edits)},
        files=[
            ("pdf_file", ("editable.pdf", pdf_bytes, "application/pdf")),
            ("image__sig1", ("sig.png", png_bytes, "image/png")),
        ],
    )
    assert apply_res.status_code == 200
    assert apply_res.headers["content-type"] == "application/pdf"

    out_doc = pymupdf.open(stream=apply_res.content, filetype="pdf")
    text = out_doc[0].get_text()
    images_count = len(out_doc[0].get_images())
    out_doc.close()

    # True redaction permanently removes underlying secret text and original replaced text
    assert "SECRET_TOKEN_XYZ" not in text
    assert "ORIGINAL_TITLE_2025" not in text
    assert "UPDATED_TITLE_2026" in text
    assert "Keep this paragraph intact." in text
    assert "Added Note" in text
    assert images_count >= 1


def test_edit_compress_reduces_image_pdf_size(client):  # noqa: F811
    heavy_pdf = _make_image_heavy_pdf_bytes()
    res = client.post(
        "/api/edit/compress",
        data={"level": "extreme"},
        files={"pdf_file": ("heavy.pdf", heavy_pdf, "application/pdf")},
    )
    assert res.status_code == 200
    orig_hdr = int(res.headers["x-original-size"])
    comp_hdr = int(res.headers["x-compressed-size"])
    assert orig_hdr == len(heavy_pdf)
    assert comp_hdr == len(res.content)
    assert comp_hdr < orig_hdr


def test_edit_protect_and_unlock_roundtrip(client):  # noqa: F811
    pdf_bytes = _make_editable_pdf_bytes()
    prot_res = client.post(
        "/api/edit/protect",
        data={
            "user_password": "secret123",
            "allow_print": "true",
            "allow_copy": "false",
            "allow_modify": "false",
        },
        files={"pdf_file": ("doc.pdf", pdf_bytes, "application/pdf")},
    )
    assert prot_res.status_code == 200

    enc_doc = pymupdf.open(stream=prot_res.content, filetype="pdf")
    assert enc_doc.needs_pass
    enc_doc.close()

    bad_unlock = client.post(
        "/api/edit/unlock",
        data={"password": "wrong"},
        files={"pdf_file": ("locked.pdf", prot_res.content, "application/pdf")},
    )
    assert bad_unlock.status_code == 400

    ok_unlock = client.post(
        "/api/edit/unlock",
        data={"password": "secret123"},
        files={"pdf_file": ("locked.pdf", prot_res.content, "application/pdf")},
    )
    assert ok_unlock.status_code == 200
    dec_doc = pymupdf.open(stream=ok_unlock.content, filetype="pdf")
    assert not dec_doc.needs_pass
    assert "Keep this paragraph intact." in dec_doc[0].get_text()
    dec_doc.close()


def test_edit_crop_and_flatten_metadata(client):  # noqa: F811
    pdf_bytes = _make_editable_pdf_bytes()

    crop_res = client.post(
        "/api/edit/crop",
        data={"top_pct": "0.1", "right_pct": "0.1", "bottom_pct": "0.1", "left_pct": "0.1"},
        files={"pdf_file": ("doc.pdf", pdf_bytes, "application/pdf")},
    )
    assert crop_res.status_code == 200
    cropped_doc = pymupdf.open(stream=crop_res.content, filetype="pdf")
    assert cropped_doc[0].rect.width < 595 * 0.85
    assert cropped_doc[0].rect.height < 842 * 0.85
    cropped_doc.close()

    flat_res = client.post(
        "/api/edit/flatten",
        data={"strip_metadata": "true"},
        files={"pdf_file": ("doc.pdf", pdf_bytes, "application/pdf")},
    )
    assert flat_res.status_code == 200
    flat_doc = pymupdf.open(stream=flat_res.content, filetype="pdf")
    assert len(list(flat_doc[0].widgets())) == 0
    assert (flat_doc.metadata or {}).get("author", "") == ""
    flat_doc.close()
