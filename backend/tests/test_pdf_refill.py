import io
import math
import os
import tempfile

import pymupdf
from PIL import Image

from models import FieldMapping
from pdf_analyzer import _filter_occupied_and_nonfillable_mappings, analyze_pdf_document
from pdf_editor_service import apply_pdf_edits, extract_page_text_spans
from pdf_scraper import scrape_pdf_document
from pdf_service import stamp_pdf


def _solid_png_bytes(rgb: tuple[int, int, int], size: tuple[int, int] = (120, 80)) -> bytes:
    img = Image.new("RGB", size, color=rgb)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_refill_stamped_pdf_replaces_text_without_tofu_or_overlap():
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((40, 100), "Title:", fontsize=10, fontname="helv")
    page.draw_rect(pymupdf.Rect(100, 88, 220, 106), color=(0.7, 0.7, 0.7), fill=(0.95, 0.98, 1.0))

    page.insert_text((240, 100), "Surname:", fontsize=10, fontname="helv")
    page.draw_rect(pymupdf.Rect(300, 88, 520, 106), color=(0.7, 0.7, 0.7), fill=(0.95, 0.98, 1.0))

    page.insert_text((40, 140), "Other Name:", fontsize=10, fontname="helv")
    page.draw_rect(pymupdf.Rect(120, 128, 360, 146), color=(0.7, 0.7, 0.7), fill=(0.95, 0.98, 1.0))

    page.insert_text((40, 185), "Address:", fontsize=10, fontname="helv")
    page.draw_rect(pymupdf.Rect(110, 173, 520, 215), color=(0.7, 0.7, 0.7), fill=(0.95, 0.98, 1.0))

    page.insert_text((40, 250), "Notes:", fontsize=10, fontname="helv")
    page.insert_text((175, 250), "__________", fontsize=10, fontname="helv")

    initial_drawing_count = len(page.get_drawings())

    mappings = [
        FieldMapping(page_number=1, field_key="title", x_pct=100 / 595, y_pct=88 / 842, width_pct=120 / 595, height_pct=18 / 842, type="text"),
        FieldMapping(page_number=1, field_key="surname", x_pct=300 / 595, y_pct=88 / 842, width_pct=220 / 595, height_pct=18 / 842, type="text"),
        FieldMapping(page_number=1, field_key="other_names", x_pct=120 / 595, y_pct=128 / 842, width_pct=240 / 595, height_pct=18 / 842, type="text"),
        FieldMapping(page_number=1, field_key="residential_address", x_pct=110 / 595, y_pct=173 / 842, width_pct=410 / 595, height_pct=42 / 842, type="multiline"),
        FieldMapping(page_number=1, field_key="underscore_field", x_pct=108 / 595, y_pct=238 / 842, width_pct=160 / 595, height_pct=18 / 842, type="text"),
    ]

    with tempfile.TemporaryDirectory() as td:
        blank_path = os.path.join(td, "blank.pdf")
        doc.save(blank_path)
        doc.close()

        pass1_bytes = stamp_pdf(
            blank_path,
            mappings,
            {
                "title": "DR",
                "surname": "EZEOKORO",
                "other_names": "MAUREEN OBIANUJU",
                "residential_address": "18 OWUOR STREET PORT HARCOURT",
                "underscore_field": "FIRST",
            },
        )
        pass1_path = os.path.join(td, "filled_pass1.pdf")
        with open(pass1_path, "wb") as f:
            f.write(pass1_bytes)

        pass2_bytes = stamp_pdf(
            pass1_path,
            mappings,
            {
                "title": "PROF",
                "surname": "ADEYEMI",
                "other_names": "CHINEDU OKAFOR ₦500",
                "residential_address": "42 VICTORIA ISLAND LAGOS",
                "underscore_field": "SECOND",
            },
        )

    out_doc = pymupdf.open(stream=pass2_bytes, filetype="pdf")
    try:
        out_page = out_doc[0]
        full_text = out_page.get_text("text")
        assert "\x00" not in full_text
        for old_val in ("DR", "EZEOKORO", "MAUREEN", "OBIANUJU", "OWUOR", "HARCOURT", "FIRST"):
            assert old_val not in full_text
        for new_val in ("PROF", "ADEYEMI", "CHINEDU", "OKAFOR", "₦500", "VICTORIA ISLAND LAGOS", "SECOND"):
            assert new_val in full_text
        for lbl in ("Title:", "Surname:", "Other Name:", "Address:", "Notes:", "__________"):
            assert lbl in full_text
        assert len(out_page.get_drawings()) == initial_drawing_count
    finally:
        out_doc.close()


