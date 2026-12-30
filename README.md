# PDFGuru — Universal PDF Scraper & Form Filler (PWA)

**Live App:** [https://pdfguru-liart.vercel.app](https://pdfguru-liart.vercel.app)

**PDFGuru** — Universal PDF Scraper, Form Filler, Visual Editor, Page Organizer & Multi-Format Converter PWA across four main tabs: **`Fill | Edit | Organize | Convert`** (`Adjust Boxes` opens inside `Fill`), featuring **full Dark Mode** (anti-FOUC theme toggle across all 4 tabs), **always-on preview zoom**, and persistent **Normal / Large / XL** global text size presets (`font_scale`).

---

## 1. Architecture & 4-Stage Universal Q→A Detection

1. **Stage 1 — Full Document & Vector Geometry Scrape (`backend/pdf_scraper.py`)**
   - Uses PyMuPDF (`pymupdf`) to extract every page's reading-order text lines, font sizes/bold section headings, native AcroForm widgets, and raw vector drawings (`page.get_drawings()`): horizontal underlines, rectangular input boxes, table grids/cells, small checkbox/radio shapes, and large photo/stamp frames.
   - Classifies every page (`acroform`, `digital_flat`, `scanned_image`, `prose`) and automatically hooks into local Tesseract OCR (`page.get_textpage_ocr`) if installed on the host for offline scanned pages.
2. **Stage 2 — Native AcroForm Direct Extraction (`backend/pdf_analyzer.py`)**
   - Extracts exact widget coordinates for text, multiline boxes, checkboxes, radio button groups, dropdowns, and signatures.
   - Automatically resolves cryptic widget names (`Text1`, `f1_01[0]`) to the nearest adjacent printed question/label.
3. **Stage 3 — Gemini Multimodal Vision + Geometry Snapping (`backend/vision_analyzer.py`)**
   - When `GEMINI_API_KEY` is configured, renders fillable/scanned pages and invokes `gemini-3.5-flash-lite` (configurable via `GEMINI_VISION_MODEL` / `GEMINI_MODEL`) through the official `google-genai >= 3.2.0` **Interactions API** (`client.interactions.create`) with strict JSON Schema `response_format` and `store=False`.
   - Distinguishes headings/legal prose from real questions, returns both `question_box` and `answer_box`, and snaps predicted boxes onto exact Stage 1 vector underlines, cells, and checkbox squares for pixel-sharp alignment.
4. **Stage 4 — Upgraded Offline Vector-Geometry Engine (`backend/pdf_analyzer.py`)**
   - Works completely offline (no API key required) on digital flat PDFs: detects left-labeled underlines, labels above/below/inside boxes, 2-column & multi-row tables, inline fill-in-the-blank sentences (`"I, ________, residing at ________"`), left/right vector checkboxes, and photo/signature/stamp regions.

---

## 2. Project Structure

```text
PDFGuru/
├── backend/
│   ├── assets/fonts/DejaVuSans.ttf  # Embedded Unicode font (₦, €, £, ¥, accents)
│   ├── main.py                      # FastAPI server: Fill, Edit, Redact, Convert & Profiles APIs
│   ├── models.py                    # Universal SQLModel tables & Pydantic schemas
│   ├── pdf_scraper.py               # Stage 1: Full text, AcroForm & vector geometry scraper
│   ├── vision_analyzer.py           # Stage 3: 2-tier Gemini Vision + geometry snap
│   ├── pdf_analyzer.py              # 4-stage Q->A orchestrator + dictionary format generator
│   ├── ai_service.py                # Dynamic-schema Gemini & deterministic Key:Value parser
│   ├── pdf_service.py               # Zero-drop auto-fit Unicode stamper + refill-safe clearing
│   ├── pdf_editor_service.py        # Quick Text Edit, Redact, Annotate, Compress, Protect/Unlock, Crop, Flatten
│   ├── converter_service.py         # Bidirectional To-PDF & From-PDF engine (LibreOffice, OCR, Office, Images)
│   ├── Dockerfile.vercel            # Portable container image ($PORT-aware for Vercel & Cloud Run)
│   ├── requirements-container.txt   # Extra container deps (pdf2docx, python-docx, python-pptx, openpyxl)
│   └── tests/                       # Comprehensive pytest suite
├── blob-api/
│   └── index.ts                     # Hono Vercel Service for OIDC private Blob uploads & signed URLs
├── frontend/
│   ├── src/
│   │   ├── App.jsx                  # PDFGuru PWA shell (Fill | Edit | Organize | Convert)
│   │   ├── lib/apiClient.js         # Portable API base & Blob/multipart upload helpers
│   │   ├── lib/pdfClientTools.js    # Client-side PDF Merge, Split, Organize, Watermarks & Images tools
│   │   └── components/
│   │       ├── FormFiller.jsx       # Fill orchestrator with auto-saved drafts
│   │       ├── PdfEditor.jsx        # Visual PDF editor, Quick Text Edit, Redact & Utilities
│   │       ├── PdfOrganizer.jsx     # 100% browser-side Page Organizer, Images <-> PDF & Split
│   │       ├── FileConverter.jsx    # Universal To-PDF & From-PDF / OCR converter hub
│   │       ├── TemplateBuilder.jsx  # Touch/mouse Q->A visual mapper (Adjust Boxes)
│   │       └── ...
│   └── vite.config.js               # Single-source-of-truth VitePWA + API proxy
├── docker-compose.yml
└── README.md
```

---

## 3. Running Locally

### Backend (`/backend`)
```powershell
cd backend
.\.venv\Scripts\uvicorn main:app --host 127.0.0.1 --port 8005 --reload
```
- Optional: Copy `backend/.env.example` to `backend/.env` and add `GEMINI_API_KEY` to enable Gemini Vision Q→A detection (including scanned/image-only PDFs) and AI unstructured-text extraction.
- Without a key, PDFGuru runs completely offline using AcroForm extraction, vector geometry Q→A detection, and deterministic dictionary parsing.
- Health check: `http://127.0.0.1:8005/api/health` | Swagger UI: `http://127.0.0.1:8005/docs`.

### Frontend (`/frontend`)
```powershell
cd frontend
npm install
npm run dev
```
- By default, `vite.config.js` proxies `/api` to `http://127.0.0.1:8005` (override with `VITE_API_TARGET`).
- Open the local URL printed by Vite (e.g., `http://localhost:5173`).

### Running with Docker
```bash
docker compose up --build
```
- Serves the PWA on `http://localhost:5173` and the backend API on `http://localhost:8000`.

---

## 4. Verification & Tests

```powershell
# Backend lint & test suite
cd backend
.\.venv\Scripts\ruff check .
.\.venv\Scripts\pytest -v

# Frontend production build
cd ..\frontend
npm run build
```

---

## 5. Deployment Architecture & Migrating to Google Cloud Run

PDFGuru runs today at **\$0/month** on **Vercel Services** (`vercel.json`):
- `frontend` — Vite React PWA static site + Workbox offline cache.
- `blob` — Hono service (`blob-api/index.ts`) issuing OIDC private Vercel Blob upload & download URLs.
- `backend` — Docker Container Function (`backend/Dockerfile.vercel`) bundling Python 3.12, PyMuPDF, LibreOffice headless, Tesseract OCR, `pdf2docx`, `python-docx`, `python-pptx`, and `openpyxl`.

### Migrating Backend to Google Cloud Run (For Scale / Commercialization)
Because `backend/Dockerfile.vercel` listens on `${PORT:-80}` and `frontend/src/lib/apiClient.js` reads `VITE_API_BASE_URL`, you can move the Python backend to Google Cloud Run without rewriting backend application code:

1. **Deploy the existing container to Cloud Run:**
   ```bash
   gcloud run deploy pdfguru-api \
     --source backend \
     --dockerfile backend/Dockerfile.vercel \
     --region us-central1 \
     --memory 2Gi \
     --cpu 2 \
     --timeout 300 \
     --allow-unauthenticated \
     --set-env-vars GEMINI_API_KEY=<YOUR_KEY>,PDFGURU_CORS_ORIGINS=https://pdfguru-liart.vercel.app
   ```
2. **Point the Vercel frontend at Cloud Run:**
   - Set `VITE_API_BASE_URL=https://<your-cloud-run-service-url>` in Vercel Project Environment Variables and redeploy `frontend`.
3. **(Optional) Persist uploaded templates & profiles cleanly:**
   - Swap `/tmp/pdfguru/pdfguru.db` and `uploads/` for managed Cloud SQL / GCS buckets if you outgrow stateless/ephemeral container storage.
