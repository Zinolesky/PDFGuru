import base64
import importlib.util
import json
import os
import re
import shutil
import tempfile
import uuid
from contextlib import asynccontextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, urlparse

import anyio
import httpx
import pymupdf
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from sqlalchemy import text
from sqlmodel import Session, SQLModel, create_engine, select

from ai_service import get_text_model_name, parse_input_text
from converter_service import convert_from_pdf, convert_to_pdf, get_supported_formats
from models import (
    DictionaryFormatResponse,
    DocumentTemplate,
    DocumentTemplateRead,
    FieldMapping,
    FieldMappingCreate,
    FieldMappingRead,
    ParseTextRequest,
    ParseTextResponse,
    ProfileCreate,
    ProfileRead,
    SavedProfile,
    ScrapedContentResponse,
    TemplateFromBlobRequest,
    UniversalFormData,
)
from pdf_analyzer import (
    analyze_pdf_document,
    build_dictionary_format_from_mappings,
    humanize_key,
)
from pdf_editor_service import (
    apply_pdf_edits,
    compress_pdf_bytes,
    crop_pdf_bytes,
    extract_page_text_spans,
    flatten_pdf_bytes,
    protect_pdf_bytes,
    unlock_pdf_bytes,
)
from pdf_scraper import is_local_ocr_available
from pdf_service import process_photo_image, process_signature_transparency, stamp_pdf
from seed import seed_database
from vision_analyzer import (
    get_gemini_api_key,
    get_vision_fast_model_name,
    get_vision_model_name,
    get_vision_routing_mode,
    get_vision_strong_model_name,
)

load_dotenv()

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
IS_VERCEL = os.getenv("VERCEL") == "1"
RUNTIME_DATA_DIR = "/tmp/pdfguru" if IS_VERCEL else BASE_DIR

UPLOADS_DIR = os.getenv("PDFGURU_UPLOADS_DIR") or os.path.join(RUNTIME_DATA_DIR, "uploads")
os.makedirs(UPLOADS_DIR, exist_ok=True)

DB_PATH = os.getenv("PDFGURU_DB_PATH") or os.path.join(RUNTIME_DATA_DIR, "pdfguru.db")
DATABASE_URL = f"sqlite:///{DB_PATH}"

MAX_PDF_BYTES = int(os.getenv("MAX_PDF_MB", "25")) * 1024 * 1024
MAX_IMAGE_BYTES = int(os.getenv("MAX_IMAGE_MB", "10")) * 1024 * 1024
VERCEL_RESPONSE_SAFE_BYTES = 4 * 1024 * 1024

engine = create_engine(DATABASE_URL, connect_args={"check_same_thread": False})


def get_session():
    with Session(engine) as session:
        yield session


def _ensure_sqlite_columns() -> None:
    """Non-destructive schema evolution for existing SQLite databases."""
    migrations = [
        "ALTER TABLE documenttemplate ADD COLUMN blob_url VARCHAR",
        "ALTER TABLE documenttemplate ADD COLUMN blob_pathname VARCHAR",
        "ALTER TABLE documenttemplate ADD COLUMN analysis_method VARCHAR",
        "ALTER TABLE documenttemplate ADD COLUMN analysis_summary_json VARCHAR",
        "ALTER TABLE documenttemplate ADD COLUMN scraped_content_json VARCHAR",
        "ALTER TABLE fieldmapping ADD COLUMN label VARCHAR",
        "ALTER TABLE fieldmapping ADD COLUMN question_text VARCHAR",
        "ALTER TABLE fieldmapping ADD COLUMN section VARCHAR",
        "ALTER TABLE fieldmapping ADD COLUMN qx_pct FLOAT",
        "ALTER TABLE fieldmapping ADD COLUMN qy_pct FLOAT",
        "ALTER TABLE fieldmapping ADD COLUMN qw_pct FLOAT",
        "ALTER TABLE fieldmapping ADD COLUMN qh_pct FLOAT",
        "ALTER TABLE fieldmapping ADD COLUMN align VARCHAR",
        "ALTER TABLE fieldmapping ADD COLUMN confidence FLOAT",
        "ALTER TABLE fieldmapping ADD COLUMN detection_source VARCHAR",
        "ALTER TABLE fieldmapping ADD COLUMN acroform_field_name VARCHAR",
    ]
    with engine.connect() as conn:
        for stmt in migrations:
            try:
                conn.execute(text(stmt))
                conn.commit()
            except Exception:
                pass


def _serialize_template(template: DocumentTemplate) -> DocumentTemplateRead:
    summary = None
    if template.analysis_summary_json:
        try:
            summary = json.loads(template.analysis_summary_json)
        except Exception:
            summary = None
    return DocumentTemplateRead(
        id=template.id,
        name=template.name,
        pdf_filename=template.pdf_filename,
        blob_url=template.blob_url,
        blob_pathname=template.blob_pathname,
        page_count=template.page_count,
        analysis_method=template.analysis_method,
        analysis_summary=summary,
        created_at=template.created_at,
        mappings=[FieldMappingRead.model_validate(m) for m in (template.mappings or [])],
    )


def _persist_detected_mappings(
    session: Session, template_id: int, detected: List[Dict[str, Any]]
) -> None:
    for m in detected:
        row = FieldMapping(
            template_id=template_id,
            type=m.get("type") or "text",
            field_key=m["field_key"],
            label=m.get("label") or humanize_key(m["field_key"]),
            question_text=m.get("question_text"),
            section=m.get("section"),
            match_value=m.get("match_value"),
            x_pct=max(0.0, min(1.0, float(m["x_pct"]))),
            y_pct=max(0.0, min(1.0, float(m["y_pct"]))),
            width_pct=max(0.0, min(1.0, float(m["width_pct"]))) if m.get("width_pct") is not None else None,
            height_pct=max(0.0, min(1.0, float(m["height_pct"]))) if m.get("height_pct") is not None else None,
            qx_pct=max(0.0, min(1.0, float(m["qx_pct"]))) if m.get("qx_pct") is not None else None,
            qy_pct=max(0.0, min(1.0, float(m["qy_pct"]))) if m.get("qy_pct") is not None else None,
            qw_pct=max(0.0, min(1.0, float(m["qw_pct"]))) if m.get("qw_pct") is not None else None,
            qh_pct=max(0.0, min(1.0, float(m["qh_pct"]))) if m.get("qh_pct") is not None else None,
            page_number=int(m.get("page_number") or 1),
            font_size=float(m["font_size"]) if m.get("font_size") is not None else None,
            align=m.get("align") or "left",
            confidence=float(m["confidence"]) if m.get("confidence") is not None else 1.0,
            detection_source=m.get("detection_source") or "geometry",
            acroform_field_name=m.get("acroform_field_name"),
        )
        session.add(row)


def _prune_missing_pdf_templates(session: Session) -> int:
    """Deletes stale DocumentTemplate rows whose PDF file no longer exists on disk or in Blob."""
    removed = 0
    for tpl in session.exec(select(DocumentTemplate)).all():
        pdf_path = os.path.join(UPLOADS_DIR, tpl.pdf_filename)
        if not os.path.exists(pdf_path) and not tpl.blob_url:
            session.delete(tpl)
            removed += 1
    if removed:
        session.commit()
    return removed


def _is_allowed_blob_url(blob_url: str) -> bool:
    try:
        parsed = urlparse((blob_url or "").strip())
    except Exception:
        return False
    host = (parsed.hostname or "").lower()
    return parsed.scheme == "https" and (
        host == "blob.vercel-storage.com" or host.endswith(".blob.vercel-storage.com")
    )


_CURRENT_VERCEL_OIDC_TOKEN: ContextVar[str] = ContextVar("_CURRENT_VERCEL_OIDC_TOKEN", default="")