def test_refill_checkbox_switches_selection_without_breaking_borders():
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    yes_rect = pymupdf.Rect(150, 200, 166, 216)
    no_rect = pymupdf.Rect(230, 200, 246, 216)
    page.draw_rect(yes_rect, color=(0.2, 0.2, 0.2), fill=(0.95, 0.98, 1.0), width=1.0)
    page.draw_rect(no_rect, color=(0.2, 0.2, 0.2), fill=(0.95, 0.98, 1.0), width=1.0)

    mappings = [
        FieldMapping(
            page_number=1,
            field_key="pep_status",
            match_value="YES",
            x_pct=158 / 595,
            y_pct=208 / 842,
            width_pct=16 / 595,
            height_pct=16 / 842,
            type="checkbox",
        ),
        FieldMapping(
            page_number=1,
            field_key="pep_status",
            match_value="NO",
            x_pct=238 / 595,
            y_pct=208 / 842,
            width_pct=16 / 595,
            height_pct=16 / 842,
            type="checkbox",
        ),
    ]

    with tempfile.TemporaryDirectory() as td:
        p1 = os.path.join(td, "cb_blank.pdf")
        doc.save(p1)
        doc.close()

        out1 = stamp_pdf(p1, mappings, {"pep_status": "NO"})
        p2 = os.path.join(td, "cb_pass1.pdf")
        with open(p2, "wb") as f:
            f.write(out1)

        out2 = stamp_pdf(p2, mappings, {"pep_status": "YES"})

    out_doc = pymupdf.open(stream=out2, filetype="pdf")
    try:
        drawings = out_doc[0].get_drawings()
        borders = [d for d in drawings if d.get("fill") is not None]
        checkmarks = [
            d
            for d in drawings
            if d.get("fill") is None
            and isinstance(d.get("color"), (tuple, list))
            and len(d["color"]) == 3
            and math.sqrt(
                (d["color"][0] - 0.04) ** 2
                + (d["color"][1] - 0.15) ** 2
                + (d["color"][2] - 0.45) ** 2
            )
            <= 0.15
        ]
        assert len(borders) == 2
        assert len(checkmarks) == 1
        cm_rect = pymupdf.Rect(checkmarks[0]["rect"])
        cx = (cm_rect.x0 + cm_rect.x1) * 0.5
        cy = (cm_rect.y0 + cm_rect.y1) * 0.5
        assert yes_rect.contains(pymupdf.Point(cx, cy))
        assert not no_rect.contains(pymupdf.Point(cx, cy))
    finally:
        out_doc.close()


def test_refill_image_slot_replaces_prior_image():
    doc = pymupdf.open()
    doc.new_page(width=595, height=842)
    mappings = [
        FieldMapping(
            page_number=1,
            field_key="profile_photo",
            x_pct=400 / 595,
            y_pct=80 / 842,
            width_pct=120 / 595,
            height_pct=150 / 842,
            type="image",
        )
    ]

    with tempfile.TemporaryDirectory() as td:
        p1 = os.path.join(td, "img_blank.pdf")
        doc.save(p1)
        doc.close()

        out1 = stamp_pdf(p1, mappings, {}, passport_bytes=_solid_png_bytes((220, 30, 30)))
        p2 = os.path.join(td, "img_pass1.pdf")
        with open(p2, "wb") as f:
            f.write(out1)

        out2 = stamp_pdf(p2, mappings, {}, passport_bytes=_solid_png_bytes((30, 60, 220)))

    out_doc = pymupdf.open(stream=out2, filetype="pdf")
    try:
        imgs = out_doc[0].get_images(full=True)
        assert len(imgs) == 1
    finally:
        out_doc.close()


def test_editor_text_replace_on_pdfguru_stamped_pdf_no_tofu():
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((40, 100), "Surname:", fontsize=10, fontname="helv")
    mappings = [
        FieldMapping(
            page_number=1,
            field_key="surname",
            x_pct=120 / 595,
            y_pct=88 / 842,
            width_pct=200 / 595,
            height_pct=20 / 842,
            type="text",
        )
    ]
    with tempfile.TemporaryDirectory() as td:
        p1 = os.path.join(td, "ed_blank.pdf")
        doc.save(p1)
        doc.close()
        stamped_bytes = stamp_pdf(p1, mappings, {"surname": "EZEOKORO"})

    spans_res = extract_page_text_spans(stamped_bytes, 1)
    target = next(s for s in spans_res["spans"] if "EZEOKORO" in s["text"])

    edited_bytes = apply_pdf_edits(
        stamped_bytes,
        [
            {
                "kind": "text_replace",
                "page_number": 1,
                "x_pct": target["x_pct"],
                "y_pct": target["y_pct"],
                "w_pct": max(target["w_pct"], 0.25),
                "h_pct": max(target["h_pct"], 0.025),
                "text": "OGUNLEYE ₦999",
                "font_size": target["font_size"],
                "color": "#0a173d",
                "bg_color": "#ffffff",
            },
            {
                "kind": "text",
                "page_number": 1,
                "x_pct": 0.2,
                "y_pct": 0.3,
                "w_pct": 0.3,
                "h_pct": 0.04,
                "text": "VERIFIED ₦999",
                "font_size": 11,
                "color": "#0f172a",
            },
        ],
    )

    out_doc = pymupdf.open(stream=edited_bytes, filetype="pdf")
    try:
        txt = out_doc[0].get_text("text")
        assert "\x00" not in txt
        assert "EZEOKORO" not in txt
        assert "OGUNLEYE ₦999" in txt
        assert "VERIFIED ₦999" in txt
    finally:
        out_doc.close()


