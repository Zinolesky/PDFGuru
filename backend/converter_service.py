import csv
import html
import importlib.util
import io
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from typing import Any, Dict, List, Optional, Tuple

import pymupdf
from PIL import Image, ImageOps

LIBREOFFICE_EXTENSIONS = frozenset(
    {".docx", ".doc", ".odt", ".rtf", ".xlsx", ".xls", ".ods", ".pptx", ".ppt", ".odp"}
)
IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"})
MARKUP_EXTENSIONS = frozenset({".html", ".htm", ".md", ".txt", ".csv"})

SUPPORTED_FROM_PDF_FORMATS = (
    "docx",
    "xlsx",
    "pptx",
    "ocr_pdf",
    "png",
    "jpg",
    "jpeg",
    "csv",
    "md",
    "html",
    "txt",
)


def _find_libreoffice_binary() -> Optional[str]:
    return shutil.which("soffice") or shutil.which("libreoffice")


def _find_tesseract_available() -> bool:
    return bool(shutil.which("tesseract") or os.getenv("TESSDATA_PREFIX"))


def _safe_stem(filename: Optional[str], default: str = "document") -> str:
    base = os.path.splitext(os.path.basename(filename or default))[0]
    cleaned = re.sub(r"[^a-zA-Z0-9_\-]+", "_", base).strip("_")
    return cleaned or default


def get_supported_formats() -> Dict[str, Any]:
    """Returns supported To-PDF and From-PDF formats plus runtime engine availability."""
    engines = {
        "libreoffice": bool(_find_libreoffice_binary()),
        "tesseract": _find_tesseract_available(),
        "pdf2docx": importlib.util.find_spec("pdf2docx") is not None,
        "docx": importlib.util.find_spec("docx") is not None,
        "pptx": importlib.util.find_spec("pptx") is not None,
        "openpyxl": importlib.util.find_spec("openpyxl") is not None,
    }
    return {
        "to_pdf": {
            "office": sorted(LIBREOFFICE_EXTENSIONS),
            "images": sorted(IMAGE_EXTENSIONS),
            "markup": sorted(MARKUP_EXTENSIONS),
        },
        "from_pdf": list(SUPPORTED_FROM_PDF_FORMATS),
        "engines": engines,
    }


def _render_html_story_to_pdf(
    html_str: str,
    *,
    landscape: bool = False,
    max_pages: int = 100,
) -> bytes:
    """Renders an HTML document to paginated A4 PDF bytes via PyMuPDF Story."""
    paper = "a4-l" if landscape else "a4"
    mediabox = pymupdf.paper_rect(paper)
    where = mediabox + (36, 36, -36, -36)

    story = pymupdf.Story(html=html_str)
    buf = io.BytesIO()
    writer = pymupdf.DocumentWriter(buf)
    pages_written = 0
    more = True
    while more and pages_written < max_pages:
        dev = writer.begin_page(mediabox)
        more, _ = story.place(where)
        story.draw(dev, None)
        writer.end_page()
        pages_written += 1
    writer.close()
    return buf.getvalue()


def _inline_markdown_to_html(text: str) -> str:
    escaped = html.escape(text)
    escaped = re.sub(r"`([^`]+)`", r"<code>\1</code>", escaped)
    escaped = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", escaped)
    escaped = re.sub(r"\*([^*]+)\*", r"<em>\1</em>", escaped)
    return escaped