def _resolve_blob_auth() -> Optional[Tuple[str, str]]:
    """Returns `(bearer_token, store_id)` from `BLOB_READ_WRITE_TOKEN` or Vercel OIDC env/header."""
    rw_token = os.getenv("BLOB_READ_WRITE_TOKEN", "").strip()
    if rw_token:
        parts = rw_token.split("_")
        store_id = parts[3] if len(parts) >= 4 and rw_token.startswith("vercel_blob_rw_") else ""
        return rw_token, store_id

    oidc_token = _CURRENT_VERCEL_OIDC_TOKEN.get() or os.getenv("VERCEL_OIDC_TOKEN", "").strip()
    store_id = os.getenv("BLOB_STORE_ID", "").strip()
    if oidc_token and store_id:
        if store_id.startswith("store_"):
            store_id = store_id[len("store_") :]
        return oidc_token, store_id
    return None


async def _download_private_blob(blob_url: str) -> bytes:
    if not _is_allowed_blob_url(blob_url):
        raise HTTPException(status_code=400, detail="Invalid Vercel Blob URL")
    headers: Dict[str, str] = {}
    auth = _resolve_blob_auth()
    if auth:
        headers["Authorization"] = f"Bearer {auth[0]}"
    async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
        resp = await client.get(blob_url, headers=headers)
    if resp.status_code != 200:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to download uploaded PDF from Blob storage (HTTP {resp.status_code})",
        )
    if len(resp.content) > MAX_PDF_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"PDF file exceeds maximum allowed size of {MAX_PDF_BYTES // (1024 * 1024)} MB",
        )
    return resp.content


def _is_module_available(module_name: str) -> bool:
    return importlib.util.find_spec(module_name) is not None


async def _upload_private_blob(
    pathname: str, data_bytes: bytes, content_type: str = "application/pdf"
) -> Dict[str, str]:
    auth = _resolve_blob_auth()
    if not auth:
        raise HTTPException(status_code=500, detail="Vercel Blob credentials are not configured")
    bearer_token, store_id = auth
    clean_path = pathname.lstrip("/")
    headers: Dict[str, str] = {
        "Authorization": f"Bearer {bearer_token}",
        "x-api-version": "13",
        "x-vercel-blob-access": "private",
        "x-content-type": content_type,
        "x-add-random-suffix": "1",
    }
    if store_id:
        headers["x-vercel-blob-store-id"] = store_id
    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.put(
            f"https://vercel.com/api/blob/?pathname={quote(clean_path, safe='/')}",
            content=data_bytes,
            headers=headers,
        )
    if resp.status_code not in (200, 201):
        err_preview = resp.text[:200].strip()
        detail_msg = f"Failed to store generated PDF in Blob storage (HTTP {resp.status_code})"
        if err_preview:
            detail_msg = f"{detail_msg}: {err_preview}"
        raise HTTPException(
            status_code=502,
            detail=detail_msg,
        )
    return resp.json()


async def _delete_private_blob(blob_url: Optional[str]) -> None:
    if not blob_url or not _is_allowed_blob_url(blob_url):
        return
    auth = _resolve_blob_auth()
    if not auth:
        return
    bearer_token, store_id = auth
    headers: Dict[str, str] = {
        "Authorization": f"Bearer {bearer_token}",
        "x-api-version": "13",
    }
    if store_id:
        headers["x-vercel-blob-store-id"] = store_id
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            await client.post(
                "https://vercel.com/api/blob/delete",
                json={"urls": [blob_url]},
                headers=headers,
            )
    except Exception:
        pass


async def _ensure_local_pdf_path(template: DocumentTemplate) -> str:
    pdf_path = os.path.join(UPLOADS_DIR, template.pdf_filename)
    if os.path.exists(pdf_path):
        return pdf_path
    if template.blob_url:
        pdf_bytes = await _download_private_blob(template.blob_url)
        with open(pdf_path, "wb") as f:
            f.write(pdf_bytes)
        return pdf_path
    raise HTTPException(status_code=404, detail="PDF file missing on disk")


async def _read_input_file_or_blob(
    upload: Optional[UploadFile],
    blob_url: Optional[str],
    fallback_filename: str = "document.pdf",
    max_bytes: int = MAX_PDF_BYTES,
) -> Tuple[bytes, str]:
    """Reads an uploaded file or downloads a private Vercel Blob URL into bytes + filename."""
    if upload is not None:
        raw = await upload.read()
        if not raw:
            raise HTTPException(status_code=400, detail="Uploaded file is empty")
        if len(raw) > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"File exceeds maximum allowed size of {max_bytes // (1024 * 1024)} MB",
            )
        return raw, (upload.filename or fallback_filename)
    if blob_url:
        raw = await _download_private_blob(blob_url)
        if len(raw) > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"File exceeds maximum allowed size of {max_bytes // (1024 * 1024)} MB",
            )
        parsed_name = os.path.basename(urlparse(blob_url).path) or fallback_filename
        return raw, (fallback_filename if fallback_filename != "document.pdf" else parsed_name)
    raise HTTPException(status_code=400, detail="Provide an uploaded file or blob_url")


async def _return_bytes_or_blob_url(
    data_bytes: bytes,
    *,
    filename: str,
    media_type: str,
    blob_prefix: str = "outputs",
    disposition: str = "inline",
    extra_headers: Optional[Dict[str, str]] = None,
    extra_json: Optional[Dict[str, Any]] = None,
) -> Response:
    """Returns raw bytes directly or offloads >4 MB responses on Vercel to private Blob."""
    if (
        IS_VERCEL
        and len(data_bytes) > VERCEL_RESPONSE_SAFE_BYTES
        and _resolve_blob_auth() is not None
    ):
        target_path = f"{blob_prefix}/{uuid.uuid4().hex[:10]}_{filename}"
        if media_type == "application/pdf":
            blob_res = await _upload_private_blob(target_path, data_bytes)
        else:
            blob_res = await _upload_private_blob(target_path, data_bytes, content_type=media_type)
        payload: Dict[str, Any] = {
            "download_url": f"/api/blob-url?pathname={quote(blob_res['pathname'])}",
            "filename": filename,
        }
        if extra_json:
            payload.update(extra_json)
        return JSONResponse(payload)

    headers = {
        "Content-Disposition": f'{disposition}; filename="{filename}"',
    }
    if extra_headers:
        headers.update(extra_headers)
    return Response(
        content=data_bytes,
        media_type=media_type,
        headers=headers,
    )


_DB_INITIALIZED = False


def ensure_db_initialized() -> None:
    """Idempotently creates tables, applies SQLite migrations, and seeds default PDFs."""
    global _DB_INITIALIZED
    if _DB_INITIALIZED:
        return
    if not IS_VERCEL and not os.getenv("PDFGURU_DB_PATH") and not os.path.exists(DB_PATH):
        legacy_db = os.path.join(BASE_DIR, "docufill.db")
        if os.path.exists(legacy_db):
            try:
                shutil.copy2(legacy_db, DB_PATH)
            except OSError:
                pass
    SQLModel.metadata.create_all(engine)
    _ensure_sqlite_columns()
    with Session(engine) as session:
        seed_database(session, UPLOADS_DIR)
        _prune_missing_pdf_templates(session)
    _DB_INITIALIZED = True


@asynccontextmanager
async def lifespan(app: FastAPI):
    ensure_db_initialized()
    yield


app = FastAPI(
    title="PDFGuru — Universal PDF Scraper & Form Filler",
    description="Upload any PDF document, scrape its full content, detect questions and answer regions, generate a copyable Key:Value format, and stamp completed PDFs.",
    version="3.0.0",
    lifespan=lifespan,
)

# Configurable CORS (never mixes wildcard '*' with allow_credentials=True)
raw_origins = os.getenv(
    "ALLOWED_ORIGINS",
    "http://localhost:5173,http://localhost:5174,http://127.0.0.1:5173,http://127.0.0.1:5174",
).strip()
allowed_origins = [o.strip() for o in raw_origins.split(",") if o.strip()]
is_wildcard = allowed_origins == ["*"]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=not is_wildcard,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Original-Size", "X-Compressed-Size", "Content-Disposition"],
)


