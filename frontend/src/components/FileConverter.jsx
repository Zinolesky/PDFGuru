import React, { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  CheckCircle2,
  Download,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileUp,
  FolderOpen,
  Layers,
  PenTool,
  Presentation,
  RefreshCw,
  ScanText,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import {
  apiFetch,
  fetchBlobOrDirectResponse,
  postFileToStatelessApi,
  postPdfToStatelessApi,
} from '../lib/apiClient';
import { triggerBlobDownload } from '../lib/pdfClientTools';
import { fetchTemplatePdfFile } from '../lib/templateCache';

const TO_PDF_ACCEPT =
  '.docx,.doc,.odt,.rtf,.xlsx,.xls,.ods,.csv,.pptx,.ppt,.odp,.html,.htm,.md,.txt,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff';

const FROM_PDF_TARGETS = [
  {
    id: 'docx',
    label: 'Word (.docx)',
    desc: 'Editable document with layout & tables',
    icon: FileText,
    engineKey: 'pdf2docx',
    fallbackEngineKey: 'docx',
  },
  {
    id: 'xlsx',
    label: 'Excel (.xlsx)',
    desc: 'Extracted tables & structured rows',
    icon: FileSpreadsheet,
    engineKey: 'openpyxl',
  },
  {
    id: 'pptx',
    label: 'PowerPoint (.pptx)',
    desc: 'Slide deck + speaker notes per page',
    icon: Presentation,
    engineKey: 'pptx',
  },
  {
    id: 'ocr_pdf',
    label: 'Searchable OCR PDF',
    desc: 'Adds selectable text layer to scans',
    icon: ScanText,
    engineKey: 'tesseract',
  },
  {
    id: 'png',
    label: 'PNG Images',
    desc: 'Lossless page render (ZIP if multi-page)',
    icon: FileImage,
  },
  {
    id: 'jpg',
    label: 'JPG Images',
    desc: 'Compact photo render (ZIP if multi-page)',
    icon: FileImage,
  },
  {
    id: 'csv',
    label: 'CSV Table',
    desc: 'Comma-separated table rows',
    icon: FileSpreadsheet,
  },
  {
    id: 'md',
    label: 'Markdown (.md)',
    desc: 'Clean headings, text & markdown tables',
    icon: FileCode,
  },
  {
    id: 'html',
    label: 'HTML (.html)',
    desc: 'Standalone readable web document',
    icon: FileCode,
  },
  {
    id: 'txt',
    label: 'Plain Text (.txt)',
    desc: 'Raw text extracted across pages',
    icon: FileText,
  },
];

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function FileConverter({
  activeTemplate,
  onOpenInFill,
  onOpenInEdit,
  onOpenInOrganize,
}) {
  const [mode, setMode] = useState('to_pdf'); // 'to_pdf' | 'from_pdf'
  const [selectedFile, setSelectedFile] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [targetFormat, setTargetFormat] = useState('docx');
  const [imageDpi, setImageDpi] = useState(150);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null);
  const [result, setResult] = useState(null); // { blob, filename, isPdf }
  const [capabilities, setCapabilities] = useState(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch('/api/convert/formats');
        if (res.ok && !cancelled) {
          const data = await res.json();
          setCapabilities(data);
        }
      } catch {
        // optional capability query
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSelectFile = (file) => {
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      setStatus({ type: 'error', text: 'File exceeds the 25 MB maximum upload limit.' });
      return;
    }
    setSelectedFile(file);
    setResult(null);
    setStatus(null);
    if (file.name.toLowerCase().endsWith('.pdf') && mode === 'to_pdf') {
      setMode('from_pdf');
    }
  };

  const handleLoadActiveTemplate = async () => {
    if (!activeTemplate) return;
    setBusy(true);
    setStatus(null);
    try {
      const file = await fetchTemplatePdfFile(activeTemplate);
      if (!file) throw new Error(`Failed to fetch "${activeTemplate.name}". Please upload the PDF directly.`);
      setMode('from_pdf');
      setSelectedFile(file);
      setResult(null);
      setStatus({
        type: 'info',
        text: `Loaded "${activeTemplate.name}.pdf" (${formatBytes(file.size)}) for conversion.`,
      });
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleConvert = async () => {
    if (!selectedFile) {
      setStatus({ type: 'error', text: 'Choose a file first.' });
      return;
    }
    if (
      mode === 'from_pdf' &&
      !selectedFile.name.toLowerCase().endsWith('.pdf') &&
      selectedFile.type !== 'application/pdf'
    ) {
      setStatus({ type: 'error', text: 'Please choose a .pdf document for From-PDF conversion.' });
      return;
    }

    setBusy(true);
    setStatus(null);
    setResult(null);
    try {
      let res;
      if (mode === 'to_pdf') {
        res = await postFileToStatelessApi('/api/convert/to-pdf', selectedFile, {}, 'file');
      } else {
        res = await postPdfToStatelessApi('/api/convert/from-pdf', selectedFile, {
          target_format: targetFormat,
          dpi: imageDpi,
        });
      }

      if (!res.ok) {
        let detail = `Conversion failed (HTTP ${res.status})`;
        try {
          const err = await res.json();
          detail = err.detail || detail;
        } catch {
          // ignore JSON parse errors
        }
        throw new Error(detail);
      }

      const { blob, filename } = await fetchBlobOrDirectResponse(res);
      const fallbackName =
        mode === 'to_pdf'
          ? `${selectedFile.name.replace(/\.[^.]+$/, '')}.pdf`
          : `${selectedFile.name.replace(/\.pdf$/i, '')}.${targetFormat === 'ocr_pdf' ? 'pdf' : targetFormat}`;
      const finalName = filename || fallbackName;
      const isPdf = finalName.toLowerCase().endsWith('.pdf') || blob.type === 'application/pdf';

      setResult({ blob, filename: finalName, isPdf });
      setStatus({
        type: 'success',
        text: `Converted to "${finalName}" (${formatBytes(blob.size)}).`,
      });
    } catch (err) {
      setStatus({ type: 'error', text: err.message || 'Conversion failed.' });
    } finally {
      setBusy(false);
    }
  };

  const makeResultPdfFile = () => {
    if (!result?.blob) return null;
    return new File([result.blob], result.filename, { type: 'application/pdf' });
  };

  const engines = capabilities?.engines || {};

  return (
    <div className="space-y-5">
      {/* Top Bar: Mode Switcher + Quick Active PDF Loader */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-800 p-1 border border-slate-200 dark:border-slate-700">
          <button
            type="button"
            data-testid="convert-mode-to-pdf"
            onClick={() => {
              setMode('to_pdf');
              setResult(null);
              setStatus(null);
            }}
            className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
              mode === 'to_pdf'
                ? 'bg-slate-900 text-white dark:bg-amber-400 dark:text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
            }`}
          >
            <ArrowLeftRight className={`w-3.5 h-3.5 ${mode === 'to_pdf' ? 'text-amber-400 dark:text-slate-950' : 'text-amber-500 dark:text-amber-400'}`} />
            Convert to PDF
          </button>
          <button
            type="button"
            data-testid="convert-mode-from-pdf"
            onClick={() => {
              setMode('from_pdf');
              setResult(null);
              setStatus(null);
            }}
            className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
              mode === 'from_pdf'
                ? 'bg-slate-900 text-white dark:bg-amber-400 dark:text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
            }`}
          >
            <Sparkles className={`w-3.5 h-3.5 ${mode === 'from_pdf' ? 'text-amber-400 dark:text-slate-950' : 'text-amber-500 dark:text-amber-400'}`} />
            Convert from PDF
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {mode === 'from_pdf' && activeTemplate?.id && (
            <button
              type="button"
              disabled={busy}
              onClick={handleLoadActiveTemplate}
              className="inline-flex items-center gap-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 dark:bg-amber-950/50 dark:hover:bg-amber-900/50 dark:text-amber-200 dark:border-amber-800/70 px-3 py-1.5 text-xs font-semibold transition cursor-pointer disabled:opacity-50"
            >
              <FolderOpen className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" />
              Use &ldquo;{activeTemplate.name}&rdquo;
            </button>
          )}
          <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">Max 25 MB per file</span>
        </div>
      </div>

      {status && (
        <div
          className={`rounded-xl px-4 py-2.5 text-xs font-medium flex items-center justify-between border ${
            status.type === 'error'
              ? 'bg-red-50 border-red-200 text-red-800 dark:bg-red-950/60 dark:border-red-900/70 dark:text-red-200'
              : status.type === 'info'
                ? 'bg-blue-50 border-blue-200 text-blue-900 dark:bg-blue-950/60 dark:border-blue-900/70 dark:text-blue-200'
                : 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/60 dark:border-emerald-900/70 dark:text-emerald-200'
          }`}
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{status.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatus(null)}
            className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Converter Card */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left: Dropzone & Selected File */}
        <div className="lg:col-span-5 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              const f = e.dataTransfer?.files?.[0];
              if (f) handleSelectFile(f);
            }}
            className={`rounded-2xl border-2 border-dashed p-7 text-center transition ${
              isDragging
                ? 'border-amber-500 bg-amber-50/70 dark:border-amber-400 dark:bg-amber-950/30'
                : 'border-slate-300 bg-slate-50/60 hover:border-slate-400 dark:border-slate-700 dark:bg-slate-950/60 dark:hover:border-slate-600'
            }`}
          >
            <div className="w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 flex items-center justify-center mx-auto mb-3">
              <FileUp className="w-6 h-6" />
            </div>
            <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
              {mode === 'to_pdf' ? 'Drop Word, Excel, PowerPoint, Image, CSV, or Text' : 'Drop a PDF to export or OCR'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-4">
              {mode === 'to_pdf'
                ? 'Supports DOCX, XLSX, PPTX, ODT, RTF, CSV, HTML, MD, TXT, PNG, JPG, WEBP'
                : 'Convert into editable Word, Excel, Slides, OCR PDF, Images, CSV, or Markdown'}
            </p>
            <label className="inline-flex items-center gap-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-semibold text-xs px-4 py-2.5 shadow-xs transition cursor-pointer">
              <Upload className="w-3.5 h-3.5 text-amber-400 dark:text-amber-600" />
              <span>Choose File</span>
              <input
                type="file"
                data-testid="converter-file-input"
                accept={mode === 'to_pdf' ? TO_PDF_ACCEPT : '.pdf,application/pdf'}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleSelectFile(f);
                  e.target.value = '';
                }}
                className="hidden"
              />
            </label>
          </div>

          {selectedFile && (
            <div className="rounded-xl bg-slate-50 border border-slate-200 dark:bg-slate-950/70 dark:border-slate-800 px-3.5 py-2.5 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">{selectedFile.name}</p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">{formatBytes(selectedFile.size)}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedFile(null);
                  setResult(null);
                }}
                className="text-xs font-semibold text-slate-500 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-400 cursor-pointer"
              >
                Clear
              </button>
            </div>
          )}

          {capabilities && mode === 'to_pdf' && (
            <div className="rounded-xl bg-slate-50 border border-slate-200 dark:bg-slate-950/70 dark:border-slate-800 p-3 space-y-1.5">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Supported Input Formats
              </p>
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 font-medium text-slate-700 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300">
                  Word / Docs (.docx, .doc, .odt, .rtf)
                </span>
                <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 font-medium text-slate-700 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300">
                  Spreadsheets (.xlsx, .xls, .ods, .csv)
                </span>
                <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 font-medium text-slate-700 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300">
                  Slides (.pptx, .ppt, .odp)
                </span>
                <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 font-medium text-slate-700 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300">
                  Images &amp; Text (.png, .jpg, .webp, .md, .html, .txt)
                </span>
              </div>
              {engines.libreoffice === false && (
                <p className="text-[11px] text-amber-700 dark:text-amber-400 pt-1">
                  Note: LibreOffice is not available on this host, so Office files (.docx/.xlsx/.pptx) require the container deployment. Images, CSV, HTML, Markdown, and TXT convert directly.
                </p>
              )}
            </div>
          )}
        </div>

        {/* Right: Target Options + Action + Result Handoff */}
        <div className="lg:col-span-7 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
          {mode === 'to_pdf' ? (
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Output Format: Clean PDF</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Preserves formatting, tables, charts, and embedded fonts via LibreOffice / PyMuPDF.
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Choose Export Format</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Pick how you want your PDF converted or OCR-indexed.
                  </p>
                </div>
                {(targetFormat === 'png' || targetFormat === 'jpg') && (
                  <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                    <span>Resolution:</span>
                    <select
                      value={imageDpi}
                      onChange={(e) => setImageDpi(Number(e.target.value))}
                      className="rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-2 py-1 text-xs font-semibold"
                    >
                      <option value={150}>150 DPI</option>
                      <option value={200}>200 DPI</option>
                      <option value={300}>300 DPI</option>
                    </select>
                  </label>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {FROM_PDF_TARGETS.map((item) => {
                  const Icon = item.icon;
                  const isSelected = targetFormat === item.id;
                  const unavailable =
                    capabilities &&
                    item.engineKey &&
                    engines[item.engineKey] === false &&
                    !(item.fallbackEngineKey && engines[item.fallbackEngineKey]);

                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`convert-target-${item.id}`}
                      onClick={() => {
                        setTargetFormat(item.id);
                        setResult(null);
                      }}
                      className={`text-left rounded-xl border p-3 transition flex items-start gap-2.5 cursor-pointer ${
                        isSelected
                          ? 'border-amber-500 bg-amber-50/70 ring-1 ring-amber-400 dark:border-amber-400 dark:bg-amber-950/30 dark:ring-amber-400/50'
                          : 'border-slate-200 hover:border-slate-300 bg-white dark:border-slate-800 dark:hover:border-slate-700 dark:bg-slate-950/50'
                      }`}
                    >
                      <div
                        className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                          isSelected
                            ? 'bg-slate-900 text-amber-400 dark:bg-amber-400 dark:text-slate-950'
                            : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        <Icon className="w-4 h-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-bold text-slate-900 dark:text-slate-100">{item.label}</span>
                          {unavailable && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 font-semibold">
                              Container
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{item.desc}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="pt-2 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={!selectedFile || busy}
              onClick={handleConvert}
              data-testid="run-convert-btn"
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs px-5 py-2.5 shadow-xs transition cursor-pointer disabled:opacity-50"
            >
              {busy ? (
                <RefreshCw className="w-4 h-4 animate-spin" />
              ) : (
                <ArrowLeftRight className="w-4 h-4" />
              )}
              <span>
                {busy
                  ? 'Converting...'
                  : mode === 'to_pdf'
                    ? 'Convert to PDF'
                    : `Convert to ${targetFormat.toUpperCase().replace('_', ' ')}`}
              </span>
            </button>
          </div>

          {result && (
            <div
              data-testid="convert-result-card"
              className="rounded-2xl border border-emerald-200 bg-emerald-50/70 dark:border-emerald-800/70 dark:bg-emerald-950/40 p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-bold text-emerald-950 dark:text-emerald-200">Ready: {result.filename}</p>
                  <p className="text-[11px] text-emerald-800 dark:text-emerald-300/80">{formatBytes(result.blob.size)}</p>
                </div>
                <button
                  type="button"
                  data-testid="convert-download-btn"
                  onClick={() => triggerBlobDownload(result.blob, result.filename)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-semibold text-xs px-4 py-2 shadow-xs transition cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-amber-400 dark:text-amber-600" />
                  Download File
                </button>
              </div>

              {result.isPdf && (
                <div className="pt-2 border-t border-emerald-200/80 dark:border-emerald-800/60 flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-semibold text-emerald-900 dark:text-emerald-300 mr-1">
                    Continue in PDFGuru:
                  </span>
                  {onOpenInFill && (
                    <button
                      type="button"
                      onClick={() => onOpenInFill(makeResultPdfFile())}
                      className="inline-flex items-center gap-1 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 dark:bg-slate-900 dark:hover:bg-slate-800 dark:border-slate-700 dark:text-slate-200 px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
                    >
                      <FileText className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                      Open in Fill
                    </button>
                  )}
                  {onOpenInEdit && (
                    <button
                      type="button"
                      onClick={() => onOpenInEdit(makeResultPdfFile())}
                      className="inline-flex items-center gap-1 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 dark:bg-slate-900 dark:hover:bg-slate-800 dark:border-slate-700 dark:text-slate-200 px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
                    >
                      <PenTool className="w-3 h-3 text-blue-600 dark:text-blue-400" />
                      Open in Edit
                    </button>
                  )}
                  {onOpenInOrganize && (
                    <button
                      type="button"
                      onClick={() => onOpenInOrganize(makeResultPdfFile())}
                      className="inline-flex items-center gap-1 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 dark:bg-slate-900 dark:hover:bg-slate-800 dark:border-slate-700 dark:text-slate-200 px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
                    >
                      <Layers className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                      Open in Organize
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