def _markdown_to_html_document(md_text: str) -> str:
    lines = md_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    parts: List[str] = []
    in_code = False
    in_list = False
    code_buf: List[str] = []

    def close_list() -> None:
        nonlocal in_list
        if in_list:
            parts.append("</ul>")
            in_list = False

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("```"):
            close_list()
            if in_code:
                parts.append(
                    "<pre style='background:#f1f5f9;padding:8px;border-radius:4px;font-family:monospace;font-size:9pt;'>"
                    + html.escape("\n".join(code_buf))
                    + "</pre>"
                )
                code_buf = []
                in_code = False
            else:
                in_code = True
            continue

        if in_code:
            code_buf.append(line)
            continue

        if not stripped:
            close_list()
            continue

        h_match = re.match(r"^(#{1,4})\s+(.*)$", stripped)
        if h_match:
            close_list()
            lvl = len(h_match.group(1))
            parts.append(f"<h{lvl}>{_inline_markdown_to_html(h_match.group(2))}</h{lvl}>")
            continue

        if re.match(r"^[-*•]\s+", stripped):
            if not in_list:
                parts.append("<ul>")
                in_list = True
            item_txt = re.sub(r"^[-*•]\s+", "", stripped)
            parts.append(f"<li>{_inline_markdown_to_html(item_txt)}</li>")
            continue

        close_list()
        parts.append(f"<p>{_inline_markdown_to_html(stripped)}</p>")

    close_list()
    if in_code and code_buf:
        parts.append("<pre>" + html.escape("\n".join(code_buf)) + "</pre>")

    body = "\n".join(parts) or "<p></p>"
    return (
        "<!DOCTYPE html><html><head><meta charset='utf-8'>"
        "<style>"
        "body{font-family:sans-serif;font-size:10.5pt;line-height:1.5;color:#0f172a;}"
        "h1,h2,h3,h4{color:#0f172a;margin:10pt 0 4pt 0;}"
        "p{margin:0 0 7pt 0;} ul{margin:0 0 8pt 16pt;} code{background:#f1f5f9;padding:1pt 3pt;}"
        "</style></head><body>"
        + body
        + "</body></html>"
    )


def _csv_to_pdf_bytes(raw_bytes: bytes) -> bytes:
    text = raw_bytes.decode("utf-8-sig", errors="replace")
    rows = list(csv.reader(io.StringIO(text)))
    max_cols = max((len(r) for r in rows), default=1)
    max_cols = max(1, min(max_cols, 30))

    html_rows: List[str] = []
    for idx, row in enumerate(rows[:2000]):
        padded = row[:max_cols] + [""] * max(0, max_cols - len(row))
        tag = "th" if idx == 0 else "td"
        bg = "#e2e8f0" if idx == 0 else ("#f8fafc" if idx % 2 == 1 else "#ffffff")
        cells = "".join(
            f"<{tag} style='border:1px solid #cbd5e1;padding:4pt 6pt;text-align:left;vertical-align:top;'>"
            f"{html.escape(str(cell))}</{tag}>"
            for cell in padded
        )
        html_rows.append(f"<tr style='background:{bg};'>{cells}</tr>")

    table_html = (
        "<!DOCTYPE html><html><head><meta charset='utf-8'>"
        "<style>"
        "body{font-family:sans-serif;font-size:8.5pt;color:#0f172a;}"
        "table{width:100%;border-collapse:collapse;table-layout:fixed;word-wrap:break-word;}"
        "th{font-weight:bold;color:#0f172a;}"
        "</style></head><body><table>"
        + "".join(html_rows)
        + "</table></body></html>"
    )
    return _render_html_story_to_pdf(table_html, landscape=(max_cols > 6))


def _image_to_pdf_bytes(raw_bytes: bytes) -> bytes:
    with Image.open(io.BytesIO(raw_bytes)) as img:
        img = ImageOps.exif_transpose(img)
        if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            rgba = img.convert("RGBA")
            bg.paste(rgba, mask=rgba.split()[3])
            rgb = bg
        else:
            rgb = img.convert("RGB")

        buf = io.BytesIO()
        rgb.save(buf, format="JPEG", quality=92)
        img_bytes = buf.getvalue()
        iw, ih = rgb.size

    a4 = pymupdf.paper_rect("a4")
    page_w = a4.height if iw > ih * 1.15 else a4.width
    page_h = a4.width if iw > ih * 1.15 else a4.height

    out_doc = pymupdf.open()
    try:
        page = out_doc.new_page(width=page_w, height=page_h)
        margin = 24.0
        target = pymupdf.Rect(margin, margin, page_w - margin, page_h - margin)
        page.insert_image(target, stream=img_bytes, keep_proportion=True)
        return out_doc.tobytes(deflate=True, garbage=3)
    finally:
        out_doc.close()


