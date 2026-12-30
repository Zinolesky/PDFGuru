import os
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

import pymupdf
from PIL import Image, ImageDraw

from ai_service import parse_input_text
from pdf_analyzer import analyze_pdf_document, build_dictionary_format_from_mappings
from vision_analyzer import (
    _select_initial_vision_model,
    analyze_pages_with_vision,
)


def _save_temp_pdf(doc: pymupdf.Document) -> str:
    fd, path = tempfile.mkstemp(suffix=".pdf")
    os.close(fd)
    doc.save(path)
    doc.close()
    return path


def _make_page_scrape(page_num: int, page_type: str = "digital_flat", **extra) -> dict:
    base = {
        "page_number": page_num,
        "width": 595.0,
        "height": 842.0,
        "page_type": page_type,
        "full_text": "",
        "lines": [],
        "sections": [],
        "geometry": {
            "underlines": [],
            "text_boxes": [],
            "table_cells": [],
            "checkbox_candidates": [],
            "radio_glyphs": [],
            "large_boxes": [],
        },
    }
    base.update(extra)
    return base


def test_layer2_model_routing_selects_strong_for_scanned_and_fast_for_simple_flat(monkeypatch):
    monkeypatch.setenv("GEMINI_VISION_ROUTING", "orchestrated")
    monkeypatch.setenv("GEMINI_VISION_FAST_MODEL", "gemini-3.5-flash-lite")
    monkeypatch.setenv("GEMINI_VISION_STRONG_MODEL", "gemini-4-hydrogen")

    scanned_ps = _make_page_scrape(1, page_type="scanned_image")
    simple_flat_ps = _make_page_scrape(
        2,
        page_type="digital_flat",
        geometry={
            "underlines": [{"x_pct": 0.2, "y_pct": 0.2, "w_pct": 0.4, "h_pct": 0.002}],
            "text_boxes": [],
            "table_cells": [],
            "checkbox_candidates": [],
            "radio_glyphs": [],
            "large_boxes": [],
        },
    )
    dense_cb_ps = _make_page_scrape(
        3,
        page_type="digital_flat",
        geometry={
            "underlines": [],
            "text_boxes": [],
            "table_cells": [],
            "checkbox_candidates": [{"cx_pct": 0.1, "cy_pct": 0.1} for _ in range(8)],
            "radio_glyphs": [],
            "large_boxes": [],
        },
    )

    assert _select_initial_vision_model(scanned_ps) == "gemini-4-hydrogen"
    assert _select_initial_vision_model(simple_flat_ps) == "gemini-3.5-flash-lite"
    assert _select_initial_vision_model(dense_cb_ps) == "gemini-4-hydrogen"