@app.middleware("http")
async def optional_access_token_middleware(request: Request, call_next):
    """Ensures DB is initialized (including on serverless cold starts) and enforces optional PDFGURU_ACCESS_TOKEN."""
    oidc_header = request.headers.get("x-vercel-oidc-token", "").strip()
    token_reset = _CURRENT_VERCEL_OIDC_TOKEN.set(oidc_header)
    try:
        ensure_db_initialized()
        expected_token = os.getenv("PDFGURU_ACCESS_TOKEN", "").strip()
        if expected_token and request.url.path.startswith("/api/") and request.url.path != "/api/health":
            if request.method != "OPTIONS":
                auth_hdr = request.headers.get("authorization", "")
                bearer = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else ""
                provided = request.headers.get("x-api-key", "").strip() or bearer
                if provided != expected_token:
                    return JSONResponse(status_code=401, content={"detail": "Invalid or missing access token"})
        return await call_next(request)
    finally:
        _CURRENT_VERCEL_OIDC_TOKEN.reset(token_reset)


@app.get("/api/health")
def health_check():
    return {
        "status": "ok",
        "service": "PDFGuru Universal PDF Backend",
        "gemini_model": get_text_model_name(),
        "gemini_vision_model": get_vision_model_name(),
        "gemini_vision_fast_model": get_vision_fast_model_name(),
        "gemini_vision_strong_model": get_vision_strong_model_name(),
        "gemini_vision_routing": get_vision_routing_mode(),
        "gemini_key_configured": bool(get_gemini_api_key()),
        "local_ocr_available": is_local_ocr_available(),
        "libreoffice_available": bool(shutil.which("soffice") or shutil.which("libreoffice")),
        "pdf2docx_available": _is_module_available("pdf2docx"),
        "docx_available": _is_module_available("docx"),
        "pptx_available": _is_module_available("pptx"),
        "openpyxl_available": _is_module_available("openpyxl"),
        "blob_configured": _resolve_blob_auth() is not None or bool(os.getenv("BLOB_STORE_ID", "").strip()),
    }


@app.get("/api/templates", response_model=List[DocumentTemplateRead])
def list_templates(session: Session = Depends(get_session)):
    templates = session.exec(select(DocumentTemplate).order_by(DocumentTemplate.id)).all()
    return [
        _serialize_template(t)
        for t in templates
        if os.path.exists(os.path.join(UPLOADS_DIR, t.pdf_filename)) or bool(t.blob_url)
    ]


@app.get("/api/templates/{template_id}", response_model=DocumentTemplateRead)
def get_template(template_id: int, session: Session = Depends(get_session)):
    template = session.get(DocumentTemplate, template_id)
    if not template:
        raise HTTPException(status_code=404, detail="Document template not found")
    return _serialize_template(template)


@app.get("/api/templates/{template_id}/scraped-content", response_model=ScrapedContentResponse)
def get_template_scraped_content(template_id: int, session: Session = Depends(get_session)):
    """Returns the full scraped page text, section headings, and geometry diagnostics for any uploaded PDF."""
    template = session.get(DocumentTemplate, template_id)
    if not template:
        raise HTTPException(status_code=404, detail="Document template not found")

    scraped_pages: List[Dict[str, Any]] = []
    if template.scraped_content_json:
        try:
            parsed = json.loads(template.scraped_content_json)
            scraped_pages = parsed.get("pages", [])
        except Exception:
            scraped_pages = []

    summary = None
    if template.analysis_summary_json:
        try:
            summary = json.loads(template.analysis_summary_json)
        except Exception:
            summary = None

    return ScrapedContentResponse(
        template_id=template.id,
        document_name=template.name,
        page_count=template.page_count,
        analysis_method=template.analysis_method,
        analysis_summary=summary,
        pages=scraped_pages,
    )


@app.get("/api/templates/{template_id}/dictionary-format", response_model=DictionaryFormatResponse)
def get_template_dictionary_format(
    template_id: int,
    session: Session = Depends(get_session),
):
    """Generates the authoritative field list and copyable Key: Value dictionary format."""
    template = session.get(DocumentTemplate, template_id)
    if not template:
        raise HTTPException(status_code=404, detail="Document template not found")
    mappings = session.exec(
        select(FieldMapping).where(FieldMapping.template_id == template_id)
    ).all()
    return build_dictionary_format_from_mappings(
        template_id=template.id,
        document_name=template.name,
        page_count=template.page_count,
        mappings=list(mappings),
        analysis_method=template.analysis_method,
    )


async def _create_template_from_bytes(
    *,
    pdf_bytes: bytes,
    filename: str,
    document_name: Optional[str],
    auto_analyze: bool,
    use_vision: bool,
    session: Session,
    blob_url: Optional[str] = None,
    blob_pathname: Optional[str] = None,
) -> DocumentTemplateRead:
    if not filename or not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Uploaded file must be a PDF document")
    if not pdf_bytes:
        raise HTTPException(status_code=400, detail="Uploaded PDF file is empty")
    if len(pdf_bytes) > MAX_PDF_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"PDF file exceeds maximum allowed size of {MAX_PDF_BYTES // (1024 * 1024)} MB",
        )

    try:
        doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
        page_count = len(doc)
        doc.close()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid PDF file: {exc}")

    doc_title = (document_name or "").strip()
    if not doc_title:
        base = os.path.splitext(os.path.basename(filename))[0]
        doc_title = re.sub(r"[_\-]+", " ", base).strip() or "Uploaded PDF Document"

    clean_orig = re.sub(r"[^a-zA-Z0-9._\-]", "_", os.path.basename(filename))
    safe_filename = f"{uuid.uuid4().hex[:10]}_{clean_orig}"
    filepath = os.path.join(UPLOADS_DIR, safe_filename)
    with open(filepath, "wb") as f:
        f.write(pdf_bytes)

    analysis_method = "manual"
    analysis_summary_json = None
    scraped_content_json = None
    detected_mappings: List[Dict[str, Any]] = []

    try:
        if auto_analyze:
            analysis = await anyio.to_thread.run_sync(
                lambda: analyze_pdf_document(filepath, use_vision=use_vision)
            )
            detected_mappings = analysis["mappings"]
            analysis_method = analysis["analysis_method"]
            analysis_summary_json = json.dumps(analysis["analysis_summary"])
            scraped_content_json = json.dumps(analysis["scraped_storage"])

        template = DocumentTemplate(
            name=doc_title,
            pdf_filename=safe_filename,
            blob_url=blob_url,
            blob_pathname=blob_pathname,
            page_count=page_count,
            analysis_method=analysis_method,
            analysis_summary_json=analysis_summary_json,
            scraped_content_json=scraped_content_json,
        )
        session.add(template)
        session.commit()
        session.refresh(template)

        if detected_mappings:
            _persist_detected_mappings(session, template.id, detected_mappings)
            session.commit()
            session.refresh(template)
    except Exception:
        session.rollback()
        if os.path.exists(filepath):
            try:
                os.remove(filepath)
            except OSError:
                pass
        raise

    return _serialize_template(template)


@app.post("/api/templates", response_model=DocumentTemplateRead)
async def create_template(
    document_name: Optional[str] = Form(None),
    auto_analyze: bool = Form(True),
    use_vision: bool = Form(True),
    pdf_file: UploadFile = File(...),
    session: Session = Depends(get_session),
):
    """
    Uploads ANY PDF document, scrapes its full content & vector geometry, detects questions
    and answer locations (AcroForm -> Gemini Vision + Geometry Snapping -> Offline Vector Engine),
    and returns the ready-to-fill document template.
    """
    pdf_bytes = await pdf_file.read()
    return await _create_template_from_bytes(
        pdf_bytes=pdf_bytes,
        filename=pdf_file.filename or "",
        document_name=document_name,
        auto_analyze=auto_analyze,
        use_vision=use_vision,
        session=session,
    )


