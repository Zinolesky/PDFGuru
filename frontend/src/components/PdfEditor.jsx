import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Circle,
  Crop,
  Download,
  Eraser,
  FileUp,
  FolderOpen,
  Highlighter,
  Image as ImageIcon,
  Layers,
  Lock,
  Minimize2,
  Minus,
  MousePointer,
  PenTool,
  Redo2,
  ShieldAlert,
  Square,
  Trash2,
  Type,
  Undo2,
  Unlock,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import PdfPageCanvas from './PdfPageCanvas';
import { apiUrl, fetchBlobOrDirectResponse, postPdfToStatelessApi } from '../lib/apiClient';
import { triggerBlobDownload } from '../lib/pdfClientTools';
import { fetchTemplatePdfFile } from '../lib/templateCache';

const TOOLS = [
  { id: 'select', label: 'Select', icon: MousePointer },
  { id: 'text_replace', label: 'Quick Text Edit', icon: Type },
  { id: 'text', label: 'Add Text', icon: Type },
  { id: 'ink', label: 'Draw', icon: PenTool },
  { id: 'highlight', label: 'Highlight', icon: Highlighter },
  { id: 'rect', label: 'Rectangle', icon: Square },
  { id: 'ellipse', label: 'Ellipse', icon: Circle },
  { id: 'line', label: 'Line', icon: Minus },
  { id: 'arrow', label: 'Arrow', icon: ArrowUpRight },
  { id: 'image', label: 'Image / Sign', icon: ImageIcon },
  { id: 'redact', label: 'Redact', icon: Eraser },
];

const ZOOM_LEVELS = [1, 1.5, 2];