def _office_to_pdf_via_libreoffice(raw_bytes: bytes, ext: str, stem: str) -> bytes:
    lo_bin = _find_libreoffice_binary()
    if not lo_bin:
        raise RuntimeError(
            "LibreOffice is not installed in this environment. Deploy the Docker container backend to convert Office files."
        )

    with tempfile.TemporaryDirectory() as tmp_dir:
        in_path = os.path.join(tmp_dir, f"{stem}{ext}")
        out_dir = os.path.join(tmp_dir, "out")
        profile_dir = os.path.join(tmp_dir, "lo_profile")
        os.makedirs(out_dir, exist_ok=True)
        os.makedirs(profile_dir, exist_ok=True)

        with open(in_path, "wb") as f:
            f.write(raw_bytes)

        profile_uri = "file://" + os.path.abspath(profile_dir).replace("\\", "/")
        env = os.environ.copy()
        env.setdefault("HOME", "/tmp" if os.name != "nt" else tmp_dir)

        cmd = [
            lo_bin,
            f"-env:UserInstallation={profile_uri}",
            "--headless",
            "--nologo",
            "--nodefault",
            "--nofirststartwizard",
            "--convert-to",
            "pdf",
            "--outdir",
            out_dir,
            in_path,
        ]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=90,
                env=env,
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("Office-to-PDF conversion timed out cleanly (90s limit).") from exc

        pdf_candidates = [
            os.path.join(out_dir, fn)
            for fn in os.listdir(out_dir)
            if fn.lower().endswith(".pdf")
        ]
        if proc.returncode != 0 or not pdf_candidates:
            err_msg = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()[:300]
            raise RuntimeError(f"LibreOffice conversion failed: {err_msg}")

        with open(pdf_candidates[0], "rb") as f:
            return f.read()


def convert_to_pdf(file_bytes: bytes, filename: str) -> Tuple[bytes, str]:
    """Converts Office documents, images, CSV, HTML, Markdown, or plain text to PDF bytes."""
    if not file_bytes:
        raise ValueError("Uploaded file is empty")
    ext = os.path.splitext(filename or "")[1].lower()
    stem = _safe_stem(filename, "converted")
    out_name = f"{stem}.pdf"

    if ext == ".pdf":
        doc = pymupdf.open(stream=file_bytes, filetype="pdf")
        try:
            return doc.tobytes(deflate=True, garbage=3), out_name
        finally:
            doc.close()

    if ext in LIBREOFFICE_EXTENSIONS:
        return _office_to_pdf_via_libreoffice(file_bytes, ext, stem), out_name

    if ext in IMAGE_EXTENSIONS:
        return _image_to_pdf_bytes(file_bytes), out_name

    if ext == ".csv":
        return _csv_to_pdf_bytes(file_bytes), out_name

    if ext in (".html", ".htm"):
        html_str = file_bytes.decode("utf-8-sig", errors="replace")
        return _render_html_story_to_pdf(html_str), out_name

    if ext == ".md":
        md_str = file_bytes.decode("utf-8-sig", errors="replace")
        return _render_html_story_to_pdf(_markdown_to_html_document(md_str)), out_name

    if ext == ".txt":
        txt_str = file_bytes.decode("utf-8-sig", errors="replace")
        html_str = (
            "<!DOCTYPE html><html><head><meta charset='utf-8'>"
            "<style>body{font-family:monospace;font-size:9.5pt;line-height:1.45;color:#0f172a;}"
            "pre{white-space:pre-wrap;word-wrap:break-word;margin:0;}</style></head>"
            f"<body><pre>{html.escape(txt_str)}</pre></body></html>"
        )
        return _render_html_story_to_pdf(html_str), out_name

    raise ValueError(f"Unsupported input file type '{ext or 'unknown'}' for To-PDF conversion.")


def _extract_tables_from_pdf(doc: pymupdf.Document) -> List[Tuple[int, List[List[str]]]]:
    extracted: List[Tuple[int, List[List[str]]]] = []
    for idx in range(len(doc)):
        page = doc[idx]
        try:
            finder = page.find_tables()
            tbls = getattr(finder, "tables", None) or []
        except Exception:
            tbls = []
        for tbl in tbls:
            try:
                rows = tbl.extract() or []
            except Exception:
                rows = []
            cleaned = [
                [str(cell or "").replace("\r", " ").strip() for cell in row]
                for row in rows
                if any(str(c or "").strip() for c in row)
            ]
            if cleaned:
                extracted.append((idx + 1, cleaned))
    return extracted


