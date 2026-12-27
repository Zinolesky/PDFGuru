import json
import os
import tempfile

import pymupdf
import pytest
from fastapi.testclient import TestClient

os.environ.setdefault("GEMINI_API_KEY", "your_gemini_api_key_here")
if not os.environ.get("PDFGURU_DB_PATH"):
    _tmp_fd, _tmp_path = tempfile.mkstemp(suffix="_pdfguru_stateless_test.db")
    os.close(_tmp_fd)
    os.environ["PDFGURU_DB_PATH"] = _tmp_path

import main  # noqa: E402


@pytest.fixture(scope="module")
def client():
    # Previous test modules (test_api.py) dispose and delete the shared temp SQLite file
    main.SQLModel.metadata.create_all(main.engine)
    with TestClient(main.app) as test_client:
        yield test_client


def _make_blank_form_pdf(title_marker: str = "FORM") -> bytes:
    doc = pymupdf.open()
    try:
        page = doc.new_page(width=595, height=842)
        page.insert_text((40, 60), title_marker, fontsize=14, fontname="hebo")
        page.insert_text((40, 110), "Name:", fontsize=10, fontname="helv")
        page.draw_rect(pymupdf.Rect(110, 96, 360, 116), color=(0.6, 0.6, 0.6), fill=(0.95, 0.98, 1.0))
        page.insert_text((40, 150), "Amount:", fontsize=10, fontname="helv")
        page.draw_rect(pymupdf.Rect(110, 136, 300, 156), color=(0.6, 0.6, 0.6), fill=(0.95, 0.98, 1.0))
        page.insert_text((40, 190), "Gender:", fontsize=10, fontname="helv")
        page.draw_rect(pymupdf.Rect(110, 178, 124, 192), color=(0.2, 0.2, 0.2), fill=(1, 1, 1))
        page.insert_text((130, 190), "Female", fontsize=10, fontname="helv")
        return doc.tobytes()
    finally:
        doc.close()


def _sample_mappings_payload():
    return [
        {
            "type": "text",
            "field_key": "full_name",
            "label": "Name",
            "page_number": 1,
            "x_pct": 110 / 595,
            "y_pct": 96 / 842,
            "width_pct": 250 / 595,
            "height_pct": 20 / 842,
            "font_size": 10,
            "align": "left",
        },
        {
            "type": "text",
            "field_key": "amount",
            "label": "Amount",
            "page_number": 1,
            "x_pct": 110 / 595,
            "y_pct": 136 / 842,
            "width_pct": 190 / 595,
            "height_pct": 20 / 842,
            "font_size": 10,
            "align": "left",
        },
        {
            "type": "checkbox",
            "field_key": "gender",
            "label": "Gender",
            "match_value": "Female",
            "page_number": 1,
            "x_pct": 117 / 595,
            "y_pct": 185 / 842,
            "width_pct": 14 / 595,
            "height_pct": 14 / 842,
        },
    ]


def test_generate_pdf_stateless_with_uploaded_pdf_and_mappings_when_template_missing(client: TestClient):
    pdf_bytes = _make_blank_form_pdf("LANDVEST STATELESS")
    res = client.post(
        "/api/generate-pdf",
        files={"pdf_file": ("landvest.pdf", pdf_bytes, "application/pdf")},
        data={
            "template_id": "999999",
            "expected_pdf_filename": "abc_landvest.pdf",
            "document_name": "Landvest Cooperative Society",
            "form_data": json.dumps(
                {
                    "full_name": "CYNTHIA TAIGBENU",
                    "amount": "₦12,000,000",
                    "gender": "Female",
                }
            ),
            "mappings_json": json.dumps(_sample_mappings_payload()),
        },
    )
    assert res.status_code == 200, res.text
    assert res.headers["content-type"] == "application/pdf"
    out_doc = pymupdf.open(stream=res.content, filetype="pdf")
    try:
        txt = out_doc[0].get_text("text")
        assert "LANDVEST STATELESS" in txt
        assert "CYNTHIA TAIGBENU" in txt
        assert "₦12,000,000" in txt
        # Verify checkbox checkmark vector stroke was drawn
        drawings = out_doc[0].get_drawings()
        checkmarks = [d for d in drawings if d.get("fill") is None and d.get("color")]
        assert len(checkmarks) >= 1
    finally:
        out_doc.close()


