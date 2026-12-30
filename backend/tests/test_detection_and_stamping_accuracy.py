import os
import tempfile

import pymupdf

import pdf_analyzer
import vision_analyzer
from ai_service import _normalize_checkbox_option
from models import FieldMapping
from pdf_scraper import scrape_pdf_document
from pdf_service import _checkbox_matches, stamp_pdf


def test_vision_geometry_reconciliation_recovers_missed_address_underlines(monkeypatch):
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.draw_rect(pymupdf.Rect(30, 50, 220, 72), color=None, fill=(0.05, 0.05, 0.05))
    page.insert_text((38, 65), "MEMBER'S PERSONAL DATA", fontsize=10, fontname="hebo", color=(1, 1, 1))

    page.insert_text((35, 110), "Surname:", fontsize=10, fontname="helv")
    page.draw_line(pymupdf.Point(95, 112), pymupdf.Point(540, 112), color=(0.2, 0.2, 0.2), width=0.8)

    page.insert_text((35, 150), "Residential Address:", fontsize=10, fontname="helv")
    page.draw_line(pymupdf.Point(145, 152), pymupdf.Point(540, 152), color=(0.2, 0.2, 0.2), width=0.8)
    page.draw_line(pymupdf.Point(35, 174), pymupdf.Point(540, 174), color=(0.2, 0.2, 0.2), width=0.8)

    page.insert_text((35, 220), "Business/Employer's Address:", fontsize=10, fontname="helv")
    page.draw_line(pymupdf.Point(190, 222), pymupdf.Point(540, 222), color=(0.2, 0.2, 0.2), width=0.8)

    # Also add an FAQ read-only block that must NOT be reconciled as a field
    page.insert_text((35, 320), "Q: How long does processing take?", fontsize=10, fontname="helv")
    page.insert_text(
        (35, 340),
        "Applications are processed strictly within ten working days of receipt.",
        fontsize=10,
        fontname="helv",
    )

    monkeypatch.setattr(pdf_analyzer, "get_gemini_api_key", lambda: "fake-key")

    def fake_vision(pdf_path, candidate_pages, prefer_strong=False):
        return {
            "mappings": [
                {
                    "type": "text",
                    "field_key": "surname",
                    "label": "Surname",
                    "question_text": "Surname:",
                    "section": "MEMBER'S PERSONAL DATA",
                    "match_value": None,
                    "x_pct": 95 / 595,
                    "y_pct": 94 / 842,
                    "width_pct": 445 / 595,
                    "height_pct": 17 / 842,
                    "page_number": 1,
                    "font_size": 10.0,
                    "align": "left",
                    "confidence": 0.94,
                    "detection_source": "vision_snapped",
                    "acroform_field_name": None,
                }
            ],
            "inspected_pages": {1},
            "page_summaries": {1: "Member form"},
            "page_key_values": {},
            "page_ocr_text": {},
            "warning": None,
            "model_used": "gemini-3.5-flash-lite",
            "models_by_page": {1: "gemini-3.5-flash-lite"},
        }

    monkeypatch.setattr(pdf_analyzer, "analyze_pages_with_vision", fake_vision)

    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "landvest_reconcile.pdf")
        doc.save(p)
        doc.close()
        res = pdf_analyzer.analyze_pdf_document(p, use_vision=True)

    labels = [m["label"].lower() for m in res["mappings"]]
    sources = {m["detection_source"] for m in res["mappings"]}
    assert any("surname" in lbl for lbl in labels)
    assert any("residential" in lbl for lbl in labels)
    assert any("business" in lbl or "employer" in lbl for lbl in labels)
    assert "geometry_reconciled" in sources
    assert not any("processing" in lbl for lbl in labels)