def _pdf_to_docx_bytes(pdf_bytes: bytes, stem: str) -> bytes:
    has_pdf2docx = importlib.util.find_spec("pdf2docx") is not None
    has_docx = importlib.util.find_spec("docx") is not None
    if not has_pdf2docx and not has_docx:
        raise RuntimeError(
            "Word export dependencies (pdf2docx / python-docx) are not installed in this environment."
        )

    if has_pdf2docx:
        with tempfile.TemporaryDirectory() as tmp_dir:
            in_pdf = os.path.join(tmp_dir, f"{stem}.pdf")
            out_docx = os.path.join(tmp_dir, f"{stem}.docx")
            with open(in_pdf, "wb") as f:
                f.write(pdf_bytes)
            try:
                from pdf2docx import Converter

                cv = Converter(in_pdf)
                try:
                    cv.convert(out_docx)
                finally:
                    cv.close()
                if os.path.exists(out_docx) and os.path.getsize(out_docx) > 0:
                    with open(out_docx, "rb") as f:
                        return f.read()
            except Exception:
                if not has_docx:
                    raise

    from docx import Document

    word_doc = Document()
    pdf_doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        for p_idx in range(len(pdf_doc)):
            page = pdf_doc[p_idx]
            if p_idx > 0:
                word_doc.add_page_break()
            txt = page.get_text("text").strip()
            for para in re.split(r"\n{2,}", txt):
                clean = para.strip()
                if clean:
                    word_doc.add_paragraph(clean)
            try:
                finder = page.find_tables()
                for tbl in getattr(finder, "tables", None) or []:
                    rows = tbl.extract() or []
                    if not rows:
                        continue
                    cols = max(len(r) for r in rows)
                    if cols <= 0:
                        continue
                    wt = word_doc.add_table(rows=len(rows), cols=cols)
                    for r_i, r in enumerate(rows):
                        for c_i in range(cols):
                            wt.cell(r_i, c_i).text = str(r[c_i] if c_i < len(r) and r[c_i] else "")
            except Exception:
                pass
        out = io.BytesIO()
        word_doc.save(out)
        return out.getvalue()
    finally:
        pdf_doc.close()


def _pdf_to_xlsx_bytes(pdf_bytes: bytes) -> bytes:
    if importlib.util.find_spec("openpyxl") is None:
        raise RuntimeError("openpyxl is not installed in this environment.")
    from openpyxl import Workbook
    from openpyxl.styles import Font

    wb = Workbook()
    default_ws = wb.active
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        tables = _extract_tables_from_pdf(doc)
        if tables:
            wb.remove(default_ws)
            for t_idx, (page_num, rows) in enumerate(tables, start=1):
                ws = wb.create_sheet(title=f"P{page_num}_Table{t_idx}"[:31])
                for r_idx, row in enumerate(rows, start=1):
                    for c_idx, val in enumerate(row, start=1):
                        cell = ws.cell(row=r_idx, column=c_idx, value=val)
                        if r_idx == 1:
                            cell.font = Font(bold=True)
        else:
            ws = default_ws
            ws.title = "Extracted_Text"
            ws.append(["Page", "Line", "Text"])
            for c_idx in range(1, 4):
                ws.cell(row=1, column=c_idx).font = Font(bold=True)
            for p_idx in range(len(doc)):
                lines = [ln.strip() for ln in doc[p_idx].get_text("text").splitlines() if ln.strip()]
                for l_idx, txt in enumerate(lines, start=1):
                    ws.append([p_idx + 1, l_idx, txt])

        out = io.BytesIO()
        wb.save(out)
        return out.getvalue()
    finally:
        doc.close()


def _pdf_to_pptx_bytes(pdf_bytes: bytes) -> bytes:
    if importlib.util.find_spec("pptx") is None:
        raise RuntimeError("python-pptx is not installed in this environment.")
    from pptx import Presentation
    from pptx.util import Inches

    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        if len(doc) == 0:
            raise ValueError("PDF contains no pages")
        prs = Presentation()
        first = doc[0].rect
        aspect = max(0.5, min(2.2, float(first.width) / max(1.0, float(first.height))))
        slide_h = 7.5
        slide_w = round(slide_h * aspect, 3)
        prs.slide_width = Inches(slide_w)
        prs.slide_height = Inches(slide_h)
        blank_layout = prs.slide_layouts[6]

        for idx in range(min(len(doc), 60)):
            page = doc[idx]
            pix = page.get_pixmap(dpi=150, alpha=False)
            img_stream = io.BytesIO(pix.tobytes("png"))
            slide = prs.slides.add_slide(blank_layout)
            slide.shapes.add_picture(
                img_stream, Inches(0), Inches(0), width=prs.slide_width, height=prs.slide_height
            )
            page_txt = page.get_text("text").strip()
            if page_txt:
                slide.notes_slide.notes_text_frame.text = page_txt[:5000]

        out = io.BytesIO()
        prs.save(out)
        return out.getvalue()
    finally:
        doc.close()