def test_layer3_escalation_and_rate_limit_fallback(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-key")
    monkeypatch.setenv("GEMINI_VISION_ROUTING", "orchestrated")
    monkeypatch.setenv("GEMINI_VISION_FAST_MODEL", "gemini-3.5-flash-lite")
    monkeypatch.setenv("GEMINI_VISION_STRONG_MODEL", "gemini-4-hydrogen")

    # Build a 2-page PDF: page 1 digital flat (triggers fast -> low conf -> strong),
    # page 2 scanned image (triggers strong -> 429 -> fallback to fast).
    doc = pymupdf.open()
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text(pymupdf.Point(45, 110), "Full Name:", fontsize=10, fontname="helv")
    p1.draw_line(pymupdf.Point(130, 112), pymupdf.Point(450, 112))

    p2 = doc.new_page(width=595, height=842)
    img = Image.new("RGB", (600, 800), "white")
    draw = ImageDraw.Draw(img)
    draw.text((40, 60), "Signature:", fill="black")
    import io

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    p2.insert_image(pymupdf.Rect(0, 0, 595, 842), stream=buf.getvalue())
    pdf_path = _save_temp_pdf(doc)

    calls = []

    def fake_single_page(client, model_name, png_bytes, page_scrape):
        pnum = page_scrape["page_number"]
        calls.append((pnum, model_name))
        if pnum == 1 and model_name == "gemini-3.5-flash-lite":
            return (
                1,
                [
                    {
                        "type": "text",
                        "field_key": "full_name",
                        "label": "Full name",
                        "question_text": "Full Name",
                        "x_pct": 0.22,
                        "y_pct": 0.12,
                        "width_pct": 0.5,
                        "height_pct": 0.025,
                        "page_number": 1,
                        "confidence": 0.62,
                        "detection_source": "vision",
                    }
                ],
                "Page 1",
                [],
                None,
                None,
            )
        if pnum == 1 and model_name == "gemini-4-hydrogen":
            return (
                1,
                [
                    {
                        "type": "text",
                        "field_key": "full_name",
                        "label": "Full name",
                        "question_text": "Full Name",
                        "x_pct": 0.22,
                        "y_pct": 0.12,
                        "width_pct": 0.5,
                        "height_pct": 0.025,
                        "page_number": 1,
                        "confidence": 0.94,
                        "detection_source": "vision_snapped",
                    }
                ],
                "Page 1",
                [],
                None,
                None,
            )
        if pnum == 2 and model_name == "gemini-4-hydrogen":
            raise RuntimeError("429 RESOURCE_EXHAUSTED: Free tier quota exceeded")
        return (
            2,
            [
                {
                    "type": "image",
                    "field_key": "applicant_signature",
                    "label": "Signature",
                    "question_text": "Applicant Signature",
                    "x_pct": 0.1,
                    "y_pct": 0.2,
                    "width_pct": 0.3,
                    "height_pct": 0.08,
                    "page_number": 2,
                    "confidence": 0.88,
                    "detection_source": "vision",
                }
            ],
            "Page 2",
            [],
            "Signature:",
            None,
        )

    try:
        candidates = [
            _make_page_scrape(1, page_type="digital_flat"),
            _make_page_scrape(2, page_type="scanned_image"),
        ]
        with patch("vision_analyzer._analyze_single_page_vision", side_effect=fake_single_page):
            res = analyze_pages_with_vision(pdf_path, candidates)

        assert (1, "gemini-3.5-flash-lite") in calls
        assert (1, "gemini-4-hydrogen") in calls
        assert (2, "gemini-4-hydrogen") in calls
        assert (2, "gemini-3.5-flash-lite") in calls
        assert res["models_by_page"][1] == "gemini-4-hydrogen"
        assert res["models_by_page"][2] == "gemini-3.5-flash-lite"
        assert len(res["mappings"]) == 2
        assert res["mappings"][0]["confidence"] == 0.94
    finally:
        if os.path.exists(pdf_path):
            os.remove(pdf_path)


def test_faq_occupied_text_rejected_and_sections_disambiguated_roundtrip(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    doc = pymupdf.open()

    # Page 1: FAQ page with printed Q & A inside bordered boxes (not fillable fields!)
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text(pymupdf.Point(45, 70), "FREQUENTLY ASKED QUESTIONS", fontsize=14, fontname="hebo")
    p1.draw_rect(pymupdf.Rect(45, 95, 550, 175))
    p1.insert_text(
        pymupdf.Point(55, 115),
        "Q: What will the development levy be used for?",
        fontsize=10,
        fontname="hebo",
    )
    p1.insert_text(
        pymupdf.Point(55, 138),
        "A: It covers paved roads, underground drainage, and perimeter fencing.",
        fontsize=10,
        fontname="helv",
    )
    p1.draw_rect(pymupdf.Rect(45, 195, 550, 275))
    p1.insert_text(
        pymupdf.Point(55, 215),
        "Q: What do I get after completion of payments for the land?",
        fontsize=10,
        fontname="hebo",
    )
    p1.insert_text(
        pymupdf.Point(55, 238),
        "A: You receive your Deed of Assignment, Survey Plan, and Allocation Letter.",
        fontsize=10,
        fontname="helv",
    )

    # Page 2: 2-section form with repeated Address and Phone prompts across sections
    p2 = doc.new_page(width=595, height=842)
    p2.insert_text(pymupdf.Point(45, 70), "PERSONAL DETAILS", fontsize=13, fontname="hebo")
    p2.insert_text(pymupdf.Point(45, 110), "Address:", fontsize=10, fontname="helv")
    p2.draw_line(pymupdf.Point(140, 112), pymupdf.Point(520, 112))
    p2.insert_text(pymupdf.Point(45, 150), "Phone:", fontsize=10, fontname="helv")
    p2.draw_line(pymupdf.Point(140, 152), pymupdf.Point(520, 152))

    p2.insert_text(pymupdf.Point(45, 240), "CURRENT EMPLOYMENT DETAILS", fontsize=13, fontname="hebo")
    p2.insert_text(pymupdf.Point(45, 280), "Address:", fontsize=10, fontname="helv")
    p2.draw_line(pymupdf.Point(140, 282), pymupdf.Point(520, 282))
    p2.insert_text(pymupdf.Point(45, 320), "Phone:", fontsize=10, fontname="helv")
    p2.draw_line(pymupdf.Point(140, 322), pymupdf.Point(520, 322))

    pdf_path = _save_temp_pdf(doc)
    try:
        analysis = analyze_pdf_document(pdf_path, use_vision=False)
        mappings = analysis["mappings"]

        # Page 1 FAQs must NOT become form fields, and MUST appear in scraped_storage key_values
        p1_fields = [m for m in mappings if m["page_number"] == 1]
        assert p1_fields == []
        p1_scraped = analysis["scraped_storage"]["pages"][0]
        assert p1_scraped["faq_count"] >= 2
        kv_keys = " ".join(kv["key"] for kv in p1_scraped["key_values"])
        assert "development levy" in kv_keys.lower()

        # Page 2 must keep BOTH Address and BOTH Phone fields with distinct section-scoped keys
        p2_fields = [m for m in mappings if m["page_number"] == 2]
        assert len(p2_fields) == 4
        keys = [m["field_key"] for m in p2_fields]
        assert len(set(keys)) == 4

        dict_resp = build_dictionary_format_from_mappings(
            template_id=1,
            document_name="FAQ and Form",
            page_count=2,
            mappings=[SimpleNamespace(**m) for m in mappings],
            analysis_method=analysis["analysis_method"],
        )
        assert "[PERSONAL DETAILS]" in dict_resp.blank_dictionary_text
        assert "[CURRENT EMPLOYMENT DETAILS]" in dict_resp.blank_dictionary_text

        # Round-trip section-grouped Paste / Share Text with identical bare labels under each [Section]
        pasted = (
            "[PERSONAL DETAILS]\n"
            "Address: 12 Marina Way\n"
            "Phone: +234 800 111 2222\n\n"
            "[CURRENT EMPLOYMENT DETAILS]\n"
            "Address: 99 Victoria Island\n"
            "Phone: +234 800 333 4444\n"
        )
        parsed = parse_input_text(
            raw_text=pasted,
            expected_fields=[f.model_dump() for f in dict_resp.fields],
        )
        vals = parsed.fields
        assert len(vals) == 4
        assert set(vals.values()) == {
            "12 Marina Way",
            "+234 800 111 2222",
            "99 Victoria Island",
            "+234 800 333 4444",
        }
    finally:
        if os.path.exists(pdf_path):
            os.remove(pdf_path)


def test_wave2_escalation_timeout_preserves_wave1_fast_vision_result(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-key")
    monkeypatch.setenv("GEMINI_VISION_ROUTING", "orchestrated")
    monkeypatch.setenv("GEMINI_VISION_FAST_MODEL", "gemini-3.5-flash-lite")
    monkeypatch.setenv("GEMINI_VISION_STRONG_MODEL", "gemini-4-hydrogen")

    doc = pymupdf.open()
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text(pymupdf.Point(45, 110), "Full Name:", fontsize=10, fontname="helv")
    p1.draw_line(pymupdf.Point(130, 112), pymupdf.Point(450, 112))
    pdf_path = _save_temp_pdf(doc)

    calls = []

    def fake_single_page(client, model_name, png_bytes, page_scrape):
        pnum = page_scrape["page_number"]
        calls.append((pnum, model_name))
        if model_name == "gemini-3.5-flash-lite":
            return (
                pnum,
                [
                    {
                        "type": "text",
                        "field_key": "full_name",
                        "label": "Full Name",
                        "question_text": "Full Name:",
                        "x_pct": 0.22,
                        "y_pct": 0.12,
                        "width_pct": 0.5,
                        "height_pct": 0.025,
                        "page_number": pnum,
                        "confidence": 0.65,
                        "detection_source": "vision",
                    }
                ],
                "Page 1 summary",
                [],
                None,
                None,
            )
        raise TimeoutError("ReadTimeout waiting for strong model")

    try:
        candidates = [_make_page_scrape(1, page_type="digital_flat")]
        with patch("vision_analyzer._analyze_single_page_vision", side_effect=fake_single_page):
            res = analyze_pages_with_vision(pdf_path, candidates)

        assert (1, "gemini-3.5-flash-lite") in calls
        assert (1, "gemini-4-hydrogen") in calls
        assert 1 in res["inspected_pages"]
        assert res["models_by_page"][1] == "gemini-3.5-flash-lite"
        assert res["warning"] is None
        assert len(res["mappings"]) == 1
        assert res["mappings"][0]["field_key"] == "full_name"
    finally:
        if os.path.exists(pdf_path):
            os.remove(pdf_path)


def test_wave1_strong_timeout_falls_back_to_fast_model(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-key")
    monkeypatch.setenv("GEMINI_VISION_ROUTING", "orchestrated")
    monkeypatch.setenv("GEMINI_VISION_FAST_MODEL", "gemini-3.5-flash-lite")
    monkeypatch.setenv("GEMINI_VISION_STRONG_MODEL", "gemini-4-hydrogen")

    doc = pymupdf.open()
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text(pymupdf.Point(45, 110), "Options:", fontsize=10, fontname="helv")
    pdf_path = _save_temp_pdf(doc)

    calls = []

    def fake_single_page(client, model_name, png_bytes, page_scrape):
        pnum = page_scrape["page_number"]
        calls.append((pnum, model_name))
        if model_name == "gemini-4-hydrogen":
            raise TimeoutError("ReadTimeout")
        return (
            pnum,
            [
                {
                    "type": "checkbox",
                    "field_key": "option",
                    "label": "Option",
                    "question_text": "Options:",
                    "match_value": "Yes",
                    "x_pct": 0.2,
                    "y_pct": 0.14,
                    "page_number": pnum,
                    "confidence": 0.88,
                    "detection_source": "vision",
                }
            ],
            "Dense checkbox page",
            [],
            None,
            None,
        )

    try:
        dense_cb_ps = _make_page_scrape(
            1,
            page_type="digital_flat",
            geometry={
                "underlines": [],
                "text_boxes": [],
                "table_cells": [],
                "checkbox_candidates": [{"cx_pct": 0.1, "cy_pct": 0.1} for _ in range(8)],
                "radio_glyphs": [],
                "large_boxes": [],
            },
        )
        with patch("vision_analyzer._analyze_single_page_vision", side_effect=fake_single_page):
            res = analyze_pages_with_vision(pdf_path, [dense_cb_ps])

        assert calls == [(1, "gemini-4-hydrogen"), (1, "gemini-3.5-flash-lite")]
        assert 1 in res["inspected_pages"]
        assert res["models_by_page"][1] == "gemini-3.5-flash-lite"
        assert res["warning"] is None
        assert len(res["mappings"]) == 1
    finally:
        if os.path.exists(pdf_path):
            os.remove(pdf_path)