def test_wide_others_specify_box_promoted_from_checkbox_to_text():
    class FakeField:
        def __init__(self, **kw):
            self.section = kw.get("section", "EMPLOYMENT")
            self.question_text = kw.get("question_text", "")
            self.label = kw.get("label", "")
            self.field_key = kw.get("field_key", "")
            self.type = kw.get("type", "text")
            self.match_value = kw.get("match_value")
            self.parent_field_key = kw.get("parent_field_key")
            self.question_box = kw.get("question_box")
            self.answer_box = kw.get("answer_box")
            self.confidence = kw.get("confidence", 0.9)

    class FakeParsed:
        def __init__(self, fields):
            self.is_fillable_page = True
            self.page_summary = "Employment"
            self.extracted_key_values = []
            self.scanned_text = None
            self.fields = fields

    page_scrape = {
        "page_number": 1,
        "page_type": "digital_flat",
        "width": 595.0,
        "height": 842.0,
        "lines": [],
        "geometry": {
            "underlines": [],
            "checkbox_candidates": [
                {
                    "x0": 180,
                    "y0": 200,
                    "x1": 194,
                    "y1": 214,
                    "x_pct": 180 / 595,
                    "y_pct": 200 / 842,
                    "w_pct": 14 / 595,
                    "h_pct": 14 / 842,
                    "cx_pct": 187 / 595,
                    "cy_pct": 207 / 842,
                    "source": "vector",
                }
            ],
            "radio_glyphs": [],
            "text_boxes": [
                {
                    "x0": 380,
                    "y0": 198,
                    "x1": 540,
                    "y1": 216,
                    "x_pct": 380 / 595,
                    "y_pct": 198 / 842,
                    "w_pct": 160 / 595,
                    "h_pct": 18 / 842,
                }
            ],
            "large_boxes": [],
            "table_cells": [],
        },
    }

    parsed = FakeParsed(
        [
            FakeField(
                question_text="Employment Status:",
                label="Employment Status",
                field_key="employment_status",
                type="checkbox",
                match_value="Employed",
                answer_box=[238, 302, 254, 326],
            ),
            FakeField(
                question_text="Employment Status: Others (Specify)",
                label="Employment Status",
                field_key="employment_status",
                type="checkbox",
                match_value="Others (Specify)",
                # Wide 160x18pt box in 0-1000 coords
                answer_box=[235, 639, 257, 908],
            ),
        ]
    )

    class FakeInteraction:
        output_text = "{}"

    class FakeClient:
        class interactions:
            @staticmethod
            def create(**kwargs):
                return FakeInteraction()

    orig_validate = vision_analyzer.PageVisionAnalysis.model_validate_json
    try:
        vision_analyzer.PageVisionAnalysis.model_validate_json = staticmethod(lambda _: parsed)
        _, fields, _, _, _, err = vision_analyzer._analyze_single_page_vision(
            FakeClient(), "gemini-3.5-flash-lite", b"fake-png", page_scrape
        )
    finally:
        vision_analyzer.PageVisionAnalysis.model_validate_json = orig_validate

    assert err is None
    cb_fields = [f for f in fields if f["type"] == "checkbox"]
    txt_fields = [f for f in fields if f["type"] == "text"]
    assert len(cb_fields) == 1
    assert cb_fields[0]["match_value"] == "Employed"
    assert len(txt_fields) == 1
    assert txt_fields[0]["width_pct"] >= 0.24
    assert txt_fields[0]["field_key"] != "employment_status"


def test_independent_next_row_fields_not_chained_as_checkbox_followups():
    page_scrape = {
        "page_number": 1,
        "page_type": "digital_flat",
        "lines": [],
        "sections": [],
        "geometry": {"table_cells": []},
    }
    mappings = [
        {"type": "checkbox", "field_key": "gender", "label": "Gender", "question_text": "Gender:", "match_value": "Male", "x_pct": 0.2, "y_pct": 0.14, "page_number": 1},
        {"type": "checkbox", "field_key": "gender", "label": "Gender", "question_text": "Gender:", "match_value": "Female", "x_pct": 0.3, "y_pct": 0.14, "page_number": 1},
        {"type": "text", "field_key": "date_of_birth", "label": "Date of Birth", "question_text": "Date of Birth:", "x_pct": 0.2, "y_pct": 0.175, "width_pct": 0.6, "height_pct": 0.022, "page_number": 1},
        {"type": "checkbox", "field_key": "marital_status", "label": "Marital Status", "question_text": "Marital Status:", "match_value": "Married", "x_pct": 0.22, "y_pct": 0.21, "page_number": 1},
        {"type": "checkbox", "field_key": "marital_status", "label": "Marital Status", "question_text": "Marital Status:", "match_value": "Single", "x_pct": 0.32, "y_pct": 0.21, "page_number": 1},
        {"type": "text", "field_key": "nationality", "label": "Nationality", "question_text": "Nationality:", "x_pct": 0.2, "y_pct": 0.245, "width_pct": 0.6, "height_pct": 0.022, "page_number": 1},
        # Same-row follow-up MUST still chain cleanly
        {"type": "text", "field_key": "why", "label": "Why", "question_text": "Why:", "x_pct": 0.48, "y_pct": 0.21, "width_pct": 0.35, "height_pct": 0.022, "page_number": 1},
    ]

    enriched = pdf_analyzer._enrich_field_questions_and_followups(mappings, page_scrape)
    by_key = {m["field_key"]: m for m in enriched if m["type"] == "text"}
    assert by_key["date_of_birth"]["label"] == "Date of Birth"
    assert " — " not in by_key["date_of_birth"]["label"]
    assert by_key["nationality"]["label"] == "Nationality"
    assert " — " not in by_key["nationality"]["label"]
    assert "Marital Status — Why" in by_key["why"]["label"]