def test_generate_pdf_stateless_with_blob_url_and_ssrf_guard(client: TestClient, monkeypatch):
    # 1. Untrusted external URL must be rejected cleanly (400)
    bad_res = client.post(
        "/api/generate-pdf",
        data={
            "template_id": "999998",
            "blob_url": "https://evil.example.com/payload.pdf",
            "form_data": json.dumps({"full_name": "Test"}),
            "mappings_json": json.dumps(_sample_mappings_payload()),
        },
    )
    assert bad_res.status_code == 400

    # 2. Trusted Vercel Blob URL downloads and stamps cleanly
    pdf_bytes = _make_blank_form_pdf("BLOB STATELESS")

    async def fake_download(url: str) -> bytes:
        assert "blob.vercel-storage.com" in url
        return pdf_bytes

    monkeypatch.setattr(main, "_download_private_blob", fake_download)
    ok_res = client.post(
        "/api/generate-pdf",
        data={
            "template_id": "999998",
            "blob_url": "https://abc123.private.blob.vercel-storage.com/landvest.pdf",
            "document_name": "Blob Form",
            "form_data": json.dumps({"full_name": "BLESSINGS UWAKHONYE"}),
            "mappings_json": json.dumps(_sample_mappings_payload()),
        },
    )
    assert ok_res.status_code == 200, ok_res.text
    out_doc = pymupdf.open(stream=ok_res.content, filetype="pdf")
    try:
        txt = out_doc[0].get_text("text")
        assert "BLOB STATELESS" in txt
        assert "BLESSINGS UWAKHONYE" in txt
    finally:
        out_doc.close()


def test_generate_pdf_recycled_template_id_mismatch_prevents_wrong_pdf_stamping(client: TestClient):
    # Upload template A into DB
    pdf_a = _make_blank_form_pdf("TEMPLATE_A_WRONG")
    upload_res = client.post(
        "/api/templates",
        files={"pdf_file": ("template_a.pdf", pdf_a, "application/pdf")},
        data={"auto_analyze": "false", "use_vision": "false"},
    )
    assert upload_res.status_code == 200
    tpl_a = upload_res.json()

    # 1. Requesting template_a's numeric ID with expected_pdf_filename of a different PDF and no fallback -> 404
    mismatch_404 = client.post(
        "/api/generate-pdf",
        data={
            "template_id": str(tpl_a["id"]),
            "expected_pdf_filename": "old_container_template_b.pdf",
            "form_data": json.dumps({"full_name": "SHOULD NOT STAMP ON A"}),
        },
    )
    assert mismatch_404.status_code == 404

    # 2. Same recycled ID mismatch WITH stateless PDF B + mappings_json -> stamps PDF B (NOT A)
    pdf_b = _make_blank_form_pdf("TEMPLATE_B_CORRECT")
    ok_res = client.post(
        "/api/generate-pdf",
        files={"pdf_file": ("template_b.pdf", pdf_b, "application/pdf")},
        data={
            "template_id": str(tpl_a["id"]),
            "expected_pdf_filename": "old_container_template_b.pdf",
            "document_name": "Template B",
            "form_data": json.dumps({"full_name": "STAMPED ON B"}),
            "mappings_json": json.dumps(_sample_mappings_payload()),
        },
    )
    assert ok_res.status_code == 200, ok_res.text
    out_doc = pymupdf.open(stream=ok_res.content, filetype="pdf")
    try:
        txt = out_doc[0].get_text("text")
        assert "TEMPLATE_B_CORRECT" in txt
        assert "TEMPLATE_A_WRONG" not in txt
        assert "STAMPED ON B" in txt
    finally:
        out_doc.close()


def test_generate_pdf_404_when_template_missing_and_no_stateless_source(client: TestClient):
    res = client.post(
        "/api/generate-pdf",
        data={
            "template_id": "888888",
            "form_data": json.dumps({"full_name": "Nobody"}),
        },
    )
    assert res.status_code == 404
    assert "Document template not found" in res.json().get("detail", "")


def test_template_read_exposes_blob_fields_and_expected_filename_guard_on_mappings(client: TestClient):
    pdf_a = _make_blank_form_pdf("GUARD_TEST")
    upload_res = client.post(
        "/api/templates",
        files={"pdf_file": ("guard_test.pdf", pdf_a, "application/pdf")},
        data={"auto_analyze": "false", "use_vision": "false"},
    )
    assert upload_res.status_code == 200
    tpl = upload_res.json()
    assert "blob_url" in tpl
    assert "blob_pathname" in tpl

    # Wrong expected_pdf_filename must return 404 without mutating tpl
    bad_put = client.put(
        f"/api/templates/{tpl['id']}/mappings?expected_pdf_filename=wrong_file.pdf",
        json=_sample_mappings_payload(),
    )
    assert bad_put.status_code == 404

    # Matching expected_pdf_filename succeeds
    ok_put = client.put(
        f"/api/templates/{tpl['id']}/mappings?expected_pdf_filename={tpl['pdf_filename']}",
        json=_sample_mappings_payload(),
    )
    assert ok_put.status_code == 200
    assert len(ok_put.json()) == 3