function clamp01(v) {
  return Math.max(0, Math.min(1, Number(v) || 0));
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function PdfEditor({ activeTemplate, initialHandoff, onOpenInFill }) {
  const [pdfFile, setPdfFile] = useState(null);
  const [pdfUrl, setPdfUrl] = useState(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);

  // Active tool & style defaults
  const [activeTool, setActiveTool] = useState('text_replace');
  const [strokeColor, setStrokeColor] = useState('#ef4444');
  const [textColor, setTextColor] = useState('#0f172a');
  const [highlightColor, setHighlightColor] = useState('#fde047');
  const [fontSize, setFontSize] = useState(12);
  const [strokeWidth, setStrokeWidth] = useState(2.5);
  const [opacity, setOpacity] = useState(0.95);
  const [textBgEnabled, setTextBgEnabled] = useState(false);

  // Pending image to stamp when clicking on canvas with 'image' tool
  const [pendingImgFile, setPendingImgFile] = useState(null);
  const [pendingImgUrl, setPendingImgUrl] = useState(null);
  const [pendingImgTransparent, setPendingImgTransparent] = useState(true);
  const imageFilesRef = useRef({});

  // Edits list + Undo / Redo
  const [edits, setEdits] = useState([]);
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const [selectedEditId, setSelectedEditId] = useState(null);

  // Extracted clickable text spans for Quick Text Edit
  const [spansByPage, setSpansByPage] = useState({});
  const [loadingSpans, setLoadingSpans] = useState(false);
  const [activeSpan, setActiveSpan] = useState(null);
  const [spanReplaceText, setSpanReplaceText] = useState('');

  // Pointer drawing / dragging state
  const overlayRef = useRef(null);
  const [draftAction, setDraftAction] = useState(null);

  // Utilities panel state
  const [openUtil, setOpenUtil] = useState('compress');
  const [compressLevel, setCompressLevel] = useState('balanced');
  const [compressResult, setCompressResult] = useState(null);
  const [protectUserPw, setProtectUserPw] = useState('');
  const [protectOwnerPw, setProtectOwnerPw] = useState('');
  const [allowPrint, setAllowPrint] = useState(true);
  const [allowCopy, setAllowCopy] = useState(false);
  const [allowModify, setAllowModify] = useState(false);
  const [unlockPw, setUnlockPw] = useState('');
  const [cropMargins, setCropMargins] = useState({ top: 0, right: 0, bottom: 0, left: 0 });
  const [cropCurrentOnly, setCropCurrentOnly] = useState(false);
  const [stripMetadata, setStripMetadata] = useState(true);

  const pdfUrlRef = useRef(null);
  const pendingImgUrlRef = useRef(null);
  const lastHandoffIdRef = useRef(null);

  useEffect(() => {
    pdfUrlRef.current = pdfUrl;
  }, [pdfUrl]);

  useEffect(() => {
    pendingImgUrlRef.current = pendingImgUrl;
  }, [pendingImgUrl]);

  useEffect(() => {
    return () => {
      if (pdfUrlRef.current) URL.revokeObjectURL(pdfUrlRef.current);
      if (pendingImgUrlRef.current) URL.revokeObjectURL(pendingImgUrlRef.current);
      Object.values(imageFilesRef.current).forEach((item) => {
        if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
      });
    };
  }, []);

  const commitEditsChange = useCallback((updater) => {
    setEdits((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      setUndoStack((u) => [...u.slice(-30), prev]);
      setRedoStack([]);
      return next;
    });
  }, []);

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((u) => u.slice(0, -1));
    setRedoStack((r) => [...r, edits]);
    setEdits(prev);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, edits]);
    setEdits(next);
  };

  const loadFileIntoEditor = useCallback((file) => {
    if (!file || (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf')) {
      setStatus({ type: 'error', text: 'Please select a valid .pdf file.' });
      return;
    }
    const nextUrl = URL.createObjectURL(file);
    setPdfUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return nextUrl;
    });
    setPdfFile(file);
    setPageNumber(1);
    setTotalPages(1);
    setEdits([]);
    setUndoStack([]);
    setRedoStack([]);
    setSpansByPage({});
    setActiveSpan(null);
    setSelectedEditId(null);
    setCompressResult(null);
    setStatus({ type: 'success', text: `Opened "${file.name}" (${formatBytes(file.size)}) in Editor.` });
  }, []);

  useEffect(() => {
    if (initialHandoff?.file && initialHandoff.id !== lastHandoffIdRef.current) {
      lastHandoffIdRef.current = initialHandoff.id;
      loadFileIntoEditor(initialHandoff.file);
    }
  }, [initialHandoff, loadFileIntoEditor]);

  const handleLoadActiveTemplate = async () => {
    if (!activeTemplate) return;
    setBusy(true);
    setStatus(null);
    try {
      const file = await fetchTemplatePdfFile(activeTemplate);
      if (!file) throw new Error(`Could not load "${activeTemplate.name}". Please upload the PDF directly.`);
      loadFileIntoEditor(file);
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  // Load text spans on demand when Quick Text Edit is active
  const fetchSpansForPage = useCallback(
    async (targetPage) => {
      if (!pdfFile) return;
      if (spansByPage[targetPage]) return;
      setLoadingSpans(true);
      try {
        const res = await postPdfToStatelessApi('/api/edit/text-spans', pdfFile, {
          page_number: targetPage,
        });
        if (!res.ok) throw new Error(`Failed to inspect text spans (HTTP ${res.status})`);
        const data = await res.json();
        setSpansByPage((prev) => ({ ...prev, [targetPage]: data.spans || [] }));
        if (data.page_count) setTotalPages(data.page_count);
      } catch (err) {
        setStatus({ type: 'error', text: err.message });
      } finally {
        setLoadingSpans(false);
      }
    },
    [pdfFile, spansByPage]
  );

  useEffect(() => {
    if (pdfFile && activeTool === 'text_replace') {
      fetchSpansForPage(pageNumber);
    }
  }, [pdfFile, activeTool, pageNumber, fetchSpansForPage]);

  const pageEdits = useMemo(
    () => edits.filter((e) => (e.page_number || 1) === pageNumber),
    [edits, pageNumber]
  );

  const selectedEdit = useMemo(
    () => edits.find((e) => e.id === selectedEditId) || null,
    [edits, selectedEditId]
  );

  const currentSpans = spansByPage[pageNumber] || [];

  const getRelativePoint = (clientX, clientY) => {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    return {
      x: clamp01((clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp01((clientY - rect.top) / Math.max(1, rect.height)),
    };
  };

  const handleCanvasPointerDown = (e) => {
    if (!pdfFile || e.button > 0) return;
    const pt = getRelativePoint(e.clientX, e.clientY);

    if (activeTool === 'select' || activeTool === 'text_replace') {
      setSelectedEditId(null);
      return;
    }

    e.currentTarget.setPointerCapture?.(e.pointerId);

    if (activeTool === 'text') {
      const id = `edit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const newEdit = {
        id,
        kind: 'text',
        page_number: pageNumber,
        x_pct: clamp01(Math.min(0.75, pt.x)),
        y_pct: clamp01(Math.min(0.92, pt.y)),
        w_pct: 0.24,
        h_pct: 0.045,
        text: 'New Text',
        font_size: fontSize,
        color: textColor,
        align: 'left',
        bg_color: textBgEnabled ? '#ffffff' : null,
      };
      commitEditsChange((prev) => [...prev, newEdit]);
      setSelectedEditId(id);
      setActiveTool('select');
      return;
    }

    if (activeTool === 'image') {
      if (!pendingImgFile) {
        setStatus({ type: 'error', text: 'Choose an image/signature file in the right panel first.' });
        return;
      }
      const id = `edit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const imgId = `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const previewUrl = URL.createObjectURL(pendingImgFile);
      imageFilesRef.current[imgId] = { file: pendingImgFile, previewUrl };
      const newEdit = {
        id,
        kind: 'image',
        page_number: pageNumber,
        x_pct: clamp01(Math.min(0.78, pt.x)),
        y_pct: clamp01(Math.min(0.88, pt.y)),
        w_pct: 0.2,
        h_pct: 0.1,
        image_id: imgId,
        previewUrl,
        make_transparent: pendingImgTransparent,
      };
      commitEditsChange((prev) => [...prev, newEdit]);
      setSelectedEditId(id);
      setActiveTool('select');
      return;
    }

    if (activeTool === 'ink') {
      setDraftAction({
        kind: 'ink',
        points: [[pt.x, pt.y]],
      });
      return;
    }

    if (['highlight', 'rect', 'ellipse', 'line', 'arrow', 'redact'].includes(activeTool)) {
      setDraftAction({
        kind: activeTool,
        startX: pt.x,
        startY: pt.y,
        curX: pt.x,
        curY: pt.y,
      });
    }
  };

  const handleCanvasPointerMove = (e) => {
    if (!draftAction) return;
    const pt = getRelativePoint(e.clientX, e.clientY);

    if (draftAction.kind === 'move' && draftAction.editId) {
      const dx = pt.x - draftAction.startX;
      const dy = pt.y - draftAction.startY;
      setEdits((prev) =>
        prev.map((it) => {
          if (it.id !== draftAction.editId) return it;
          if (it.kind === 'line' || it.kind === 'arrow') {
            return {
              ...it,
              x1_pct: clamp01(draftAction.origX1 + dx),
              y1_pct: clamp01(draftAction.origY1 + dy),
              x2_pct: clamp01(draftAction.origX2 + dx),
              y2_pct: clamp01(draftAction.origY2 + dy),
            };
          }
          return {
            ...it,
            x_pct: clamp01(Math.min(1 - (it.w_pct || 0.05), draftAction.origX + dx)),
            y_pct: clamp01(Math.min(1 - (it.h_pct || 0.03), draftAction.origY + dy)),
          };
        })
      );
      return;
    }

    if (draftAction.kind === 'ink') {
      setDraftAction((prev) => {
        if (!prev) return null;
        const last = prev.points[prev.points.length - 1];
        if (last && Math.hypot(pt.x - last[0], pt.y - last[1]) < 0.003) return prev;
        return { ...prev, points: [...prev.points, [pt.x, pt.y]] };
      });
      return;
    }

    setDraftAction((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
  };

  const handleCanvasPointerUp = () => {
    if (!draftAction) return;

    if (draftAction.kind === 'move') {
      setDraftAction(null);
      return;
    }

    const id = `edit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    if (draftAction.kind === 'ink') {
      if (draftAction.points.length >= 2) {
        commitEditsChange((prev) => [
          ...prev,
          {
            id,
            kind: 'ink',
            page_number: pageNumber,
            points: draftAction.points,
            color: strokeColor,
            stroke_width: strokeWidth,
            opacity,
          },
        ]);
        setSelectedEditId(id);
      }
      setDraftAction(null);
      return;
    }

    if (draftAction.kind === 'line' || draftAction.kind === 'arrow') {
      const dist = Math.hypot(draftAction.curX - draftAction.startX, draftAction.curY - draftAction.startY);
      if (dist > 0.01) {
        commitEditsChange((prev) => [
          ...prev,
          {
            id,
            kind: draftAction.kind,
            page_number: pageNumber,
            x1_pct: draftAction.startX,
            y1_pct: draftAction.startY,
            x2_pct: draftAction.curX,
            y2_pct: draftAction.curY,
            color: strokeColor,
            stroke_width: strokeWidth,
            opacity,
          },
        ]);
        setSelectedEditId(id);
      }
      setDraftAction(null);
      return;
    }

    const x_pct = Math.min(draftAction.startX, draftAction.curX);
    const y_pct = Math.min(draftAction.startY, draftAction.curY);
    const w_pct = Math.abs(draftAction.curX - draftAction.startX);
    const h_pct = Math.abs(draftAction.curY - draftAction.startY);

    if (w_pct > 0.008 && h_pct > 0.006) {
      const base = {
        id,
        kind: draftAction.kind,
        page_number: pageNumber,
        x_pct,
        y_pct,
        w_pct,
        h_pct,
      };
      if (draftAction.kind === 'highlight') {
        base.color = highlightColor;
        base.opacity = 0.35;
      } else if (draftAction.kind === 'redact') {
        base.fill_color = '#000000';
      } else {
        base.color = strokeColor;
        base.stroke_width = strokeWidth;
        base.opacity = opacity;
      }
      commitEditsChange((prev) => [...prev, base]);
      setSelectedEditId(id);
    }
    setDraftAction(null);
  };

  const handleSaveSpanReplacement = () => {
    if (!activeSpan) return;
    const id = `edit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const existingIdx = edits.findIndex((e) => e.span_id === activeSpan.id);
    const editObj = {
      id: existingIdx >= 0 ? edits[existingIdx].id : id,
      kind: 'text_replace',
      span_id: activeSpan.id,
      page_number: pageNumber,
      x_pct: activeSpan.x_pct,
      y_pct: activeSpan.y_pct,
      w_pct: Math.max(activeSpan.w_pct, 0.08),
      h_pct: activeSpan.h_pct,
      text: spanReplaceText,
      original_text: activeSpan.text,
      font_size: activeSpan.font_size,
      color: activeSpan.color_hex || '#0f172a',
      bg_color: activeSpan.bg_color_hex || '#ffffff',
      align: 'left',
    };
    commitEditsChange((prev) => {
      if (existingIdx >= 0) {
        return prev.map((it, i) => (i === existingIdx ? editObj : it));
      }
      return [...prev, editObj];
    });
    setSelectedEditId(editObj.id);
    setActiveSpan(null);
  };

  const updateSelectedEdit = (patch) => {
    if (!selectedEditId) return;
    setEdits((prev) => prev.map((e) => (e.id === selectedEditId ? { ...e, ...patch } : e)));
  };

  const deleteEditById = (id) => {
    commitEditsChange((prev) => prev.filter((e) => e.id !== id));
    if (selectedEditId === id) setSelectedEditId(null);
  };

  const handleApplyAndExport = async (mode = 'download') => {
    if (!pdfFile) return;
    if (edits.length === 0) {
      setStatus({ type: 'error', text: 'Add at least one edit or redaction first.' });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const extraFiles = {};
      const cleanEdits = edits.map((e) => {
        if (e.kind === 'image' && e.image_id && imageFilesRef.current[e.image_id]?.file) {
          extraFiles[`image__${e.image_id}`] = imageFilesRef.current[e.image_id].file;
        }
        const { previewUrl: _unused, ...rest } = e;
        return rest;
      });

      const res = await postPdfToStatelessApi(
        '/api/edit/apply',
        pdfFile,
        { edits_json: JSON.stringify(cleanEdits) },
        extraFiles
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `Failed to apply edits (HTTP ${res.status})`);
      }

      const { blob, filename } = await fetchBlobOrDirectResponse(res);
      const outName = filename || `${pdfFile.name.replace(/\.pdf$/i, '')}_edited.pdf`;

      if (mode === 'fill' && onOpenInFill) {
        await onOpenInFill(new File([blob], outName, { type: 'application/pdf' }));
        return;
      }
      if (mode === 'reload') {
        loadFileIntoEditor(new File([blob], outName, { type: 'application/pdf' }));
        return;
      }
      triggerBlobDownload(blob, outName);
      setStatus({ type: 'success', text: `Applied ${edits.length} edit(s) and downloaded "${outName}".` });
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const runUtilityEndpoint = async (endpointPath, fields, fallbackSuffix) => {
    if (!pdfFile) {
      setStatus({ type: 'error', text: 'Open a PDF first.' });
      return null;
    }
    setBusy(true);
    setStatus(null);
    try {
      const res = await postPdfToStatelessApi(endpointPath, pdfFile, fields);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `Operation failed (HTTP ${res.status})`);
      }
      const origHeader = Number(res.headers.get('x-original-size') || 0);
      const compHeader = Number(res.headers.get('x-compressed-size') || 0);
      const { blob, filename, jsonMeta } = await fetchBlobOrDirectResponse(res);
      const outName =
        filename || `${pdfFile.name.replace(/\.pdf$/i, '')}_${fallbackSuffix}.pdf`;
      return {
        blob,
        outName,
        originalSize: jsonMeta?.original_size || origHeader || pdfFile.size,
        compressedSize: jsonMeta?.compressed_size || compHeader || blob.size,
      };
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleCompress = async () => {
    const out = await runUtilityEndpoint('/api/edit/compress', { level: compressLevel }, 'compressed');
    if (!out) return;
    setCompressResult({ original: out.originalSize, compressed: out.compressedSize });
    triggerBlobDownload(out.blob, out.outName);
    const savedPct = Math.max(
      0,
      Math.round(((out.originalSize - out.compressedSize) / Math.max(1, out.originalSize)) * 100)
    );
    setStatus({
      type: 'success',
      text: `Compressed "${out.outName}": ${formatBytes(out.originalSize)} → ${formatBytes(
        out.compressedSize
      )} (${savedPct}% smaller).`,
    });
  };

  const handleProtect = async () => {
    if (!protectUserPw) {
      setStatus({ type: 'error', text: 'Enter a user password to lock the PDF.' });
      return;
    }
    const out = await runUtilityEndpoint(
      '/api/edit/protect',
      {
        user_password: protectUserPw,
        owner_password: protectOwnerPw || protectUserPw,
        allow_print: allowPrint,
        allow_copy: allowCopy,
        allow_modify: allowModify,
      },
      'protected'
    );
    if (!out) return;
    triggerBlobDownload(out.blob, out.outName);
    setStatus({ type: 'success', text: `Encrypted "${out.outName}" with AES-256.` });
  };

  const handleUnlock = async () => {
    const out = await runUtilityEndpoint('/api/edit/unlock', { password: unlockPw }, 'unlocked');
    if (!out) return;
    triggerBlobDownload(out.blob, out.outName);
    setStatus({ type: 'success', text: `Unlocked and downloaded "${out.outName}".` });
  };

  const handleCrop = async () => {
    const out = await runUtilityEndpoint(
      '/api/edit/crop',
      {
        top_pct: cropMargins.top / 100,
        right_pct: cropMargins.right / 100,
        bottom_pct: cropMargins.bottom / 100,
        left_pct: cropMargins.left / 100,
        pages: cropCurrentOnly ? String(pageNumber) : '',
      },
      'cropped'
    );
    if (!out) return;
    triggerBlobDownload(out.blob, out.outName);
    setStatus({ type: 'success', text: `Cropped and downloaded "${out.outName}".` });
  };

  const handleFlatten = async () => {
    const out = await runUtilityEndpoint(
      '/api/edit/flatten',
      { strip_metadata: stripMetadata },
      'flattened'
    );
    if (!out) return;
    triggerBlobDownload(out.blob, out.outName);
    setStatus({ type: 'success', text: `Flattened and downloaded "${out.outName}".` });
  };

  return (
    <div className="space-y-4" data-testid="pdf-editor">
      {/* Top Toolbar */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-3.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs px-3.5 py-2 shadow-xs transition cursor-pointer">
            <Upload className="w-3.5 h-3.5" />
            {pdfFile ? 'Open Another PDF' : 'Open PDF to Edit'}
            <input
              type="file"
              accept="application/pdf,.pdf"
              disabled={busy}
              data-testid="editor-open-pdf-input"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) loadFileIntoEditor(f);
                e.target.value = '';
              }}
              className="hidden"
            />
          </label>

          {activeTemplate && (
            <button
              type="button"
              disabled={busy}
              onClick={handleLoadActiveTemplate}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 font-semibold text-xs px-3 py-2 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
              Load &ldquo;{activeTemplate.name.slice(0, 20)}
              {activeTemplate.name.length > 20 ? '…' : ''}&rdquo;
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {pdfFile && (
            <>
              <div className="inline-flex items-center rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800 px-1.5 py-1 text-xs">
                <button
                  type="button"
                  disabled={pageNumber <= 1}
                  onClick={() => {
                    setPageNumber((p) => Math.max(1, p - 1));
                    setActiveSpan(null);
                  }}
                  className="p-1 rounded hover:bg-white dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="px-2 font-bold text-slate-700 dark:text-slate-200">
                  {pageNumber} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={pageNumber >= totalPages}
                  onClick={() => {
                    setPageNumber((p) => Math.min(totalPages, p + 1));
                    setActiveSpan(null);
                  }}
                  className="p-1 rounded hover:bg-white dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="inline-flex items-center rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800 px-1.5 py-1 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    const idx = ZOOM_LEVELS.indexOf(zoom);
                    if (idx > 0) setZoom(ZOOM_LEVELS[idx - 1]);
                  }}
                  disabled={zoom <= ZOOM_LEVELS[0]}
                  className="p-1 rounded hover:bg-white dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <span className="px-1.5 font-semibold text-slate-700 dark:text-slate-200">{zoom}x</span>
                <button
                  type="button"
                  onClick={() => {
                    const idx = ZOOM_LEVELS.indexOf(zoom);
                    if (idx < ZOOM_LEVELS.length - 1) setZoom(ZOOM_LEVELS[idx + 1]);
                  }}
                  disabled={zoom >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
                  className="p-1 rounded hover:bg-white dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
              </div>
            </>
          )}

          <button
            type="button"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title="Undo"
            className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            title="Redo"
            className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            disabled={busy || !pdfFile || edits.length === 0}
            data-testid="editor-apply-download-btn"
            onClick={() => handleApplyAndExport('download')}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-bold text-xs px-3.5 py-2 shadow-xs transition cursor-pointer disabled:opacity-40"
          >
            <Download className="w-3.5 h-3.5 text-amber-400 dark:text-amber-600" />
            {busy ? 'Applying...' : `Apply & Download (${edits.length})`}
          </button>
        </div>
      </div>

      {status && (
        <div
          className={`rounded-xl px-4 py-2.5 text-xs font-medium border flex items-center justify-between ${
            status.type === 'error'
              ? 'bg-red-50 border-red-200 text-red-800 dark:bg-red-950/60 dark:border-red-900/70 dark:text-red-200'
              : 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/60 dark:border-emerald-900/70 dark:text-emerald-200'
          }`}
        >
          <span>{status.text}</span>
          <button
            type="button"
            onClick={() => setStatus(null)}
            className="text-xs font-bold opacity-60 hover:opacity-100 cursor-pointer ml-3"
          >
            ✕
          </button>
        </div>
      )}

      {/* Tool Palette */}
      {pdfFile && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-2.5 flex flex-wrap items-center gap-1.5">
          {TOOLS.map((t) => {
            const Icon = t.icon;
            const active = activeTool === t.id;
            return (
              <button
                key={t.id}
                type="button"
                data-testid={`editor-tool-${t.id}`}
                onClick={() => {
                  setActiveTool(t.id);
                  if (t.id !== 'text_replace') setActiveSpan(null);
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
                  active
                    ? t.id === 'redact'
                      ? 'bg-red-600 text-white shadow-xs'
                      : 'bg-slate-900 text-white dark:bg-amber-400 dark:text-slate-950 shadow-xs'
                    : 'bg-slate-50 hover:bg-slate-100 text-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active && t.id !== 'redact' ? 'text-amber-400 dark:text-slate-950' : ''}`} />
                {t.label}
              </button>
            );
          })}
          {loadingSpans && (
            <span className="text-[11px] font-semibold text-amber-700 dark:text-amber-400 ml-2">
              Scanning editable text...
            </span>
          )}
        </div>
      )}

      {/* Quick Text Edit inline bar */}
      {activeSpan && (
        <div className="bg-amber-50 border border-amber-300 dark:bg-amber-950/40 dark:border-amber-800/70 rounded-2xl p-3 flex flex-wrap items-center gap-2">
          <span className="text-xs font-bold text-amber-950 dark:text-amber-200">Replace Text:</span>
          <input
            type="text"
            value={spanReplaceText}
            onChange={(e) => setSpanReplaceText(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleSaveSpanReplacement()}
            className="flex-1 min-w-[200px] rounded-xl border border-amber-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500 dark:border-amber-700/70 dark:bg-slate-950 dark:text-slate-100"
          />
          <button
            type="button"
            onClick={handleSaveSpanReplacement}
            className="px-3.5 py-1.5 rounded-xl bg-slate-900 text-white dark:bg-amber-400 dark:text-slate-950 text-xs font-bold cursor-pointer"
          >
            Save Replacement
          </button>
          <button
            type="button"
            onClick={() => setActiveSpan(null)}
            className="px-2.5 py-1.5 rounded-xl border border-amber-300 text-xs font-semibold text-amber-900 dark:border-amber-700/70 dark:text-amber-200 cursor-pointer"
          >
            Cancel
          </button>
        </div>
      )}

      {!pdfFile ? (
        <div
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer?.types || []).includes('Files')) e.preventDefault();
          }}
          onDrop={(e) => {
            const f = e.dataTransfer?.files?.[0];
            if (f) {
              e.preventDefault();
              loadFileIntoEditor(f);
            }
          }}
          className="max-w-xl mx-auto mt-8 bg-white dark:bg-slate-900 rounded-3xl border-2 border-dashed border-slate-300 dark:border-slate-700 p-10 text-center space-y-3 shadow-sm"
        >
          <div className="w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 flex items-center justify-center mx-auto">
            <PenTool className="w-6 h-6" />
          </div>
          <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
            Drop any PDF here to edit, redact, compress, or lock
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Edit existing text, add annotations/signatures, permanently redact sensitive info, compress images, crop margins, or encrypt with AES-256.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left 8 cols: Interactive PDF Canvas */}
          <div className="lg:col-span-8 bg-slate-200/70 dark:bg-slate-950 rounded-2xl border border-slate-300 dark:border-slate-800 p-3 sm:p-5 overflow-auto flex justify-center">
            <div style={{ width: `${Math.round(560 * zoom)}px` }} className="shrink-0">
              <PdfPageCanvas
                pdfUrl={pdfUrl}
                pageNumber={pageNumber}
                zoom={zoom}
                touchNone={activeTool !== 'select' && activeTool !== 'text_replace'}
                onPageDimensions={(dims) => {
                  if (dims?.numPages) setTotalPages(dims.numPages);
                }}
              >
                <div
                  ref={overlayRef}
                  onPointerDown={handleCanvasPointerDown}
                  onPointerMove={handleCanvasPointerMove}
                  onPointerUp={handleCanvasPointerUp}
                  className={`absolute inset-0 select-none ${
                    activeTool === 'select'
                      ? 'cursor-default'
                      : activeTool === 'text_replace'
                      ? 'cursor-text'
                      : 'cursor-crosshair'
                  }`}
                >
                  {/* Crop preview guide */}
                  {openUtil === 'crop' &&
                    (cropMargins.top > 0 ||
                      cropMargins.right > 0 ||
                      cropMargins.bottom > 0 ||
                      cropMargins.left > 0) && (
                      <div
                        className="absolute border-2 border-dashed border-amber-500 bg-amber-400/10 pointer-events-none"
                        style={{
                          top: `${cropMargins.top}%`,
                          right: `${cropMargins.right}%`,
                          bottom: `${cropMargins.bottom}%`,
                          left: `${cropMargins.left}%`,
                        }}
                      />
                    )}

                  {/* Clickable existing spans for Quick Text Edit */}
                  {activeTool === 'text_replace' &&
                    currentSpans.map((sp) => {
                      const alreadyEdited = pageEdits.some((e) => e.span_id === sp.id);
                      return (
                        <button
                          key={sp.id}
                          type="button"
                          title={`Click to edit: "${sp.text}"`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            setActiveSpan(sp);
                            const existing = pageEdits.find((e) => e.span_id === sp.id);
                            setSpanReplaceText(existing ? existing.text : sp.text);
                          }}
                          style={{
                            left: `${sp.x_pct * 100}%`,
                            top: `${sp.y_pct * 100}%`,
                            width: `${sp.w_pct * 100}%`,
                            height: `${sp.h_pct * 100}%`,
                          }}
                          className={`absolute border transition cursor-pointer ${
                            alreadyEdited
                              ? 'border-emerald-500 bg-emerald-400/20'
                              : 'border-sky-400/60 hover:border-sky-600 hover:bg-sky-400/15'
                          }`}
                        />
                      );
                    })}

                  {/* SVG layer for ink, lines, arrows */}
                  <svg
                    viewBox="0 0 1000 1000"
                    preserveAspectRatio="none"
                    className="absolute inset-0 w-full h-full pointer-events-none"
                  >
                    <defs>
                      <marker
                        id="pdfguru-arrow"
                        markerWidth="6"
                        markerHeight="6"
                        refX="5"
                        refY="3"
                        orient="auto"
                      >
                        <path d="M0,0 L6,3 L0,6 Z" fill={strokeColor} />
                      </marker>
                    </defs>

                    {pageEdits.map((ed) => {
                      if (ed.kind === 'ink' && Array.isArray(ed.points)) {
                        const ptsAttr = ed.points
                          .map(([x, y]) => `${(x * 1000).toFixed(1)},${(y * 1000).toFixed(1)}`)
                          .join(' ');
                        return (
                          <polyline
                            key={ed.id}
                            points={ptsAttr}
                            fill="none"
                            stroke={ed.color || '#0f172a'}
                            strokeWidth={(ed.stroke_width || 2.5) * 1.4}
                            strokeOpacity={ed.opacity ?? 1}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        );
                      }
                      if (ed.kind === 'line' || ed.kind === 'arrow') {
                        return (
                          <line
                            key={ed.id}
                            x1={(ed.x1_pct ?? 0) * 1000}
                            y1={(ed.y1_pct ?? 0) * 1000}
                            x2={(ed.x2_pct ?? 0) * 1000}
                            y2={(ed.y2_pct ?? 0) * 1000}
                            stroke={ed.color || '#ef4444'}
                            strokeWidth={(ed.stroke_width || 2.5) * 1.4}
                            strokeOpacity={ed.opacity ?? 1}
                            strokeLinecap="round"
                            markerEnd={ed.kind === 'arrow' ? 'url(#pdfguru-arrow)' : undefined}
                          />
                        );
                      }
                      return null;
                    })}

                    {draftAction?.kind === 'ink' && (
                      <polyline
                        points={draftAction.points
                          .map(([x, y]) => `${(x * 1000).toFixed(1)},${(y * 1000).toFixed(1)}`)
                          .join(' ')}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={strokeWidth * 1.4}
                        strokeOpacity={opacity}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}

                    {(draftAction?.kind === 'line' || draftAction?.kind === 'arrow') && (
                      <line
                        x1={draftAction.startX * 1000}
                        y1={draftAction.startY * 1000}
                        x2={draftAction.curX * 1000}
                        y2={draftAction.curY * 1000}
                        stroke={strokeColor}
                        strokeWidth={strokeWidth * 1.4}
                        strokeLinecap="round"
                        markerEnd={draftAction.kind === 'arrow' ? 'url(#pdfguru-arrow)' : undefined}
                      />
                    )}
                  </svg>

                  {/* Box-based overlays (text, text_replace, highlight, rect, ellipse, redact, image) */}
                  {pageEdits
                    .filter((e) => !['ink', 'line', 'arrow'].includes(e.kind))
                    .map((ed) => {
                      const isSel = ed.id === selectedEditId;
                      const style = {
                        left: `${ed.x_pct * 100}%`,
                        top: `${ed.y_pct * 100}%`,
                        width: `${(ed.w_pct || 0.1) * 100}%`,
                        height: `${(ed.h_pct || 0.03) * 100}%`,
                      };

                      const startMove = (ev) => {
                        if (activeTool !== 'select') return;
                        ev.stopPropagation();
                        setSelectedEditId(ed.id);
                        const pt = getRelativePoint(ev.clientX, ev.clientY);
                        setDraftAction({
                          kind: 'move',
                          editId: ed.id,
                          startX: pt.x,
                          startY: pt.y,
                          origX: ed.x_pct,
                          origY: ed.y_pct,
                        });
                      };

                      if (ed.kind === 'redact') {
                        return (
                          <div
                            key={ed.id}
                            onPointerDown={startMove}
                            style={{ ...style, backgroundColor: ed.fill_color || '#000000' }}
                            className={`absolute ${
                              isSel ? 'ring-2 ring-red-500' : ''
                            } ${activeTool === 'select' ? 'cursor-move' : ''}`}
                          />
                        );
                      }

                      if (ed.kind === 'highlight') {
                        return (
                          <div
                            key={ed.id}
                            onPointerDown={startMove}
                            style={{
                              ...style,
                              backgroundColor: ed.color || '#fde047',
                              opacity: ed.opacity ?? 0.35,
                            }}
                            className={`absolute ${isSel ? 'ring-2 ring-slate-900' : ''} ${
                              activeTool === 'select' ? 'cursor-move' : ''
                            }`}
                          />
                        );
                      }

                      if (ed.kind === 'rect' || ed.kind === 'ellipse') {
                        return (
                          <div
                            key={ed.id}
                            onPointerDown={startMove}
                            style={{
                              ...style,
                              borderColor: ed.color || '#ef4444',
                              borderWidth: `${Math.max(1, ed.stroke_width || 2)}px`,
                              borderStyle: 'solid',
                              borderRadius: ed.kind === 'ellipse' ? '9999px' : '2px',
                              opacity: ed.opacity ?? 1,
                            }}
                            className={`absolute ${isSel ? 'ring-2 ring-amber-400' : ''} ${
                              activeTool === 'select' ? 'cursor-move' : ''
                            }`}
                          />
                        );
                      }

                      if (ed.kind === 'image') {
                        return (
                          <div
                            key={ed.id}
                            onPointerDown={startMove}
                            style={style}
                            className={`absolute flex items-center justify-center ${
                              isSel ? 'ring-2 ring-amber-500' : 'border border-dashed border-slate-400/60'
                            } ${activeTool === 'select' ? 'cursor-move' : ''}`}
                          >
                            {ed.previewUrl && (
                              <img
                                src={ed.previewUrl}
                                alt="Placed asset"
                                className="max-w-full max-h-full object-contain pointer-events-none"
                              />
                            )}
                          </div>
                        );
                      }

                      return (
                        <div
                          key={ed.id}
                          onPointerDown={startMove}
                          style={{
                            ...style,
                            color: ed.color || '#0f172a',
                            backgroundColor:
                              ed.kind === 'text_replace'
                                ? ed.bg_color || '#ffffff'
                                : ed.bg_color || 'transparent',
                            fontSize: `${Math.max(8, (ed.font_size || 11) * zoom)}px`,
                            textAlign: ed.align || 'left',
                          }}
                          className={`absolute leading-tight px-1 overflow-hidden whitespace-pre-wrap ${
                            isSel
                              ? 'ring-2 ring-amber-500'
                              : 'border border-dashed border-amber-500/70'
                          } ${activeTool === 'select' ? 'cursor-move' : ''}`}
                        >
                          {ed.text}
                        </div>
                      );
                    })}

                  {/* Live drag box preview */}
                  {draftAction &&
                    ['highlight', 'rect', 'ellipse', 'redact'].includes(draftAction.kind) && (
                      <div
                        style={{
                          left: `${Math.min(draftAction.startX, draftAction.curX) * 100}%`,
                          top: `${Math.min(draftAction.startY, draftAction.curY) * 100}%`,
                          width: `${Math.abs(draftAction.curX - draftAction.startX) * 100}%`,
                          height: `${Math.abs(draftAction.curY - draftAction.startY) * 100}%`,
                          borderColor: draftAction.kind === 'redact' ? '#ef4444' : strokeColor,
                          backgroundColor:
                            draftAction.kind === 'redact'
                              ? 'rgba(0,0,0,0.8)'
                              : draftAction.kind === 'highlight'
                              ? highlightColor
                              : 'transparent',
                          opacity: draftAction.kind === 'highlight' ? 0.4 : 1,
                          borderRadius: draftAction.kind === 'ellipse' ? '9999px' : '2px',
                        }}
                        className="absolute border-2 pointer-events-none"
                      />
                    )}
                </div>
              </PdfPageCanvas>
            </div>
          </div>

          {/* Right 4 cols: Tool Controls, Page Edits, & PDF Utilities */}
          <div className="lg:col-span-4 space-y-4">
            {/* Active Tool / Selected Edit Properties */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-4 space-y-3">
              <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-800 dark:text-slate-200">
                Tool &amp; Style Properties
              </h3>

              {activeTool === 'redact' && (
                <div className="rounded-xl bg-red-50 border border-red-200 dark:bg-red-950/50 dark:border-red-900/70 p-2.5 text-[11px] text-red-800 dark:text-red-200 flex items-start gap-2">
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                  <span>
                    True redaction permanently removes underlying text and pixels from the exported PDF.
                  </span>
                </div>
              )}

              {activeTool === 'image' && (
                <div className="space-y-2 text-xs">
                  <label className="block rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-3 text-center cursor-pointer hover:border-amber-400">
                    <span className="font-semibold text-slate-700 dark:text-slate-200">
                      {pendingImgFile ? pendingImgFile.name : 'Choose Image / Signature'}
                    </span>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        setPendingImgFile(f);
                        const u = URL.createObjectURL(f);
                        setPendingImgUrl((prev) => {
                          if (prev) URL.revokeObjectURL(prev);
                          return u;
                        });
                      }}
                      className="hidden"
                    />
                  </label>
                  <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pendingImgTransparent}
                      onChange={(e) => setPendingImgTransparent(e.target.checked)}
                    />
                    Remove white background (for signatures)
                  </label>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    After picking an image, click anywhere on the PDF page to place it.
                  </p>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                <label className="text-slate-600 dark:text-slate-400 font-semibold">
                  Stroke / Shape Color
                  <input
                    type="color"
                    value={strokeColor}
                    onChange={(e) => setStrokeColor(e.target.value)}
                    className="mt-1 block w-full h-7 rounded border border-slate-300 dark:border-slate-700 dark:bg-slate-950 cursor-pointer"
                  />
                </label>
                <label className="text-slate-600 dark:text-slate-400 font-semibold">
                  Text Color
                  <input
                    type="color"
                    value={textColor}
                    onChange={(e) => setTextColor(e.target.value)}
                    className="mt-1 block w-full h-7 rounded border border-slate-300 dark:border-slate-700 dark:bg-slate-950 cursor-pointer"
                  />
                </label>
                <label className="text-slate-600 dark:text-slate-400 font-semibold">
                  Highlight Color
                  <input
                    type="color"
                    value={highlightColor}
                    onChange={(e) => setHighlightColor(e.target.value)}
                    className="mt-1 block w-full h-7 rounded border border-slate-300 dark:border-slate-700 dark:bg-slate-950 cursor-pointer"
                  />
                </label>
                <label className="text-slate-600 dark:text-slate-400 font-semibold">
                  Font Size ({fontSize}pt)
                  <input
                    type="range"
                    min="7"
                    max="36"
                    value={fontSize}
                    onChange={(e) => setFontSize(Number(e.target.value))}
                    className="mt-2 w-full"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                <label className="text-slate-600 dark:text-slate-400 font-semibold">
                  Stroke Width ({strokeWidth}px)
                  <input
                    type="range"
                    min="1"
                    max="10"
                    step="0.5"
                    value={strokeWidth}
                    onChange={(e) => setStrokeWidth(Number(e.target.value))}
                    className="mt-1 w-full"
                  />
                </label>
                <label className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300 font-semibold pt-4 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={textBgEnabled}
                    onChange={(e) => setTextBgEnabled(e.target.checked)}
                  />
                  White box behind new text
                </label>
              </div>

              {selectedEdit && (selectedEdit.kind === 'text' || selectedEdit.kind === 'text_replace') && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                  <label className="block text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    Selected Text Content
                  </label>
                  <textarea
                    rows={2}
                    value={selectedEdit.text || ''}
                    onChange={(e) => updateSelectedEdit({ text: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-2.5 py-1.5 text-xs"
                  />
                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <input
                      type="number"
                      min="6"
                      max="48"
                      value={selectedEdit.font_size || 12}
                      onChange={(e) =>
                        updateSelectedEdit({ font_size: Number(e.target.value) || 12 })
                      }
                      className="rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-2 py-1"
                    />
                    <select
                      value={selectedEdit.align || 'left'}
                      onChange={(e) => updateSelectedEdit({ align: e.target.value })}
                      className="rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-2 py-1"
                    >
                      <option value="left">Align Left</option>
                      <option value="center">Align Center</option>
                      <option value="right">Align Right</option>
                    </select>
                  </div>
                </div>
              )}

              {/* Current Page Edits List */}
              {pageEdits.length > 0 && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-bold text-slate-600 dark:text-slate-400">
                    <span>Edits on Page {pageNumber} ({pageEdits.length})</span>
                    <button
                      type="button"
                      onClick={() =>
                        commitEditsChange((prev) =>
                          prev.filter((e) => (e.page_number || 1) !== pageNumber)
                        )
                      }
                      className="text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                    >
                      Clear Page
                    </button>
                  </div>
                  <div className="max-h-32 overflow-y-auto space-y-1">
                    {pageEdits.map((ed) => (
                      <div
                        key={ed.id}
                        onClick={() => setSelectedEditId(ed.id)}
                        className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg text-[11px] cursor-pointer ${
                          ed.id === selectedEditId
                            ? 'bg-amber-100 text-slate-900 dark:bg-amber-500/20 dark:text-amber-200 font-semibold'
                            : 'bg-slate-50 hover:bg-slate-100 text-slate-700 dark:bg-slate-800/70 dark:hover:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        <span className="truncate">
                          {ed.kind === 'text_replace'
                            ? `Replace: "${ed.text}"`
                            : ed.kind === 'text'
                            ? `Text: "${ed.text}"`
                            : ed.kind.toUpperCase()}
                        </span>
                        <button
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            deleteEditById(ed.id);
                          }}
                          className="p-0.5 text-red-600 hover:bg-red-100 dark:text-red-400 dark:hover:bg-red-950/50 rounded cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {edits.length > 0 && (
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleApplyAndExport('reload')}
                    className="rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-bold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 py-2 px-2 cursor-pointer"
                  >
                    Bake &amp; Keep Editing
                  </button>
                  {onOpenInFill && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleApplyAndExport('fill')}
                      className="inline-flex items-center justify-center gap-1 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-[11px] font-bold py-2 px-2 cursor-pointer"
                    >
                      <FileUp className="w-3.5 h-3.5" />
                      Open in Fill
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* PDF Utilities Accordion */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-4 space-y-2.5">
              <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-800 dark:text-slate-200">
                PDF Utilities
              </h3>

              {/* 1. Compress */}
              <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setOpenUtil(openUtil === 'compress' ? '' : 'compress')}
                  className="w-full flex items-center justify-between px-3 py-2.5 bg-slate-50 dark:bg-slate-800/70 text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Minimize2 className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    Compress PDF
                  </span>
                  <span className="text-[11px] text-slate-400">{openUtil === 'compress' ? '−' : '+'}</span>
                </button>
                {openUtil === 'compress' && (
                  <div className="p-3 space-y-2.5 text-xs">
                    <select
                      value={compressLevel}
                      onChange={(e) => setCompressLevel(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-2.5 py-1.5 text-xs"
                    >
                      <option value="light">Light (High quality)</option>
                      <option value="balanced">Balanced (Recommended)</option>
                      <option value="extreme">Extreme (Smallest size)</option>
                    </select>
                    {compressResult && (
                      <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                        Last run: {formatBytes(compressResult.original)} →{' '}
                        {formatBytes(compressResult.compressed)}
                      </p>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      data-testid="util-compress-btn"
                      onClick={handleCompress}
                      className="w-full rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-bold text-xs py-2 cursor-pointer disabled:opacity-50"
                    >
                      Compress &amp; Download
                    </button>
                  </div>
                )}
              </div>

              {/* 2. Protect / Unlock */}
              <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setOpenUtil(openUtil === 'security' ? '' : 'security')}
                  className="w-full flex items-center justify-between px-3 py-2.5 bg-slate-50 dark:bg-slate-800/70 text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    Protect / Unlock Password
                  </span>
                  <span className="text-[11px] text-slate-400">{openUtil === 'security' ? '−' : '+'}</span>
                </button>
                {openUtil === 'security' && (
                  <div className="p-3 space-y-3 text-xs">
                    <div className="space-y-2">
                      <input
                        type="password"
                        placeholder="Open password (AES-256)"
                        value={protectUserPw}
                        onChange={(e) => setProtectUserPw(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="password"
                        placeholder="Owner password (optional)"
                        value={protectOwnerPw}
                        onChange={(e) => setProtectOwnerPw(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 px-2.5 py-1.5 text-xs"
                      />
                      <div className="flex flex-wrap gap-3 text-[11px] text-slate-700 dark:text-slate-300">
                        <label className="flex items-center gap-1 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allowPrint}
                            onChange={(e) => setAllowPrint(e.target.checked)}
                          />
                          Print
                        </label>
                        <label className="flex items-center gap-1 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allowCopy}
                            onChange={(e) => setAllowCopy(e.target.checked)}
                          />
                          Copy
                        </label>
                        <label className="flex items-center gap-1 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allowModify}
                            onChange={(e) => setAllowModify(e.target.checked)}
                          />
                          Modify
                        </label>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={handleProtect}
                        className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-bold text-xs py-2 cursor-pointer"
                      >
                        <Lock className="w-3.5 h-3.5 text-amber-400 dark:text-amber-600" />
                        Lock PDF
                      </button>
                    </div>

                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                      <input
                        type="password"
                        placeholder="Password to unlock PDF"
                        value={unlockPw}
                        onChange={(e) => setUnlockPw(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={busy}
                        onClick={handleUnlock}
                        className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 font-bold text-xs py-2 cursor-pointer"
                      >
                        <Unlock className="w-3.5 h-3.5" />
                        Unlock &amp; Download
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 3. Crop Margins */}
              <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setOpenUtil(openUtil === 'crop' ? '' : 'crop')}
                  className="w-full flex items-center justify-between px-3 py-2.5 bg-slate-50 dark:bg-slate-800/70 text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Crop className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    Crop Margins
                  </span>
                  <span className="text-[11px] text-slate-400">{openUtil === 'crop' ? '−' : '+'}</span>
                </button>
                {openUtil === 'crop' && (
                  <div className="p-3 space-y-2 text-[11px]">
                    {['top', 'right', 'bottom', 'left'].map((side) => (
                      <label key={side} className="block font-semibold text-slate-600 dark:text-slate-400 capitalize">
                        {side}: {cropMargins[side]}%
                        <input
                          type="range"
                          min="0"
                          max="35"
                          value={cropMargins[side]}
                          onChange={(e) =>
                            setCropMargins((prev) => ({
                              ...prev,
                              [side]: Number(e.target.value),
                            }))
                          }
                          className="w-full"
                        />
                      </label>
                    ))}
                    <label className="flex items-center gap-2 font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cropCurrentOnly}
                        onChange={(e) => setCropCurrentOnly(e.target.checked)}
                      />
                      Crop current page ({pageNumber}) only
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleCrop}
                      className="w-full rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-bold text-xs py-2 cursor-pointer"
                    >
                      Crop &amp; Download
                    </button>
                  </div>
                )}
              </div>

              {/* 4. Flatten & Strip Metadata */}
              <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setOpenUtil(openUtil === 'flatten' ? '' : 'flatten')}
                  className="w-full flex items-center justify-between px-3 py-2.5 bg-slate-50 dark:bg-slate-800/70 text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    Flatten &amp; Clean Metadata
                  </span>
                  <span className="text-[11px] text-slate-400">{openUtil === 'flatten' ? '−' : '+'}</span>
                </button>
                {openUtil === 'flatten' && (
                  <div className="p-3 space-y-2.5 text-xs">
                    <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={stripMetadata}
                        onChange={(e) => setStripMetadata(e.target.checked)}
                      />
                      Scrub author, producer &amp; XML metadata
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleFlatten}
                      className="w-full rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-bold text-xs py-2 cursor-pointer"
                    >
                      Flatten &amp; Download
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