def _pdf_to_csv_bytes(pdf_bytes: bytes) -> bytes:
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    buf = io.StringIO()
    writer = csv.writer(buf)
    try:
        tables = _extract_tables_from_pdf(doc)
        if tables:
            for t_idx, (page_num, rows) in enumerate(tables):
                if t_idx > 0:
                    writer.writerow([])
                writer.writerow([f"# Page {page_num}"])
                for row in rows:
                    writer.writerow(row)
        else:
            writer.writerow(["Page", "Line", "Text"])
            for p_idx in range(len(doc)):
                for l_idx, ln in enumerate(
                    [s.strip() for s in doc[p_idx].get_text("text").splitlines() if s.strip()],
                    start=1,
                ):
                    writer.writerow([p_idx + 1, l_idx, ln])
        return buf.getvalue().encode("utf-8")
    finally:
        doc.close()


def _pdf_to_markdown_bytes(pdf_bytes: bytes) -> bytes:
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    sections: List[str] = []
    try:
        for p_idx in range(len(doc)):
            page = doc[p_idx]
            page_parts: List[str] = [f"<!-- Page {p_idx + 1} -->"]
            t_dict = page.get_text("dict") or {}
            for block in t_dict.get("blocks", []):
                if block.get("type") != 0:
                    continue
                b_lines: List[str] = []
                max_sz = 10.0
                is_bold = False
                for line in block.get("lines", []):
                    spans = [s for s in line.get("spans", []) if (s.get("text") or "").strip()]
                    if not spans:
                        continue
                    txt = "".join(s.get("text", "") for s in spans).strip()
                    if not txt:
                        continue
                    b_lines.append(txt)
                    for s in spans:
                        max_sz = max(max_sz, float(s.get("size") or 10.0))
                        if (int(s.get("flags") or 0) & 16) or "bold" in str(s.get("font") or "").lower():
                            is_bold = True
                joined = " ".join(b_lines).strip()
                if not joined:
                    continue
                if max_sz >= 15.0 or (max_sz >= 12.0 and is_bold and len(joined) <= 90):
                    prefix = "#" if max_sz >= 16.0 else "##"
                    page_parts.append(f"{prefix} {joined}")
                else:
                    page_parts.append(joined)

            try:
                finder = page.find_tables()
                for tbl in getattr(finder, "tables", None) or []:
                    rows = tbl.extract() or []
                    cleaned = [[str(c or "").replace("\n", " ").strip() for c in r] for r in rows]
                    if len(cleaned) >= 1 and cleaned[0]:
                        cols = len(cleaned[0])
                        page_parts.append("| " + " | ".join(cleaned[0]) + " |")
                        page_parts.append("| " + " | ".join(["---"] * cols) + " |")
                        for row in cleaned[1:]:
                            padded = row[:cols] + [""] * max(0, cols - len(row))
                            page_parts.append("| " + " | ".join(padded) + " |")
            except Exception:
                pass

            sections.append("\n\n".join(page_parts))
        return "\n\n---\n\n".join(sections).encode("utf-8")
    finally:
        doc.close()


def _pdf_to_ocr_pdf_bytes(pdf_bytes: bytes) -> bytes:
    if not _find_tesseract_available():
        raise RuntimeError(
            "Tesseract OCR is not installed in this environment. Deploy the Docker container backend for OCR PDF conversion."
        )
    src_doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    out_doc = pymupdf.open()
    try:
        for idx in range(min(len(src_doc), 80)):
            page = src_doc[idx]
            pix = page.get_pixmap(dpi=200, alpha=False)
            ocr_page_pdf_bytes = pix.pdfocr_tobytes(language="eng")
            ocr_page_doc = pymupdf.open("pdf", ocr_page_pdf_bytes)
            try:
                out_doc.insert_pdf(ocr_page_doc)
            finally:
                ocr_page_doc.close()
        return out_doc.tobytes(deflate=True, garbage=3)
    finally:
        src_doc.close()
        out_doc.close()