@app.post("/api/templates/from-blob", response_model=DocumentTemplateRead)
async def create_template_from_blob(
    payload: TemplateFromBlobRequest,
    session: Session = Depends(get_session),
):
    """Ingests a PDF uploaded directly to Vercel Blob (>4.5 MB safe) and runs the analyzer."""
    pdf_bytes = await _download_private_blob(payload.blob_url)
    pathname = payload.blob_pathname
    if not pathname:
        pathname = urlparse(payload.blob_url).path.lstrip("/")
    return await _create_template_from_bytes(
        pdf_bytes=pdf_bytes,
        filename=payload.filename,
        document_name=payload.document_name,
        auto_analyze=payload.auto_analyze,
        use_vision=payload.use_vision,
        session=session,
        blob_url=payload.blob_url,
        blob_pathname=pathname or None,
    )


@app.post("/api/templates/{template_id}/analyze", response_model=DocumentTemplateRead)
async def analyze_existing_template(
    template_id: int,
    use_vision: bool = True,
    expected_pdf_filename: Optional[str] = None,
    session: Session = Depends(get_session),
):
    """Re-scrapes and re-analyzes an uploaded PDF document, refreshing its detected Q->A mappings."""
    template = session.get(DocumentTemplate, template_id)
    if not template or (
        expected_pdf_filename and template.pdf_filename != expected_pdf_filename
    ):
        raise HTTPException(status_code=404, detail="Document template not found")
    pdf_path = await _ensure_local_pdf_path(template)

    analysis = await anyio.to_thread.run_sync(
        lambda: analyze_pdf_document(pdf_path, use_vision=use_vision)
    )

    existing = session.exec(
        select(FieldMapping).where(FieldMapping.template_id == template_id)
    ).all()
    for item in existing:
        session.delete(item)
    session.commit()

    template.analysis_method = analysis["analysis_method"]
    template.analysis_summary_json = json.dumps(analysis["analysis_summary"])
    template.scraped_content_json = json.dumps(analysis["scraped_storage"])
    session.add(template)
    _persist_detected_mappings(session, template.id, analysis["mappings"])
    session.commit()
    session.refresh(template)
    return _serialize_template(template)


@app.delete("/api/templates/{template_id}")
async def delete_template(
    template_id: int,
    expected_pdf_filename: Optional[str] = None,
    session: Session = Depends(get_session),
):
    template = session.get(DocumentTemplate, template_id)
    if not template or (
        expected_pdf_filename and template.pdf_filename != expected_pdf_filename
    ):
        raise HTTPException(status_code=404, detail="Document template not found")

    pdf_filename = template.pdf_filename
    blob_url = template.blob_url
    session.delete(template)
    session.commit()

    # Clean up uploaded PDF file if no other template references it
    still_used = session.exec(
        select(DocumentTemplate).where(DocumentTemplate.pdf_filename == pdf_filename)
    ).first()
    if not still_used:
        pdf_path = os.path.join(UPLOADS_DIR, pdf_filename)
        if os.path.exists(pdf_path):
            try:
                os.remove(pdf_path)
            except OSError:
                pass
        await _delete_private_blob(blob_url)

    return {"deleted": True, "id": template_id}


@app.get("/api/templates/{template_id}/pdf")
async def get_template_pdf(template_id: int, session: Session = Depends(get_session)):
    template = session.get(DocumentTemplate, template_id)
    if not template:
        raise HTTPException(status_code=404, detail="Document template not found")
    pdf_path = os.path.join(UPLOADS_DIR, template.pdf_filename)
    if IS_VERCEL and template.blob_pathname and (
        not os.path.exists(pdf_path) or os.path.getsize(pdf_path) > VERCEL_RESPONSE_SAFE_BYTES
    ):
        return RedirectResponse(
            url=f"/api/blob-url?pathname={quote(template.blob_pathname)}",
            status_code=302,
        )
    pdf_path = await _ensure_local_pdf_path(template)
    return FileResponse(pdf_path, media_type="application/pdf", filename=template.pdf_filename)


@app.get("/api/templates/{template_id}/page-image/{page_number}")
async def get_template_page_image(
    template_id: int, page_number: int = 1, session: Session = Depends(get_session)
):
    """High-DPI PNG fallback render of a PDF page using PyMuPDF (sync -> runs in worker threadpool)."""
    template = session.get(DocumentTemplate, template_id)
    if not template:
        raise HTTPException(status_code=404, detail="Document template not found")
    pdf_path = await _ensure_local_pdf_path(template)
    doc = pymupdf.open(pdf_path)
    idx = max(0, min(len(doc) - 1, page_number - 1))
    page = doc[idx]
    scale = 1200.0 / max(1.0, float(page.rect.width))
    pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale))
    png_bytes = pix.tobytes("png")
    doc.close()
    return Response(content=png_bytes, media_type="image/png")


@app.put("/api/templates/{template_id}/mappings", response_model=List[FieldMappingRead])
def save_template_mappings(
    template_id: int,
    mappings: List[FieldMappingCreate],
    expected_pdf_filename: Optional[str] = None,
    session: Session = Depends(get_session),
):
    template = session.get(DocumentTemplate, template_id)
    if not template or (
        expected_pdf_filename and template.pdf_filename != expected_pdf_filename
    ):
        raise HTTPException(status_code=404, detail="Document template not found")

    existing = session.exec(
        select(FieldMapping).where(FieldMapping.template_id == template_id)
    ).all()
    for item in existing:
        session.delete(item)
    session.commit()

    saved: List[FieldMapping] = []
    for m in mappings:
        row = FieldMapping(
            template_id=template_id,
            type=m.type,
            field_key=m.field_key,
            label=m.label or humanize_key(m.field_key),
            question_text=m.question_text,
            section=m.section,
            match_value=m.match_value,
            x_pct=max(0.0, min(1.0, m.x_pct)),
            y_pct=max(0.0, min(1.0, m.y_pct)),
            width_pct=max(0.0, min(1.0, m.width_pct)) if m.width_pct is not None else None,
            height_pct=max(0.0, min(1.0, m.height_pct)) if m.height_pct is not None else None,
            qx_pct=max(0.0, min(1.0, m.qx_pct)) if m.qx_pct is not None else None,
            qy_pct=max(0.0, min(1.0, m.qy_pct)) if m.qy_pct is not None else None,
            qw_pct=max(0.0, min(1.0, m.qw_pct)) if m.qw_pct is not None else None,
            qh_pct=max(0.0, min(1.0, m.qh_pct)) if m.qh_pct is not None else None,
            page_number=m.page_number or 1,
            font_size=m.font_size if m.font_size is not None else (10.0 if m.type in ("text", "multiline") else None),
            align=m.align or "left",
            confidence=m.confidence if m.confidence is not None else 1.0,
            detection_source=m.detection_source or "manual",
            acroform_field_name=m.acroform_field_name,
        )
        session.add(row)
        saved.append(row)

    session.commit()
    for row in saved:
        session.refresh(row)
    return saved


@app.post("/api/parse-dictionary", response_model=ParseTextResponse)
@app.post("/api/parse-text", response_model=ParseTextResponse)
def parse_text_endpoint(
    payload: ParseTextRequest,
    session: Session = Depends(get_session),
) -> ParseTextResponse:
    """
    Parses filled Key: Value dictionary text or unstructured messages into field values
    matching the active PDF document's detected inputs and checkbox options.
    """
    if not payload.raw_text or not payload.raw_text.strip():
        raise HTTPException(status_code=400, detail="raw_text is required")

    expected_fields = payload.expected_fields
    if not expected_fields and payload.template_id:
        template = session.get(DocumentTemplate, payload.template_id)
        if template:
            mappings = session.exec(
                select(FieldMapping).where(FieldMapping.template_id == payload.template_id)
            ).all()
            spec = build_dictionary_format_from_mappings(
                template_id=template.id,
                document_name=template.name,
                page_count=template.page_count,
                mappings=list(mappings),
                analysis_method=template.analysis_method,
            )
            expected_fields = [f.model_dump() for f in spec.fields if f.type != "image"]

    return parse_input_text(payload.raw_text, expected_fields=expected_fields)