def test_reupload_pdfguru_filled_pdf_keeps_filled_fields_while_rejecting_faq():
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    # Regular black FAQ question + printed long answer
    page.insert_text((40, 100), "Q: What happens after payment?", fontsize=10, fontname="helv")
    page.insert_text(
        (40, 122),
        "All allocations are processed strictly in order of confirmed full payment.",
        fontsize=10,
        fontname="helv",
    )
    # Blank form row with light-blue box for Residential Address
    page.insert_text((40, 220), "Residential Address", fontsize=10, fontname="helv")
    addr_box = pymupdf.Rect(160, 206, 520, 232)
    page.draw_rect(addr_box, color=(0.75, 0.8, 0.9), fill=(0.94, 0.97, 1.0))

    addr_mapping = FieldMapping(
        page_number=1,
        field_key="residential_address",
        label="Residential Address",
        question_text="Residential Address",
        x_pct=160 / 595,
        y_pct=206 / 842,
        width_pct=360 / 595,
        height_pct=26 / 842,
        type="text",
    )

    with tempfile.TemporaryDirectory() as td:
        blank_p = os.path.join(td, "faq_and_form.pdf")
        doc.save(blank_p)
        doc.close()

        filled_bytes = stamp_pdf(
            blank_p,
            [addr_mapping],
            {"residential_address": "18 OWUOR STREET OFF EABE RGA, PORT HARCOURT CITY"},
        )
        filled_p = os.path.join(td, "faq_and_form_filled.pdf")
        with open(filled_p, "wb") as f:
            f.write(filled_bytes)

        scrape = scrape_pdf_document(filled_p)

    page_scrape = scrape["pages"][0]
    candidates = [
        addr_mapping.model_dump(),
        {
            "type": "multiline",
            "field_key": "faq_fake_box",
            "label": "Payment info",
            "question_text": "Payment info",
            "x_pct": 38 / 595,
            "y_pct": 110 / 842,
            "width_pct": 480 / 595,
            "height_pct": 25 / 842,
            "detection_source": "vision",
        },
    ]
    kept = _filter_occupied_and_nonfillable_mappings(candidates, page_scrape)
    kept_keys = [m["field_key"] for m in kept]
    assert "residential_address" in kept_keys
    assert "faq_fake_box" not in kept_keys


def test_wide_borderless_document_pickup_email_checkboxes_detected_and_grouped():
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)

    # Pale blue form panel + red Document Pickup section banner (matches real form layout)
    page.draw_rect(pymupdf.Rect(30, 60, 565, 220), color=None, fill=(0.94, 0.97, 1.0))
    page.draw_rect(pymupdf.Rect(30, 80, 175, 100), color=None, fill=(0.92, 0.12, 0.08))
    page.insert_text((45, 94), "Document Pickup", fontsize=11, fontname="hebo", color=(1, 1, 1))

    # Row 1: two email labels + borderless white rectangular tick boxes (36x18pt)
    page.insert_text((65, 125), "Ikejapayment@lcrng.com", fontsize=10, fontname="helv")
    page.draw_rect(pymupdf.Rect(210, 112, 246, 130), color=None, fill=(1.0, 1.0, 1.0))

    page.insert_text((260, 125), "landmarkhq@lcrng.com", fontsize=10, fontname="helv")
    page.draw_rect(pymupdf.Rect(390, 112, 426, 130), color=None, fill=(1.0, 1.0, 1.0))

    # Row 2: third option in the same section
    page.insert_text((65, 155), "abujadocuments@lcrng.com", fontsize=10, fontname="helv")
    page.draw_rect(pymupdf.Rect(225, 142, 261, 160), color=None, fill=(1.0, 1.0, 1.0))

    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "doc_pickup.pdf")
        doc.save(p)
        doc.close()
        res = analyze_pdf_document(p, use_vision=False)

    cb_mappings = [m for m in res["mappings"] if m["type"] == "checkbox"]
    assert len(cb_mappings) == 3
    assert {m["field_key"] for m in cb_mappings} == {"document_pickup"}
    assert {m["match_value"] for m in cb_mappings} == {
        "Ikejapayment@lcrng.com",
        "landmarkhq@lcrng.com",
        "abujadocuments@lcrng.com",
    }
