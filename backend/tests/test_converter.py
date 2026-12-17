import io
import os
import tempfile
import zipfile

import pymupdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image

os.environ.setdefault("GEMINI_API_KEY", "your_gemini_api_key_here")
if not os.environ.get("PDFGURU_DB_PATH"):
    _tmp_fd, _tmp_path = tempfile.mkstemp(suffix="_pdfguru_conv_test.db")
    os.close(_tmp_fd)
    os.environ["PDFGURU_DB_PATH"] = _tmp_path

import converter_service  # noqa: E402
import main  # noqa: E402


@pytest.fixture(scope="module")
def client():
    with TestClient(main.app) as test_client:
        yield test_client


def _make_sample_pdf_bytes(num_pages: int = 1) -> bytes:
    doc = pymupdf.open()
    try:
        for i in range(num_pages):
            page = doc.new_page(width=595, height=842)
            page.insert_text(
                (50, 80),
                f"PDFGuru Invoice Page {i + 1}",
                fontsize=16,
                fontname="hebo",
            )
            page.insert_text(
                (50, 120),
                f"Total Due: 5000 NGN on page {i + 1}",
                fontsize=11,
                fontname="helv",
            )
        return doc.tobytes()
    finally:
        doc.close()


def _make_png_bytes(color=(30, 90, 200), size=(320, 180)) -> bytes:
    img = Image.new("RGB", size, color=color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_convert_formats_endpoint(client: TestClient):
    res = client.get("/api/convert/formats")
    assert res.status_code == 200
    data = res.json()
    assert ".docx" in data["to_pdf"]["office"]
    assert ".png" in data["to_pdf"]["images"]
    assert ".csv" in data["to_pdf"]["markup"]
    for fmt in ("docx", "xlsx", "pptx", "ocr_pdf", "png", "jpg", "csv", "md", "html", "txt"):
        assert fmt in data["from_pdf"]
    assert "libreoffice" in data["engines"]
    assert "tesseract" in data["engines"]


def test_convert_to_pdf_txt_md_html_csv_and_image(client: TestClient):
    samples = [
        ("notes.txt", b"Hello PDFGuru Line 1\nSecond line here.", "text/plain", "Hello PDFGuru"),
        ("readme.md", b"# Project Title\n\n- First item\n- **Bold item**", "text/markdown", "Project Title"),
        ("page.html", b"<html><body><h1>Quarterly Report</h1><p>Revenue up</p></body></html>", "text/html", "Quarterly Report"),
        ("budget.csv", b"Item,Amount\nPlot A,150000\nSurvey,25000\n", "text/csv", "Plot A"),
    ]
    for fname, raw, mime, expected_sub in samples:
        res = client.post(
            "/api/convert/to-pdf",
            files={"file": (fname, raw, mime)},
        )
        assert res.status_code == 200, res.text
        assert res.headers["content-type"] == "application/pdf"
        out_doc = pymupdf.open(stream=res.content, filetype="pdf")
        try:
            assert len(out_doc) >= 1
            txt = "\n".join(p.get_text("text") for p in out_doc)
            assert expected_sub in txt
        finally:
            out_doc.close()

    # Image -> PDF
    png_res = client.post(
        "/api/convert/to-pdf",
        files={"file": ("scan.png", _make_png_bytes(), "image/png")},
    )
    assert png_res.status_code == 200
    img_doc = pymupdf.open(stream=png_res.content, filetype="pdf")
    try:
        assert len(img_doc) == 1
        assert len(img_doc[0].get_images(full=True)) == 1
    finally:
        img_doc.close()


def test_convert_to_pdf_office_via_mocked_libreoffice(client: TestClient, monkeypatch):
    captured_cmds = []
    sample_out = _make_sample_pdf_bytes(1)

    monkeypatch.setattr(converter_service, "_find_libreoffice_binary", lambda: "/usr/bin/soffice")

    def fake_run(cmd, capture_output=True, text=True, timeout=90, env=None):
        captured_cmds.append(cmd)
        out_dir = cmd[cmd.index("--outdir") + 1]
        in_file = cmd[-1]
        stem = os.path.splitext(os.path.basename(in_file))[0]
        with open(os.path.join(out_dir, f"{stem}.pdf"), "wb") as f:
            f.write(sample_out)

        class FakeProc:
            returncode = 0
            stdout = "ok"
            stderr = ""

        return FakeProc()

    monkeypatch.setattr(converter_service.subprocess, "run", fake_run)

    res = client.post(
        "/api/convert/to-pdf",
        files={
            "file": (
                "application_form.docx",
                b"PK\x03\x04fake-docx-bytes",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            )
        },
    )
    assert res.status_code == 200, res.text
    assert res.headers["content-type"] == "application/pdf"
    assert len(captured_cmds) == 1
    cmd = captured_cmds[0]
    assert "--headless" in cmd
    assert "--convert-to" in cmd
    assert any(arg.startswith("-env:UserInstallation=file://") for arg in cmd)


def test_convert_from_pdf_txt_md_html_csv_and_images(client: TestClient):
    pdf1 = _make_sample_pdf_bytes(1)
    pdf2 = _make_sample_pdf_bytes(2)

    for fmt, expected in (
        ("txt", "PDFGuru Invoice Page 1"),
        ("md", "PDFGuru Invoice Page 1"),
        ("html", "PDFGuru Invoice Page 1"),
        ("csv", "PDFGuru Invoice Page 1"),
    ):
        res = client.post(
            "/api/convert/from-pdf",
            files={"pdf_file": ("invoice.pdf", pdf1, "application/pdf")},
            data={"target_format": fmt},
        )
        assert res.status_code == 200, res.text
        assert expected in res.content.decode("utf-8")

    # Single-page PNG
    png_res = client.post(
        "/api/convert/from-pdf",
        files={"pdf_file": ("single.pdf", pdf1, "application/pdf")},
        data={"target_format": "png", "dpi": "150"},
    )
    assert png_res.status_code == 200
    assert png_res.headers["content-type"] == "image/png"
    with Image.open(io.BytesIO(png_res.content)) as rendered:
        assert rendered.width > 500

    # Multi-page JPG -> ZIP
    zip_res = client.post(
        "/api/convert/from-pdf",
        files={"pdf_file": ("multi.pdf", pdf2, "application/pdf")},
        data={"target_format": "jpg", "dpi": "150"},
    )
    assert zip_res.status_code == 200
    assert zip_res.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(zip_res.content), "r") as zf:
        names = sorted(zf.namelist())
        assert len(names) == 2
        assert names[0].endswith("_001.jpg")
        assert names[1].endswith("_002.jpg")


def test_convert_from_pdf_unsupported_format_returns_400(client: TestClient):
    res = client.post(
        "/api/convert/from-pdf",
        files={"pdf_file": ("sample.pdf", _make_sample_pdf_bytes(1), "application/pdf")},
        data={"target_format": "invalid_fmt"},
    )
    assert res.status_code == 400