def test_comb_box_date_merged_into_single_text_box():
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((360, 62), "Date:", fontsize=10, fontname="helv")
    # 8 comb boxes: DD  MM  YYYY
    xs = [395, 408, 425, 438, 455, 468, 481, 494]
    for x in xs:
        page.draw_rect(pymupdf.Rect(x, 48, x + 12, 64), color=(0.2, 0.2, 0.2), fill=(1, 1, 1), width=0.8)

    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "comb_date.pdf")
        doc.save(p)
        doc.close()
        scrape = scrape_pdf_document(p)

    geom = scrape["pages"][0]["geometry"]
    assert len(geom["checkbox_candidates"]) == 0
    comb_boxes = [b for b in geom["text_boxes"] if b.get("source") == "comb_merged"]
    assert len(comb_boxes) == 1
    assert comb_boxes[0]["x0"] == 395.0
    assert comb_boxes[0]["x1"] == 506.0


def test_fuzzy_checkbox_matches_pdf_typo_without_digit_collision():
    assert _checkbox_matches("international passport", "International Pasport") is True
    assert (
        _normalize_checkbox_option(
            "international passport",
            ["National ID", "Voter's Card", "International Pasport"],
        )
        == "International Pasport"
    )
    assert _checkbox_matches("6 Months", "18 Months") is False
    assert _checkbox_matches("Male", "Female") is False


def test_stamp_pdf_sits_above_underline_and_avoids_overlapping_address_label():
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)

    # Single-line field with underline running through the middle of the mapped rect
    page.insert_text((35, 110), "Surname:", fontsize=10, fontname="helv")
    ul_y = 112.0
    page.draw_line(pymupdf.Point(95, ul_y), pymupdf.Point(350, ul_y), color=(0.2, 0.2, 0.2), width=0.8)

    # Multiline field whose x0 mistakenly starts overlapping printed "Address:"
    page.insert_text((35, 165), "Address:", fontsize=10, fontname="helv")
    addr_lbl_x1 = max(
        s["bbox"][2]
        for b in page.get_text("dict")["blocks"]
        if b.get("type") == 0
        for ln in b.get("lines", [])
        for s in ln.get("spans", [])
        if "Address:" in s.get("text", "")
    )

    mappings = [
        FieldMapping(
            page_number=1,
            field_key="surname",
            type="text",
            # Box intentionally straddles ul_y=112 (102..120)
            x_pct=95 / 595,
            y_pct=102 / 842,
            width_pct=255 / 595,
            height_pct=18 / 842,
            font_size=10.0,
        ),
        FieldMapping(
            page_number=1,
            field_key="next_of_kin_address",
            type="multiline",
            # Box intentionally overlaps "Address:" (x=35..addr_lbl_x1)
            x_pct=50 / 595,
            y_pct=152 / 842,
            width_pct=450 / 595,
            height_pct=36 / 842,
            font_size=10.0,
        ),
    ]

    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "align_test.pdf")
        doc.save(p)
        doc.close()
        out_bytes = stamp_pdf(
            p,
            mappings,
            {
                "surname": "TAIGBENU",
                "next_of_kin_address": "37, ROAD 9, PIPELINE LAYOUT, PORT HARCOURT",
            },
        )

    out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    try:
        spans = [
            s
            for b in out_doc[0].get_text("dict")["blocks"]
            if b.get("type") == 0
            for ln in b.get("lines", [])
            for s in ln.get("spans", [])
        ]
        surname_span = next(s for s in spans if "TAIGBENU" in s["text"])
        addr_span = next(s for s in spans if "37, ROAD 9" in s["text"])

        assert surname_span["bbox"][3] <= ul_y + 1.0
        assert addr_span["bbox"][0] >= addr_lbl_x1
    finally:
        out_doc.close()