def convert_from_pdf(
    pdf_bytes: bytes,
    filename: str,
    target_format: str,
    options: Optional[Dict[str, Any]] = None,
) -> Tuple[bytes, str, str]:
    """Converts a PDF document into DOCX, XLSX, PPTX, OCR PDF, PNG/JPG, CSV, MD, HTML, or TXT."""
    if not pdf_bytes:
        raise ValueError("Uploaded PDF is empty")
    fmt = (target_format or "").strip().lower()
    if fmt == "jpeg":
        fmt = "jpg"
    if fmt not in SUPPORTED_FROM_PDF_FORMATS:
        raise ValueError(
            f"Unsupported target format '{target_format}'. Supported: {', '.join(SUPPORTED_FROM_PDF_FORMATS)}"
        )

    stem = _safe_stem(filename, "document")
    opts = options or {}

    if fmt == "docx":
        return (
            _pdf_to_docx_bytes(pdf_bytes, stem),
            f"{stem}.docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )

    if fmt == "xlsx":
        return (
            _pdf_to_xlsx_bytes(pdf_bytes),
            f"{stem}.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )

    if fmt == "pptx":
        return (
            _pdf_to_pptx_bytes(pdf_bytes),
            f"{stem}.pptx",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        )

    if fmt == "csv":
        return _pdf_to_csv_bytes(pdf_bytes), f"{stem}.csv", "text/csv; charset=utf-8"

    if fmt == "md":
        return _pdf_to_markdown_bytes(pdf_bytes), f"{stem}.md", "text/markdown; charset=utf-8"

    if fmt == "txt":
        doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
        try:
            chunks = [
                f"--- Page {i + 1} ---\n{doc[i].get_text('text').strip()}"
                for i in range(len(doc))
            ]
            return "\n\n".join(chunks).encode("utf-8"), f"{stem}.txt", "text/plain; charset=utf-8"
        finally:
            doc.close()

    if fmt == "html":
        doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
        try:
            cards = [
                f"<section style='background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:16px;margin:16px auto;max-width:900px;'>"
                f"<div style='font-size:12px;color:#64748b;margin-bottom:8px;'>Page {i + 1}</div>"
                f"{doc[i].get_text('html')}</section>"
                for i in range(len(doc))
            ]
            doc_html = (
                "<!DOCTYPE html><html><head><meta charset='utf-8'>"
                f"<title>{html.escape(stem)}</title>"
                "<style>body{background:#f1f5f9;font-family:sans-serif;padding:16px;margin:0;}</style>"
                f"</head><body>{''.join(cards)}</body></html>"
            )
            return doc_html.encode("utf-8"), f"{stem}.html", "text/html; charset=utf-8"
        finally:
            doc.close()

    if fmt == "ocr_pdf":
        return _pdf_to_ocr_pdf_bytes(pdf_bytes), f"{stem}_searchable_ocr.pdf", "application/pdf"

    # png / jpg
    dpi = max(72, min(300, int(opts.get("dpi") or 150)))
    pil_fmt = "PNG" if fmt == "png" else "JPEG"
    media_single = "image/png" if fmt == "png" else "image/jpeg"
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        if len(doc) == 0:
            raise ValueError("PDF contains no pages")
        if len(doc) == 1:
            pix = doc[0].get_pixmap(dpi=dpi, alpha=False)
            if fmt == "png":
                img_bytes = pix.tobytes("png")
            else:
                img_bytes = pix.tobytes("jpeg", jpg_quality=92)
            return img_bytes, f"{stem}_page1.{fmt}", media_single

        zip_buf = io.BytesIO()
        with zipfile.ZipFile(zip_buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            for idx in range(min(len(doc), 100)):
                pix = doc[idx].get_pixmap(dpi=dpi, alpha=False)
                if pil_fmt == "PNG":
                    b = pix.tobytes("png")
                else:
                    b = pix.tobytes("jpeg", jpg_quality=92)
                zf.writestr(f"{stem}_page_{idx + 1:03d}.{fmt}", b)
        return zip_buf.getvalue(), f"{stem}_{fmt}_pages.zip", "application/zip"
    finally:
        doc.close()