def _decode_data_url_or_base64(b64_str: Optional[str]) -> Optional[bytes]:
    if not b64_str:
        return None
    if "," in b64_str and b64_str.strip().startswith("data:"):
        b64_str = b64_str.split(",", 1)[1]
    return base64.b64decode(b64_str)


@app.post("/api/process-image-preview")
async def process_image_preview_endpoint(
    image_file: Optional[UploadFile] = File(None),
    image: Optional[UploadFile] = File(None),
    mode: str = Form("signature"),  # "signature" | "photo"
    threshold: int = Form(205),
    rotate_deg: int = Form(0),
    smart_crop: bool = Form(True),
):
    upload = image_file or image
    if not upload:
        raise HTTPException(status_code=400, detail="Missing image file")
    raw_bytes = await upload.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Empty image file")
    if len(raw_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"Image exceeds maximum allowed size of {MAX_IMAGE_BYTES // (1024 * 1024)} MB",
        )
    try:
        if mode in ("photo", "passport"):
            out_bytes = await anyio.to_thread.run_sync(
                lambda: process_photo_image(raw_bytes, rotate_deg=rotate_deg, smart_crop=smart_crop)
            )
        else:
            out_bytes = await anyio.to_thread.run_sync(
                lambda: process_signature_transparency(raw_bytes, threshold=threshold, rotate_deg=rotate_deg)
            )
        return Response(content=out_bytes, media_type="image/png")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Image processing failed: {exc}")


def _apply_mapping_overrides(
    mappings: List[FieldMapping], raw_overrides: Any
) -> List[FieldMapping]:
    """
    Applies optional per-request `{mapping_id: {x_pct, y_pct, width_pct, height_pct, font_size}}`
    coordinate overrides onto transient detached FieldMapping clones without mutating the DB.
    """
    if not raw_overrides:
        return list(mappings)
    if isinstance(raw_overrides, str):
        raw_str = raw_overrides.strip()
        if not raw_str:
            return list(mappings)
        try:
            raw_overrides = json.loads(raw_str)
        except Exception:
            return list(mappings)

    override_by_id: Dict[int, Dict[str, Any]] = {}
    if isinstance(raw_overrides, dict):
        for k, v in raw_overrides.items():
            if isinstance(v, dict):
                try:
                    override_by_id[int(k)] = v
                except (TypeError, ValueError):
                    continue
    elif isinstance(raw_overrides, list):
        for v in raw_overrides:
            if isinstance(v, dict) and v.get("id") is not None:
                try:
                    override_by_id[int(v["id"])] = v
                except (TypeError, ValueError):
                    continue

    if not override_by_id:
        return list(mappings)

    resolved: List[FieldMapping] = []
    for m in mappings:
        patch = override_by_id.get(m.id) if m.id is not None else None
        if not patch:
            resolved.append(m)
            continue
        data = m.model_dump()
        for coord_key in ("x_pct", "y_pct", "width_pct", "height_pct"):
            if patch.get(coord_key) is not None:
                try:
                    data[coord_key] = max(0.0, min(1.0, float(patch[coord_key])))
                except (TypeError, ValueError):
                    pass
        if patch.get("font_size") is not None:
            try:
                data["font_size"] = max(5.0, min(36.0, float(patch["font_size"])))
            except (TypeError, ValueError):
                pass
        if patch.get("align") in ("left", "center", "right"):
            data["align"] = patch["align"]
        if patch.get("page_number") is not None:
            try:
                data["page_number"] = max(1, int(patch["page_number"]))
            except (TypeError, ValueError):
                pass
        resolved.append(FieldMapping.model_validate(data))
    return resolved


def _parse_stateless_mappings(raw_mappings: Any) -> List[FieldMapping]:
    """Parses client-supplied mappings JSON into detached FieldMapping objects for stateless stamping."""
    if raw_mappings is None:
        return []
    if isinstance(raw_mappings, str):
        raw_str = raw_mappings.strip()
        if not raw_str:
            return []
        try:
            parsed = json.loads(raw_str)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid mappings_json: {exc}")
    else:
        parsed = raw_mappings

    if not isinstance(parsed, list):
        raise HTTPException(status_code=400, detail="mappings_json must be a JSON array")

    def _clamp_opt(val: Any) -> Optional[float]:
        if val is None or val == "":
            return None
        try:
            return max(0.0, min(1.0, float(val)))
        except (TypeError, ValueError):
            return None

    out: List[FieldMapping] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        field_key = str(item.get("field_key") or "").strip()
        if not field_key:
            continue
        raw_id = item.get("id")
        parsed_id: Optional[int] = None
        if raw_id is not None and raw_id != "":
            try:
                parsed_id = int(raw_id)
            except (TypeError, ValueError):
                parsed_id = None
        try:
            x_pct = max(0.0, min(1.0, float(item.get("x_pct") or 0.0)))
            y_pct = max(0.0, min(1.0, float(item.get("y_pct") or 0.0)))
        except (TypeError, ValueError):
            raise HTTPException(
                status_code=400,
                detail=f"Invalid coordinates for mapping '{field_key}'",
            )
        raw_fs = item.get("font_size")
        parsed_fs: Optional[float] = None
        if raw_fs is not None and raw_fs != "":
            try:
                parsed_fs = max(5.0, min(36.0, float(raw_fs)))
            except (TypeError, ValueError):
                parsed_fs = None
        raw_conf = item.get("confidence")
        parsed_conf = 1.0
        if raw_conf is not None and raw_conf != "":
            try:
                parsed_conf = max(0.0, min(1.0, float(raw_conf)))
            except (TypeError, ValueError):
                parsed_conf = 1.0
        try:
            page_num = max(1, int(item.get("page_number") or 1))
        except (TypeError, ValueError):
            page_num = 1
        align_val = str(item.get("align") or "left").lower()
        if align_val not in ("left", "center", "right"):
            align_val = "left"

        out.append(
            FieldMapping(
                id=parsed_id,
                template_id=0,
                type=str(item.get("type") or "text"),
                field_key=field_key,
                label=item.get("label") or humanize_key(field_key),
                question_text=item.get("question_text"),
                section=item.get("section"),
                match_value=item.get("match_value"),
                x_pct=x_pct,
                y_pct=y_pct,
                width_pct=_clamp_opt(item.get("width_pct")),
                height_pct=_clamp_opt(item.get("height_pct")),
                qx_pct=_clamp_opt(item.get("qx_pct")),
                qy_pct=_clamp_opt(item.get("qy_pct")),
                qw_pct=_clamp_opt(item.get("qw_pct")),
                qh_pct=_clamp_opt(item.get("qh_pct")),
                page_number=page_num,
                font_size=parsed_fs,
                align=align_val,
                confidence=parsed_conf,
                detection_source=item.get("detection_source") or "manual",
                acroform_field_name=item.get("acroform_field_name"),
            )
        )
    return out


def _parse_optional_int(val: Any) -> Optional[int]:
    if val is None or val == "":
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