def test_smart_default_font_size_and_font_scale_parameter():
    from pdf_scraper import _is_pdfguru_stamped_span

    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((35, 110), "Name:", fontsize=10, fontname="helv")
    page.draw_rect(pymupdf.Rect(100, 92, 420, 116), color=(0.5, 0.5, 0.5), fill=(0.95, 0.98, 1.0))

    # Leave font_size=None so smart default kicks in (24pt box * 0.60 = 14.0pt capped)
    mappings = [
        FieldMapping(
            page_number=1,
            field_key="full_name",
            type="text",
            x_pct=100 / 595,
            y_pct=92 / 842,
            width_pct=320 / 595,
            height_pct=24 / 842,
            font_size=None,
        )
    ]

    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "smart_fs.pdf")
        doc.save(p)
        doc.close()

        normal_bytes = stamp_pdf(p, mappings, {"full_name": "CYNTHIA"}, font_scale=1.0)
        large_bytes = stamp_pdf(p, mappings, {"full_name": "CYNTHIA"}, font_scale=1.35)

    def _first_cynthia_span(pdf_b: bytes):
        d = pymupdf.open(stream=pdf_b, filetype="pdf")
        try:
            for b in d[0].get_text("dict")["blocks"]:
                if b.get("type") != 0:
                    continue
                for ln in b.get("lines", []):
                    for s in ln.get("spans", []):
                        if "CYNTHIA" in s.get("text", ""):
                            return s
        finally:
            d.close()
        return None

    sp_norm = _first_cynthia_span(normal_bytes)
    sp_large = _first_cynthia_span(large_bytes)
    assert sp_norm is not None and sp_large is not None
    assert sp_norm["size"] >= 11.5
    assert sp_large["size"] > sp_norm["size"] * 1.25
    assert _is_pdfguru_stamped_span(sp_norm, has_pdfguru_font=True) is True


def test_generate_pdf_accepts_font_scale_form_field():
    import json
    from fastapi.testclient import TestClient
    import main

    main.SQLModel.metadata.create_all(main.engine)
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.draw_rect(pymupdf.Rect(100, 92, 420, 118), color=(0.5, 0.5, 0.5), fill=(1, 1, 1))
    pdf_bytes = doc.tobytes()
    doc.close()

    mappings = [
        {
            "type": "text",
            "field_key": "cid",
            "label": "CID",
            "page_number": 1,
            "x_pct": 100 / 595,
            "y_pct": 92 / 842,
            "width_pct": 320 / 595,
            "height_pct": 26 / 842,
            "font_size": 12.0,
        }
    ]
    with TestClient(main.app) as client:
        r_norm = client.post(
            "/api/generate-pdf",
            files={"pdf_file": ("fs.pdf", pdf_bytes, "application/pdf")},
            data={
                "template_id": "999997",
                "form_data": json.dumps({"cid": "44106899"}),
                "mappings_json": json.dumps(mappings),
                "font_scale": "1.0",
            },
        )
        r_xl = client.post(
            "/api/generate-pdf",
            files={"pdf_file": ("fs.pdf", pdf_bytes, "application/pdf")},
            data={
                "template_id": "999997",
                "form_data": json.dumps({"cid": "44106899"}),
                "mappings_json": json.dumps(mappings),
                "font_scale": "1.4",
            },
        )
    assert r_norm.status_code == 200 and r_xl.status_code == 200

    def _cid_size(raw: bytes) -> float:
        d = pymupdf.open(stream=raw, filetype="pdf")
        try:
            for b in d[0].get_text("dict")["blocks"]:
                if b.get("type") != 0:
                    continue
                for ln in b.get("lines", []):
                    for s in ln.get("spans", []):
                        if "44106899" in s.get("text", ""):
                            return float(s["size"])
        finally:
            d.close()
        return 0.0

    assert _cid_size(r_xl.content) > _cid_size(r_norm.content) * 1.25


def test_vision_geometry_reconciliation_rejects_speculative_colon_and_faq_lines(monkeypatch):
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.draw_rect(pymupdf.Rect(30, 50, 220, 72), color=None, fill=(0.05, 0.05, 0.05))
    page.insert_text((38, 65), "PAYMENT DETAILS", fontsize=10, fontname="hebo", color=(1, 1, 1))

    # Vision-detected anchor field so reconciliation runs on this non-readonly page
    page.insert_text((35, 92), "Member's Name:", fontsize=10, fontname="helv")
    page.draw_line(pymupdf.Point(120, 94), pymupdf.Point(540, 94), color=(0.2, 0.2, 0.2), width=0.8)

    # Real missed underline field (must be recovered with readable font_size >= 11.5)
    page.insert_text((35, 120), "Residential Address:", fontsize=10, fontname="helv")
    page.draw_line(pymupdf.Point(145, 122), pymupdf.Point(540, 122), color=(0.2, 0.2, 0.2), width=0.8)

    # Read-only colon line & FAQ question with NO underline/box (must NOT be recovered)
    page.insert_text((35, 180), "All payments should be made to:", fontsize=10, fontname="helv")
    page.insert_text(
        (35, 240),
        "CAN I RECONTRIBUTE MY CAPITAL AT MATURITY?",
        fontsize=10,
        fontname="hebo",
    )

    monkeypatch.setattr(pdf_analyzer, "get_gemini_api_key", lambda: "fake-key")

    def fake_vision(pdf_path, candidate_pages, prefer_strong=False):
        return {
            "mappings": [
                {
                    "page_number": 1,
                    "field_key": "members_name",
                    "label": "Member's Name",
                    "question_text": "Member's Name:",
                    "type": "text",
                    "x_pct": 120 / 595,
                    "y_pct": 80 / 842,
                    "width_pct": 420 / 595,
                    "height_pct": 15 / 842,
                    "font_size": 11.5,
                    "detection_source": "vision_snapped",
                }
            ],
            "inspected_pages": {1},
            "page_summaries": {1: "Payment & FAQ"},
            "page_key_values": {},
            "page_ocr_text": {},
            "warning": None,
            "model_used": "gemini-3.5-flash-lite",
            "models_by_page": {1: "gemini-3.5-flash-lite"},
        }

    monkeypatch.setattr(pdf_analyzer, "analyze_pages_with_vision", fake_vision)

    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "no_speculative_reconcile.pdf")
        doc.save(p)
        doc.close()
        res = pdf_analyzer.analyze_pdf_document(p, use_vision=True)

    labels = [m["label"].lower() for m in res["mappings"]]
    assert any("residential" in lbl for lbl in labels)
    addr = next(m for m in res["mappings"] if "residential" in m["label"].lower())
    assert float(addr.get("font_size") or 0) >= 11.5
    assert not any("payments should be made" in lbl for lbl in labels)
    assert not any("recontribute" in lbl for lbl in labels)


def test_generate_pdf_single_request_with_stale_template_id_and_blob_url(monkeypatch):
    import json
    from fastapi.testclient import TestClient
    import main

    main.SQLModel.metadata.create_all(main.engine)
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.draw_rect(pymupdf.Rect(100, 92, 420, 118), color=(0.5, 0.5, 0.5), fill=(1, 1, 1))
    pdf_bytes = doc.tobytes()
    doc.close()

    async def fake_download(url: str) -> bytes:
        assert "blob.vercel-storage.com" in url
        return pdf_bytes

    monkeypatch.setattr(main, "_download_private_blob", fake_download)
    mappings = [
        {
            "type": "text",
            "field_key": "full_name",
            "label": "Full Name",
            "page_number": 1,
            "x_pct": 100 / 595,
            "y_pct": 92 / 842,
            "width_pct": 320 / 595,
            "height_pct": 26 / 842,
            "font_size": 12.0,
        }
    ]
    with TestClient(main.app) as client:
        res = client.post(
            "/api/generate-pdf",
            data={
                "template_id": "999991",
                "blob_url": "https://abc123.private.blob.vercel-storage.com/landvest.pdf",
                "document_name": "Landvest Form",
                "form_data": json.dumps({"full_name": "CYNTHIA TAIGBENU"}),
                "mappings_json": json.dumps(mappings),
            },
        )
    assert res.status_code == 200, res.text
    out_doc = pymupdf.open(stream=res.content, filetype="pdf")
    try:
        assert "CYNTHIA TAIGBENU" in out_doc[0].get_text("text")
    finally:
        out_doc.close()