@app.post("/api/generate-pdf")
async def generate_pdf_endpoint(
    request: Request,
    session: Session = Depends(get_session),
):
    content_type = request.headers.get("content-type", "")
    image_slots: Dict[str, Dict[str, Any]] = {}
    template_id: Optional[int] = None
    expected_pdf_filename: Optional[str] = None
    document_name_str: Optional[str] = None
    raw_mappings_json: Any = None
    blob_url_str: Optional[str] = None
    pdf_upload: Optional[UploadFile] = None
    raw_mapping_overrides: Any = None
    passport_bytes: Optional[bytes] = None
    signature_bytes: Optional[bytes] = None
    witness_signature_bytes: Optional[bytes] = None
    signature_threshold: int = 205
    passport_rotate: int = 0
    signature_rotate: int = 0
    witness_signature_rotate: int = 0
    passport_smart_crop: bool = True
    font_scale: float = 1.0

    if "application/json" in content_type:
        body = await request.json()
        template_id = _parse_optional_int(body.get("template_id"))
        expected_pdf_filename = str(body.get("expected_pdf_filename") or "").strip() or None
        document_name_str = str(body.get("document_name") or "").strip() or None
        raw_mappings_json = body.get("mappings_json")
        blob_url_str = str(body.get("blob_url") or "").strip() or None
        raw_mapping_overrides = body.get("mapping_overrides")
        raw_form = body.get("form_data", {})
        if isinstance(raw_form, str):
            raw_form = json.loads(raw_form)
        form_data = UniversalFormData(**raw_form)
        passport_bytes = _decode_data_url_or_base64(
            body.get("photo_image_base64") or body.get("passport_image_base64") or body.get("passport_image")
        )
        signature_bytes = _decode_data_url_or_base64(
            body.get("signature_image_base64") or body.get("signature_image")
        )
        witness_signature_bytes = _decode_data_url_or_base64(
            body.get("witness_signature_image_base64") or body.get("witness_signature_image")
        )
        signature_threshold = int(body.get("signature_threshold", 205))
        passport_rotate = int(body.get("passport_rotate", 0))
        signature_rotate = int(body.get("signature_rotate", 0))
        witness_signature_rotate = int(body.get("witness_signature_rotate", 0))
        passport_smart_crop = bool(body.get("passport_smart_crop", True))
        if body.get("font_scale") is not None and body.get("font_scale") != "":
            try:
                font_scale = max(0.75, min(1.6, float(body.get("font_scale"))))
            except (TypeError, ValueError):
                font_scale = 1.0

        # Support arbitrary dynamic image slots in JSON: body["images"] = {field_key: {data_url, mode, rotate_deg, ...}}
        raw_images = body.get("images") or {}
        if isinstance(raw_images, dict):
            for slot_key, cfg in raw_images.items():
                if isinstance(cfg, dict) and cfg.get("data"):
                    img_b = _decode_data_url_or_base64(cfg["data"])
                    if img_b:
                        image_slots[slot_key] = {
                            "bytes": img_b,
                            "mode": cfg.get("mode", "signature"),
                            "rotate_deg": int(cfg.get("rotate_deg", 0)),
                            "threshold": int(cfg.get("threshold", signature_threshold)),
                            "smart_crop": bool(cfg.get("smart_crop", True)),
                        }
    else:
        form = await request.form()
        template_id = _parse_optional_int(form.get("template_id"))
        raw_exp_fn = form.get("expected_pdf_filename")
        expected_pdf_filename = str(raw_exp_fn).strip() if isinstance(raw_exp_fn, str) and raw_exp_fn.strip() else None
        raw_doc_name = form.get("document_name")
        document_name_str = str(raw_doc_name).strip() if isinstance(raw_doc_name, str) and raw_doc_name.strip() else None
        raw_mappings_json = form.get("mappings_json")
        raw_blob_url = form.get("blob_url")
        blob_url_str = str(raw_blob_url).strip() if isinstance(raw_blob_url, str) and raw_blob_url.strip() else None
        raw_pdf_item = form.get("pdf_file")
        pdf_upload = raw_pdf_item if (raw_pdf_item is not None and hasattr(raw_pdf_item, "read")) else None
        raw_mapping_overrides = form.get("mapping_overrides")
        raw_form_str = form.get("form_data", "{}")
        form_data_dict = json.loads(raw_form_str) if isinstance(raw_form_str, str) else raw_form_str
        form_data = UniversalFormData(**form_data_dict)

        if form.get("signature_threshold") is not None:
            signature_threshold = int(form.get("signature_threshold"))
        if form.get("passport_rotate") is not None:
            passport_rotate = int(form.get("passport_rotate"))
        if form.get("signature_rotate") is not None:
            signature_rotate = int(form.get("signature_rotate"))
        if form.get("witness_signature_rotate") is not None:
            witness_signature_rotate = int(form.get("witness_signature_rotate"))
        if form.get("passport_smart_crop") is not None:
            passport_smart_crop = str(form.get("passport_smart_crop")).lower() not in ("false", "0")
        raw_fs = form.get("font_scale")
        if raw_fs is not None and str(raw_fs).strip():
            try:
                font_scale = max(0.75, min(1.6, float(raw_fs)))
            except (TypeError, ValueError):
                font_scale = 1.0

        # Parse dynamic slot metadata JSON: {"slot_key": {"mode": "photo"|"signature", "rotate_deg": 90, "threshold": 205, "smart_crop": true}}
        slot_meta_map: Dict[str, Dict[str, Any]] = {}
        raw_slot_meta = form.get("image_slots_meta")
        if isinstance(raw_slot_meta, str) and raw_slot_meta.strip():
            try:
                slot_meta_map = json.loads(raw_slot_meta)
            except Exception:
                slot_meta_map = {}

        # Read any dynamic `image_slot__<field_key>` uploaded files
        for form_key, val in form.multi_items():
            if form_key.startswith("image_slot__"):
                slot_key = form_key[len("image_slot__") :]
                if hasattr(val, "read"):
                    img_b = await val.read()
                    if img_b:
                        if len(img_b) > MAX_IMAGE_BYTES:
                            raise HTTPException(status_code=413, detail=f"Image for '{slot_key}' exceeds size limit")
                        meta = slot_meta_map.get(slot_key, {})
                        image_slots[slot_key] = {
                            "bytes": img_b,
                            "mode": meta.get("mode"),
                            "rotate_deg": int(meta.get("rotate_deg", 0)),
                            "threshold": int(meta.get("threshold", signature_threshold)),
                            "smart_crop": bool(meta.get("smart_crop", True)),
                        }

        # Backwards-compatible named image uploads
        async def _read_optional_upload(key_name: str) -> Optional[bytes]:
            item = form.get(key_name)
            if item and hasattr(item, "read"):
                b = await item.read()
                if b and len(b) > MAX_IMAGE_BYTES:
                    raise HTTPException(status_code=413, detail=f"Image '{key_name}' exceeds size limit")
                return b or None
            if isinstance(item, str) and item:
                return _decode_data_url_or_base64(item)
            return None

        passport_bytes = await _read_optional_upload("passport_image") or await _read_optional_upload("photo_image")
        signature_bytes = await _read_optional_upload("signature_image")
        witness_signature_bytes = await _read_optional_upload("witness_signature_image")

    template = (
        session.get(DocumentTemplate, template_id)
        if (template_id is not None and template_id > 0)
        else None
    )
    # Recycled-ID collision guard: never stamp onto a different PDF after container restart
    if template is not None and expected_pdf_filename and template.pdf_filename != expected_pdf_filename:
        template = None

    def _run_stamp(target_pdf_path: str, resolved_mappings_list: List[FieldMapping]) -> bytes:
        return stamp_pdf(
            pdf_path=target_pdf_path,
            mappings=resolved_mappings_list,
            form_data=form_data,
            image_slots=image_slots,
            passport_bytes=passport_bytes,
            signature_bytes=signature_bytes,
            witness_signature_bytes=witness_signature_bytes,
            signature_threshold=signature_threshold,
            passport_rotate=passport_rotate,
            signature_rotate=signature_rotate,
            witness_signature_rotate=witness_signature_rotate,
            passport_smart_crop=passport_smart_crop,
            font_scale=font_scale,
        )

    if template is not None:
        try:
            pdf_path = await _ensure_local_pdf_path(template)
        except HTTPException as exc:
            if exc.status_code == 404 and (pdf_upload is not None or blob_url_str):
                template = None
            else:
                raise

    if template is not None:
        mappings = session.exec(
            select(FieldMapping).where(FieldMapping.template_id == template.id)
        ).all()
        resolved_mappings = _apply_mapping_overrides(list(mappings), raw_mapping_overrides)
        doc_name = template.name
        stamped_bytes = await anyio.to_thread.run_sync(
            lambda: _run_stamp(pdf_path, resolved_mappings)
        )
    else:
        if pdf_upload is None and not blob_url_str:
            raise HTTPException(status_code=404, detail="Document template not found")

        pdf_bytes, resolved_name = await _read_input_file_or_blob(
            pdf_upload,
            blob_url_str,
            fallback_filename=expected_pdf_filename or "document.pdf",
        )
        try:
            check_doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
            check_doc.close()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid PDF file: {exc}")

        stateless_mappings = _parse_stateless_mappings(raw_mappings_json)
        resolved_mappings = _apply_mapping_overrides(stateless_mappings, raw_mapping_overrides)
        doc_name = (
            document_name_str
            or os.path.splitext(os.path.basename(resolved_name))[0]
            or "Document"
        )

        def _stamp_in_temp() -> bytes:
            with tempfile.TemporaryDirectory() as tmp_dir:
                tmp_pdf_path = os.path.join(tmp_dir, "stateless_source.pdf")
                with open(tmp_pdf_path, "wb") as f:
                    f.write(pdf_bytes)
                return _run_stamp(tmp_pdf_path, resolved_mappings)

        stamped_bytes = await anyio.to_thread.run_sync(_stamp_in_temp)

    fd_dict = form_data.model_dump()
    safe_doc = re.sub(r"[^a-zA-Z0-9_\-]", "_", doc_name.replace("—", "-"))
    person_label = (
        fd_dict.get("last_name")
        or fd_dict.get("surname")
        or fd_dict.get("first_name")
        or fd_dict.get("full_name")
        or "Completed"
    )
    safe_person = re.sub(r"[^a-zA-Z0-9_\-]", "_", str(person_label).replace(" ", "_"))
    filename = f"PDFGuru_{safe_doc}_{safe_person}.pdf"

    return await _return_bytes_or_blob_url(
        stamped_bytes,
        filename=filename,
        media_type="application/pdf",
        blob_prefix="stamped",
        disposition="inline",
    )


# =============================================================================
# SAVED DATA PROFILES (REUSABLE ACROSS ANY PDF DOCUMENT)
# =============================================================================
@app.get("/api/profiles", response_model=List[ProfileRead])
def list_profiles(session: Session = Depends(get_session)):
    rows = session.exec(select(SavedProfile).order_by(SavedProfile.updated_at.desc())).all()
    out: List[ProfileRead] = []
    for r in rows:
        try:
            d = json.loads(r.data_json or "{}")
        except Exception:
            d = {}
        out.append(
            ProfileRead(
                id=r.id,
                name=r.name,
                data=d,
                created_at=r.created_at,
                updated_at=r.updated_at,
            )
        )
    return out


@app.post("/api/profiles", response_model=ProfileRead)
def create_profile(payload: ProfileCreate, session: Session = Depends(get_session)):
    clean_name = payload.name.strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Profile name is required")
    now = datetime.now(timezone.utc)
    clean_data = {k: v for k, v in (payload.data or {}).items() if v is not None and str(v).strip() != ""}
    row = SavedProfile(
        name=clean_name,
        data_json=json.dumps(clean_data),
        created_at=now,
        updated_at=now,
    )
    session.add(row)
    session.commit()
    session.refresh(row)
    return ProfileRead(
        id=row.id,
        name=row.name,
        data=clean_data,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


@app.put("/api/profiles/{profile_id}", response_model=ProfileRead)
def update_profile(profile_id: int, payload: ProfileCreate, session: Session = Depends(get_session)):
    row = session.get(SavedProfile, profile_id)
    if not row:
        raise HTTPException(status_code=404, detail="Profile not found")
    clean_name = payload.name.strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Profile name is required")
    clean_data = {k: v for k, v in (payload.data or {}).items() if v is not None and str(v).strip() != ""}
    row.name = clean_name
    row.data_json = json.dumps(clean_data)
    row.updated_at = datetime.now(timezone.utc)
    session.add(row)
    session.commit()
    session.refresh(row)
    return ProfileRead(
        id=row.id,
        name=row.name,
        data=clean_data,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


@app.delete("/api/profiles/{profile_id}")
def delete_profile(profile_id: int, session: Session = Depends(get_session)):
    row = session.get(SavedProfile, profile_id)
    if not row:
        raise HTTPException(status_code=404, detail="Profile not found")
    session.delete(row)
    session.commit()
    return {"deleted": True, "id": profile_id}


@app.get("/api/samples/{asset_name}")
def get_sample_asset(asset_name: str):
    allowed = {
        "photo": "sample_photo.png",
        "passport": "sample_photo.png",
        "signature": "sample_signature.png",
        "witness_signature": "sample_witness_signature.png",
    }
    if asset_name not in allowed:
        raise HTTPException(status_code=404, detail="Sample asset not found")
    path = os.path.join(UPLOADS_DIR, "samples", allowed[asset_name])
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="Sample file not generated yet")
    return FileResponse(path, media_type="image/png")


# =============================================================================
# STATELESS PDF EDITOR, REDACTION & UTILITY ENDPOINTS
# =============================================================================
def _safe_out_pdf_name(orig_name: str, suffix: str) -> str:
    stem = os.path.splitext(os.path.basename(orig_name or "document.pdf"))[0]
    clean = re.sub(r"[^a-zA-Z0-9_\-]+", "_", stem).strip("_") or "document"
    return f"{clean}_{suffix}.pdf"


def _parse_page_numbers_arg(pages_raw: Optional[str]) -> Optional[List[int]]:
    if not pages_raw or not str(pages_raw).strip():
        return None
    out: List[int] = []
    for tok in str(pages_raw).split(","):
        part = tok.strip()
        if not part:
            continue
        m = re.match(r"^(\d+)\s*-\s*(\d+)$", part)
        if m:
            a, b = int(m.group(1)), int(m.group(2))
            if a > b:
                a, b = b, a
            out.extend(range(max(1, a), b + 1))
        elif part.isdigit():
            val = int(part)
            if val >= 1:
                out.append(val)
    return out or None


@app.post("/api/edit/text-spans")
async def edit_extract_text_spans(
    pdf_file: Optional[UploadFile] = File(None),
    blob_url: Optional[str] = Form(None),
    page_number: int = Form(1),
):
    pdf_bytes, _ = await _read_input_file_or_blob(pdf_file, blob_url)
    try:
        return await anyio.to_thread.run_sync(
            lambda: extract_page_text_spans(pdf_bytes, page_number=page_number)
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to read PDF spans: {exc}")


@app.post("/api/edit/apply")
async def edit_apply_endpoint(request: Request):
    form = await request.form()
    pdf_upload = form.get("pdf_file")
    upload_obj = pdf_upload if (pdf_upload is not None and hasattr(pdf_upload, "read")) else None
    blob_url_val = form.get("blob_url")
    blob_url_str = str(blob_url_val).strip() if isinstance(blob_url_val, str) and blob_url_val.strip() else None
    orig_name = str(form.get("filename") or "").strip() or "document.pdf"

    pdf_bytes, resolved_name = await _read_input_file_or_blob(
        upload_obj,
        blob_url_str,
        fallback_filename=orig_name,
    )

    raw_edits = form.get("edits_json") or "[]"
    try:
        edits = json.loads(raw_edits if isinstance(raw_edits, str) else "[]")
        if not isinstance(edits, list):
            raise ValueError("edits_json must be a JSON array")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid edits_json: {exc}")

    uploaded_images: Dict[str, bytes] = {}
    for form_key, val in form.multi_items():
        if form_key.startswith("image__") and hasattr(val, "read"):
            img_id = form_key[len("image__") :]
            img_b = await val.read()
            if img_b:
                if len(img_b) > MAX_IMAGE_BYTES:
                    raise HTTPException(status_code=413, detail=f"Image '{img_id}' exceeds size limit")
                uploaded_images[img_id] = img_b

    try:
        out_bytes = await anyio.to_thread.run_sync(
            lambda: apply_pdf_edits(pdf_bytes, edits, uploaded_images=uploaded_images)
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to apply PDF edits: {exc}")

    out_name = _safe_out_pdf_name(resolved_name, "edited")
    return await _return_bytes_or_blob_url(
        out_bytes,
        filename=out_name,
        media_type="application/pdf",
        blob_prefix="edited",
        disposition="inline",
    )


@app.post("/api/edit/compress")
async def edit_compress_endpoint(
    pdf_file: Optional[UploadFile] = File(None),
    blob_url: Optional[str] = Form(None),
    filename: Optional[str] = Form(None),
    level: str = Form("balanced"),
):
    pdf_bytes, resolved_name = await _read_input_file_or_blob(
        pdf_file, blob_url, fallback_filename=filename or "document.pdf"
    )
    try:
        res = await anyio.to_thread.run_sync(
            lambda: compress_pdf_bytes(pdf_bytes, level=level)
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Compression failed: {exc}")

    out_name = _safe_out_pdf_name(resolved_name, "compressed")
    return await _return_bytes_or_blob_url(
        res["bytes"],
        filename=out_name,
        media_type="application/pdf",
        blob_prefix="compressed",
        disposition="attachment",
        extra_headers={
            "X-Original-Size": str(res["original_size"]),
            "X-Compressed-Size": str(res["compressed_size"]),
        },
        extra_json={
            "original_size": res["original_size"],
            "compressed_size": res["compressed_size"],
        },
    )


@app.post("/api/edit/protect")
async def edit_protect_endpoint(
    pdf_file: Optional[UploadFile] = File(None),
    blob_url: Optional[str] = Form(None),
    filename: Optional[str] = Form(None),
    user_password: str = Form(...),
    owner_password: Optional[str] = Form(None),
    allow_print: bool = Form(True),
    allow_copy: bool = Form(False),
    allow_modify: bool = Form(False),
):
    pdf_bytes, resolved_name = await _read_input_file_or_blob(
        pdf_file, blob_url, fallback_filename=filename or "document.pdf"
    )
    try:
        out_bytes = await anyio.to_thread.run_sync(
            lambda: protect_pdf_bytes(
                pdf_bytes,
                user_password=user_password,
                owner_password=owner_password,
                allow_print=allow_print,
                allow_copy=allow_copy,
                allow_modify=allow_modify,
            )
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to protect PDF: {exc}")

    return await _return_bytes_or_blob_url(
        out_bytes,
        filename=_safe_out_pdf_name(resolved_name, "protected"),
        media_type="application/pdf",
        blob_prefix="protected",
        disposition="attachment",
    )


@app.post("/api/edit/unlock")
async def edit_unlock_endpoint(
    pdf_file: Optional[UploadFile] = File(None),
    blob_url: Optional[str] = Form(None),
    filename: Optional[str] = Form(None),
    password: str = Form(""),
):
    pdf_bytes, resolved_name = await _read_input_file_or_blob(
        pdf_file, blob_url, fallback_filename=filename or "document.pdf"
    )
    try:
        out_bytes = await anyio.to_thread.run_sync(
            lambda: unlock_pdf_bytes(pdf_bytes, password=password)
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to unlock PDF: {exc}")

    return await _return_bytes_or_blob_url(
        out_bytes,
        filename=_safe_out_pdf_name(resolved_name, "unlocked"),
        media_type="application/pdf",
        blob_prefix="unlocked",
        disposition="attachment",
    )


@app.post("/api/edit/crop")
async def edit_crop_endpoint(
    pdf_file: Optional[UploadFile] = File(None),
    blob_url: Optional[str] = Form(None),
    filename: Optional[str] = Form(None),
    top_pct: float = Form(0.0),
    right_pct: float = Form(0.0),
    bottom_pct: float = Form(0.0),
    left_pct: float = Form(0.0),
    pages: Optional[str] = Form(None),
):
    pdf_bytes, resolved_name = await _read_input_file_or_blob(
        pdf_file, blob_url, fallback_filename=filename or "document.pdf"
    )
    page_list = _parse_page_numbers_arg(pages)
    try:
        out_bytes = await anyio.to_thread.run_sync(
            lambda: crop_pdf_bytes(
                pdf_bytes,
                top_pct=top_pct,
                right_pct=right_pct,
                bottom_pct=bottom_pct,
                left_pct=left_pct,
                page_numbers=page_list,
            )
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to crop PDF: {exc}")

    return await _return_bytes_or_blob_url(
        out_bytes,
        filename=_safe_out_pdf_name(resolved_name, "cropped"),
        media_type="application/pdf",
        blob_prefix="cropped",
        disposition="attachment",
    )


@app.post("/api/edit/flatten")
async def edit_flatten_endpoint(
    pdf_file: Optional[UploadFile] = File(None),
    blob_url: Optional[str] = Form(None),
    filename: Optional[str] = Form(None),
    strip_metadata: bool = Form(True),
):
    pdf_bytes, resolved_name = await _read_input_file_or_blob(
        pdf_file, blob_url, fallback_filename=filename or "document.pdf"
    )
    try:
        out_bytes = await anyio.to_thread.run_sync(
            lambda: flatten_pdf_bytes(pdf_bytes, strip_metadata=strip_metadata)
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to flatten PDF: {exc}")

    return await _return_bytes_or_blob_url(
        out_bytes,
        filename=_safe_out_pdf_name(resolved_name, "flattened"),
        media_type="application/pdf",
        blob_prefix="flattened",
        disposition="attachment",
    )


# =============================================================================
# STATELESS MULTI-FORMAT FILE CONVERTER ENDPOINTS
# =============================================================================
@app.get("/api/convert/formats")
def convert_formats_endpoint():
    return get_supported_formats()


@app.post("/api/convert/to-pdf")
async def convert_to_pdf_endpoint(
    file: Optional[UploadFile] = File(None),
    pdf_file: Optional[UploadFile] = File(None),
    blob_url: Optional[str] = Form(None),
    filename: Optional[str] = Form(None),
):
    upload_obj = file or pdf_file
    raw_bytes, resolved_name = await _read_input_file_or_blob(
        upload_obj, blob_url, fallback_filename=filename or "document"
    )
    try:
        out_bytes, out_name = await anyio.to_thread.run_sync(
            lambda: convert_to_pdf(raw_bytes, resolved_name)
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Conversion failed: {exc}")

    return await _return_bytes_or_blob_url(
        out_bytes,
        filename=out_name,
        media_type="application/pdf",
        blob_prefix="converted",
        disposition="attachment",
    )


@app.post("/api/convert/from-pdf")
async def convert_from_pdf_endpoint(
    pdf_file: Optional[UploadFile] = File(None),
    file: Optional[UploadFile] = File(None),
    blob_url: Optional[str] = Form(None),
    filename: Optional[str] = Form(None),
    target_format: str = Form(...),
    dpi: int = Form(150),
):
    upload_obj = pdf_file or file
    raw_bytes, resolved_name = await _read_input_file_or_blob(
        upload_obj, blob_url, fallback_filename=filename or "document.pdf"
    )
    try:
        out_bytes, out_name, media_type = await anyio.to_thread.run_sync(
            lambda: convert_from_pdf(
                raw_bytes,
                resolved_name,
                target_format=target_format,
                options={"dpi": dpi},
            )
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Conversion failed: {exc}")

    return await _return_bytes_or_blob_url(
        out_bytes,
        filename=out_name,
        media_type=media_type,
        blob_prefix="converted",
        disposition="attachment",
    )
