import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  X,
} from 'lucide-react';
import DocumentPickerCard from './DocumentPickerCard';
import DictionaryWorkbench from './DictionaryWorkbench';
import DynamicFormFields from './DynamicFormFields';
import MediaStudio from './MediaStudio';
import PdfPreviewPane from './PdfPreviewPane';
import SavedProfilesDrawer from './SavedProfilesDrawer';
import ScrapedDataView from './ScrapedDataView';
import {
  SAMPLE_DEMO_VALUES,
  buildDocumentDictionarySpec,
  formatDictionaryText,
  isSignatureLikeKey,
} from '../constants';
import { uploadPresigned } from '@vercel/blob/client';
import {
  API_BASE,
  apiFetch,
  DIRECT_UPLOAD_THRESHOLD_BYTES,
  fetchBlobOrDirectResponse,
} from '../lib/apiClient';
import {
  clearTemplateDraft,
  fetchTemplatePdfFile,
  parseApiErrorMessage,
  readTemplateDraft,
  updateCachedTemplateBlobMeta,
  writeTemplateDraft,
} from '../lib/templateCache';

export default function FormFiller({
  activeTemplate,
  onTemplatesRefresh,
  onDeleteTemplate,
  onOpenMapper,
  onUpdateTemplateMappingsLocally,
  onReanalyzeTemplate,
}) {
  const localFallbackSpec = useMemo(
    () => buildDocumentDictionarySpec(activeTemplate),
    [activeTemplate]
  );
  const [serverSpec, setServerSpec] = useState(null);

  useEffect(() => {
    let cancelled = false;
    if (!activeTemplate?.id || activeTemplate.isLocalFallback || activeTemplate.id < 0) {
      setServerSpec(null);
      return undefined;
    }
    (async () => {
      try {
        const res = await apiFetch(`/api/templates/${activeTemplate.id}/dictionary-format`);
        if (res.ok && !cancelled) {
          const data = await res.json();
          const nonImageFields = (data.fields || []).filter((f) => f.type !== 'image');
          const imageFields = (data.fields || []).filter((f) => f.type === 'image');
          setServerSpec({
            fields: data.fields || [],
            nonImageFields,
            imageFields,
            blankDictionaryText: data.blank_dictionary_text || '',
            guidedDictionaryText: data.guided_dictionary_text || '',
          });
        }
      } catch {
        if (!cancelled) setServerSpec(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeTemplate]);

  const docSpec = serverSpec || localFallbackSpec;

  // Sub-tab inside left column: 'fill' | 'scraped' | 'text'
  const [leftTab, setLeftTab] = useState('fill');

  // Dictionary & form state
  const [includeOptionHints, setIncludeOptionHints] = useState(false);
  const [dictionaryText, setDictionaryText] = useState('');
  const [copiedBlank, setCopiedBlank] = useState(false);

  const [formData, setFormData] = useState({});
  const [parsing, setParsing] = useState(false);
  const [parserInfo, setParserInfo] = useState(null);
  const [reanalyzing, setReanalyzing] = useState(false);

  // Dynamic media slots
  const [mediaSlots, setMediaSlots] = useState({});
  const [pasteTarget, setPasteTarget] = useState('profile_photo');
  const [profilesOpen, setProfilesOpen] = useState(false);

  // Stamped PDF output & interactive preview positioning state
  const [generatingPdf, setGeneratingPdf] = useState(false);
  const [generatedPdfBlob, setGeneratedPdfBlob] = useState(null);
  const [generatedPdfUrl, setGeneratedPdfUrl] = useState(null);
  const [previewPage, setPreviewPage] = useState(1);
  const [statusMessage, setStatusMessage] = useState(null);

  const [draftMappings, setDraftMappings] = useState([]);
  const [hasPositionEdits, setHasPositionEdits] = useState(false);
  const [adjustMode, setAdjustMode] = useState(false);
  const [savingPositions, setSavingPositions] = useState(false);
  const [fallbackImageUrls, setFallbackImageUrls] = useState({});
  const [removedUndo, setRemovedUndo] = useState(null);
  const TEXT_SCALE_STORAGE_KEY = 'pdfguru_text_scale_v1';
  const TEXT_SCALE_MAP = { normal: 1.0, large: 1.2, xl: 1.4 };
  const [textSizePreset, setTextSizePreset] = useState(() => {
    try {
      const saved = localStorage.getItem(TEXT_SCALE_STORAGE_KEY);
      return saved && TEXT_SCALE_MAP[saved] ? saved : 'normal';
    } catch {
      return 'normal';
    }
  });
  const fontScale = TEXT_SCALE_MAP[textSizePreset] || 1.0;

  useEffect(() => {
    setDraftMappings(
      activeTemplate?.mappings ? activeTemplate.mappings.map((m) => ({ ...m })) : []
    );
    setHasPositionEdits(false);
    setAdjustMode(false);
  }, [activeTemplate?.id, activeTemplate?.mappings]);

  // Provide instant local preview URLs for image slots even before MediaStudio mounts/finishes debouncing
  useEffect(() => {
    const created = [];
    const nextUrls = {};
    Object.entries(mediaSlots).forEach(([slotKey, cfg]) => {
      if (cfg?.previewUrl) {
        nextUrls[slotKey] = cfg.previewUrl;
      } else if (cfg?.file) {
        const u = URL.createObjectURL(cfg.file);
        created.push(u);
        nextUrls[slotKey] = u;
      }
    });
    setFallbackImageUrls(nextUrls);
    return () => {
      created.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [mediaSlots]);

  const mappedPages = useMemo(() => {
    if (!activeTemplate?.mappings?.length) return [1];
    const pages = Array.from(
      new Set(activeTemplate.mappings.map((m) => m.page_number || 1))
    ).sort((a, b) => a - b);
    return pages.length ? pages : [1];
  }, [activeTemplate]);

  const totalTemplatePages = activeTemplate?.page_count || 1;

  // Auto-dismiss info/success toast after 5 seconds
  useEffect(() => {
    if (!statusMessage || statusMessage.type === 'error') return undefined;
    const t = setTimeout(() => setStatusMessage(null), 5000);
    return () => clearTimeout(t);
  }, [statusMessage]);

  // Restore saved localStorage draft whenever active template changes
  useEffect(() => {
    if (!activeTemplate) return;
    const restored = readTemplateDraft(activeTemplate);
    setFormData(restored);
    setPreviewPage(mappedPages[0] || 1);
    setGeneratedPdfUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setGeneratedPdfBlob(null);
    setParserInfo(null);
    setRemovedUndo(null);
    setStatusMessage(null);
    setLeftTab((activeTemplate.mappings?.length || 0) === 0 ? 'scraped' : 'fill');
  }, [activeTemplate?.pdf_filename, activeTemplate?.id]);

  // Keep pasteTarget valid for the active document's image slots
  useEffect(() => {
    const imgs = docSpec.imageFields || [];
    if (imgs.length > 0 && !imgs.some((f) => f.field_key === pasteTarget)) {
      setPasteTarget(imgs[0].field_key);
    }
  }, [docSpec.imageFields, pasteTarget]);

  // Sync dictionary textarea when template spec updates
  useEffect(() => {
    if (!activeTemplate) return;
    const baseText = includeOptionHints
      ? docSpec.guidedDictionaryText
      : docSpec.blankDictionaryText;
    setDictionaryText(baseText);
  }, [activeTemplate?.id, docSpec.blankDictionaryText, docSpec.guidedDictionaryText, includeOptionHints]);

  // Auto-save draft per template
  useEffect(() => {
    if (!activeTemplate) return;
    writeTemplateDraft(activeTemplate, formData);
  }, [activeTemplate?.pdf_filename, activeTemplate?.id, formData]);

  const handleMediaFileChange = useCallback((slotKey, file) => {
    setMediaSlots((prev) => {
      const existing = prev[slotKey] || {};
      const defaultMode = isSignatureLikeKey(slotKey) ? 'signature' : 'photo';
      return {
        ...prev,
        [slotKey]: {
          mode: existing.mode || defaultMode,
          threshold: existing.threshold ?? 205,
          smartCrop: existing.smartCrop ?? true,
          previewUrl: existing.previewUrl || null,
          rotateDeg: 0,
          file,
        },
      };
    });
  }, []);

  const handleUpdateSlotState = useCallback((slotKey, patch, revokeOldPreview = false) => {
    setMediaSlots((prev) => {
      const existing = prev[slotKey] || {};
      if (revokeOldPreview && existing.previewUrl && existing.previewUrl !== patch.previewUrl) {
        URL.revokeObjectURL(existing.previewUrl);
      }
      return {
        ...prev,
        [slotKey]: { ...existing, ...patch },
      };
    });
  }, []);

  const handleClearSlot = useCallback((slotKey) => {
    setMediaSlots((prev) => {
      const existing = prev[slotKey];
      if (existing?.previewUrl) {
        URL.revokeObjectURL(existing.previewUrl);
      }
      const next = { ...prev };
      delete next[slotKey];
      return next;
    });
  }, []);

  // Global Ctrl+V clipboard image paste into active pasteTarget
  useEffect(() => {
    const handleWindowPaste = (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.type && item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (!blob) continue;
          e.preventDefault();
          const pastedFile = new File(
            [blob],
            `pasted_${pasteTarget}_${Date.now()}.png`,
            { type: blob.type || 'image/png' }
          );
          handleMediaFileChange(pasteTarget, pastedFile);
          setStatusMessage({
            type: 'info',
            text: `Pasted image into "${pasteTarget}".`,
          });
          break;
        }
      }
    };
    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, [pasteTarget, handleMediaFileChange]);

  const handleLoadDemo = async () => {
    // 1. Populate all fields on the active PDF with realistic sample values
    const nextData = {};
    (docSpec.nonImageFields || []).forEach((f) => {
      let demoVal = SAMPLE_DEMO_VALUES[f.field_key];
      if (!demoVal) {
        if (f.type === 'checkbox' && f.options?.length > 0) {
          demoVal = f.options[0];
        } else {
          demoVal = `Sample ${f.label}`;
        }
      }
      nextData[f.field_key] = demoVal;
    });
    const mergedData = { ...formData, ...nextData };
    setFormData(mergedData);
    setDictionaryText(
      formatDictionaryText(docSpec.nonImageFields || [], nextData, includeOptionHints)
    );

    // 2. Load sample images into any image slots on this PDF
    const imgFields = docSpec.imageFields || [];
    if (imgFields.length > 0) {
      try {
        const [photoRes, sigRes, witRes] = await Promise.all([
          fetch('/api/samples/photo'),
          fetch('/api/samples/signature'),
          fetch('/api/samples/witness_signature'),
        ]);
        const photoBlob = photoRes.ok ? await photoRes.blob() : null;
        const sigBlob = sigRes.ok ? await sigRes.blob() : null;
        const witBlob = witRes.ok ? await witRes.blob() : null;

        imgFields.forEach((slot) => {
          const k = slot.field_key.toLowerCase();
          if (k.includes('witness') && witBlob) {
            handleMediaFileChange(
              slot.field_key,
              new File([witBlob], `${slot.field_key}.png`, { type: 'image/png' })
            );
          } else if (isSignatureLikeKey(k) && sigBlob) {
            handleMediaFileChange(
              slot.field_key,
              new File([sigBlob], `${slot.field_key}.png`, { type: 'image/png' })
            );
          } else if (photoBlob) {
            handleMediaFileChange(
              slot.field_key,
              new File([photoBlob], `${slot.field_key}.png`, { type: 'image/png' })
            );
          }
        });
      } catch {
        // ignore sample image load error
      }
    }

    setLeftTab('fill');
    setStatusMessage({
      type: 'success',
      text: 'Loaded sample answers and demo media!',
    });
  };

  const handleReanalyzeDocument = async () => {
    if (!activeTemplate) return;
    setReanalyzing(true);
    setStatusMessage(null);
    try {
      let updated;
      if (onReanalyzeTemplate) {
        updated = await onReanalyzeTemplate(activeTemplate);
      } else {
        const res = await apiFetch(`/api/templates/${activeTemplate.id}/analyze?use_vision=true`, {
          method: 'POST',
        });
        if (!res.ok) throw new Error(await parseApiErrorMessage(res, 'Failed to re-scan PDF fields'));
        updated = await res.json();
        if (onTemplatesRefresh) {
          await onTemplatesRefresh(updated.id, updated.pdf_filename);
        }
      }
      setStatusMessage({
        type: 'success',
        text: `Re-scanned "${updated.name}" (${updated.mappings?.length || 0} fields found).`,
      });
    } catch (err) {
      setStatusMessage({ type: 'error', text: err.message });
    } finally {
      setReanalyzing(false);
    }
  };

  const handleToggleOptionHints = (nextVal) => {
    setIncludeOptionHints(nextVal);
    setDictionaryText(formatDictionaryText(docSpec.nonImageFields || [], formData, nextVal));
  };

  const handleCopyBlankFormat = async () => {
    const textToCopy = includeOptionHints
      ? docSpec.guidedDictionaryText
      : docSpec.blankDictionaryText;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedBlank(true);
      setTimeout(() => setCopiedBlank(false), 2500);
      setStatusMessage({
        type: 'success',
        text: 'Copied blank questions to clipboard!',
      });
    } catch {
      setStatusMessage({
        type: 'error',
        text: 'Clipboard copy failed — please copy the text manually.',
      });
    }
  };

  const handleShareFormat = async () => {
    const formatStr = includeOptionHints
      ? docSpec.guidedDictionaryText
      : docSpec.blankDictionaryText;
    const message = `Please fill in your details for *${
      activeTemplate?.name || 'the document'
    }* by replying with this format:\n\n${formatStr}`;

    if (navigator.share) {
      try {
        await navigator.share({
          title: `${activeTemplate?.name || 'Document'} — Questions`,
          text: message,
        });
        return;
      } catch {
        // fallback below
      }
    }
    try {
      await navigator.clipboard.writeText(message);
      setStatusMessage({
        type: 'success',
        text: 'Share message copied to clipboard — paste it into any app!',
      });
    } catch {
      const mailUrl = `mailto:?subject=${encodeURIComponent(
        `${activeTemplate?.name || 'Document'} Details`
      )}&body=${encodeURIComponent(message)}`;
      window.open(mailUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const handleParseDictionary = async () => {
    if (!dictionaryText.trim()) {
      setStatusMessage({
        type: 'error',
        text: 'Paste filled answers or notes first.',
      });
      return;
    }
    setParsing(true);
    setStatusMessage(null);
    try {
      const res = await apiFetch('/api/parse-dictionary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          raw_text: dictionaryText,
          template_id: activeTemplate?.id || null,
          expected_fields: docSpec.nonImageFields || [],
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.detail || 'Could not extract values');
      }
      const result = await res.json();
      const extracted = result.fields || {};
      setParserInfo({ parser_used: result.parser_used, warning: result.warning });

      setFormData((prev) => {
        const merged = { ...prev };
        Object.keys(extracted).forEach((k) => {
          if (
            extracted[k] !== undefined &&
            extracted[k] !== null &&
            String(extracted[k]).trim() !== ''
          ) {
            merged[k] = extracted[k];
          }
        });
        return merged;
      });
      setLeftTab('fill');
      setStatusMessage({
        type: 'success',
        text: `Auto-filled ${Object.keys(extracted).length} field(s)!`,
      });
    } catch (err) {
      setStatusMessage({ type: 'error', text: err.message });
    } finally {
      setParsing(false);
    }
  };

  const handleFieldChange = (key, value) => {
    setFormData((prev) => {
      const next = {
        ...prev,
        [key]: value === '' ? null : value,
      };
      if (key === 'last_name') next.surname = value || null;
      else if (key === 'surname') next.last_name = value || null;
      return next;
    });
  };

  const handleClearForm = () => {
    setFormData({});
    Object.keys(mediaSlots).forEach((k) => handleClearSlot(k));
    if (activeTemplate) {
      clearTemplateDraft(activeTemplate);
    }
    setStatusMessage({ type: 'info', text: 'Cleared form.' });
  };

  const handleApplyProfile = (profile) => {
    const incoming = profile.data || {};
    setFormData((prev) => ({ ...prev, ...incoming }));
    setLeftTab('fill');
    setStatusMessage({
      type: 'success',
      text: `Loaded profile "${profile.name}".`,
    });
  };

  const handleGeneratePdf = async (overrideMappings = null, overrideFontScale = null) => {
    if (!activeTemplate) return;
    setGeneratingPdf(true);
    setStatusMessage(null);
    const activeFontScale = overrideFontScale ?? fontScale;
    try {
      const sourceMappings = Array.isArray(overrideMappings)
        ? overrideMappings
        : draftMappings.length
          ? draftMappings
          : activeTemplate.mappings || [];

      const sendGenerateRequest = async (statelessMode) => {
        const multipart = new FormData();
        multipart.append('form_data', JSON.stringify(formData));
        multipart.append('font_scale', String(activeFontScale));
        if (activeTemplate.pdf_filename) {
          multipart.append('expected_pdf_filename', activeTemplate.pdf_filename);
        }
        if (activeTemplate.name) {
          multipart.append('document_name', activeTemplate.name);
        }

        const slotsMeta = {};
        Object.entries(mediaSlots).forEach(([slotKey, cfg]) => {
          if (!cfg?.file) return;
          multipart.append(`image_slot__${slotKey}`, cfg.file);
          slotsMeta[slotKey] = {
            mode: cfg.mode || (isSignatureLikeKey(slotKey) ? 'signature' : 'photo'),
            rotate_deg: cfg.rotateDeg || 0,
            threshold: cfg.threshold ?? 205,
            smart_crop: cfg.smartCrop ?? true,
          };
        });
        multipart.append('image_slots_meta', JSON.stringify(slotsMeta));

        if (!statelessMode) {
          multipart.append('template_id', String(activeTemplate.id));
          if (activeTemplate.blob_url) {
            multipart.append('blob_url', activeTemplate.blob_url);
            multipart.append(
              'mappings_json',
              JSON.stringify(_serializeMappingsPayload(sourceMappings))
            );
          }
          if (Array.isArray(overrideMappings) || hasPositionEdits) {
            const overrides = {};
            sourceMappings.forEach((m) => {
              if (m.id != null) {
                overrides[String(m.id)] = {
                  x_pct: m.x_pct,
                  y_pct: m.y_pct,
                  width_pct: m.width_pct ?? null,
                  height_pct: m.height_pct ?? null,
                  font_size: m.font_size ?? null,
                  page_number: m.page_number || 1,
                };
              }
            });
            if (Object.keys(overrides).length > 0) {
              multipart.append('mapping_overrides', JSON.stringify(overrides));
            }
          }
        } else {
          multipart.append(
            'mappings_json',
            JSON.stringify(_serializeMappingsPayload(sourceMappings))
          );
          if (activeTemplate.blob_url) {
            multipart.append('blob_url', activeTemplate.blob_url);
          } else {
            const pdfFile = await fetchTemplatePdfFile(activeTemplate);
            if (!pdfFile) {
              throw new Error(
                "This document's temporary server session expired and no local copy was cached. Please re-upload the PDF (your filled answers are saved) and try again."
              );
            }
            const isLocalhost =
              typeof window !== 'undefined' &&
              (window.location.hostname === 'localhost' ||
                window.location.hostname === '127.0.0.1');
            if (pdfFile.size > DIRECT_UPLOAD_THRESHOLD_BYTES && !isLocalhost && !API_BASE) {
              const blob = await uploadPresigned(pdfFile.name, pdfFile, {
                access: 'private',
                handleUploadUrl: '/api/blob-upload',
              });
              if (activeTemplate.pdf_filename) {
                await updateCachedTemplateBlobMeta(
                  activeTemplate.pdf_filename,
                  blob.url,
                  blob.pathname
                );
              }
              multipart.append('blob_url', blob.url);
            } else {
              multipart.append('pdf_file', pdfFile);
            }
          }
        }

        return apiFetch('/api/generate-pdf', {
          method: 'POST',
          body: multipart,
        });
      };

      const startStateless = Boolean(activeTemplate.isLocalFallback || activeTemplate.id < 0);
      let res = await sendGenerateRequest(startStateless);
      if (!startStateless && res.status === 404) {
        // Container restarted/rotated -> seamlessly retry with stateless PDF + mappings fallback
        res = await sendGenerateRequest(true);
      }

      if (!res.ok) {
        throw new Error(await parseApiErrorMessage(res, 'Failed to create PDF'));
      }
      const { blob: pdfBlob } = await fetchBlobOrDirectResponse(res);
      setGeneratedPdfUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return URL.createObjectURL(pdfBlob);
      });
      setGeneratedPdfBlob(pdfBlob);
      setAdjustMode(false);
      if (mappedPages.length > 0 && !mappedPages.includes(previewPage)) {
        setPreviewPage(mappedPages[0]);
      }
      setStatusMessage({
        type: 'success',
        text: 'Your filled PDF is ready! Download or share it from the preview.',
      });
    } catch (err) {
      setStatusMessage({ type: 'error', text: err.message });
    } finally {
      setGeneratingPdf(false);
    }
  };

  const _serializeMappingsPayload = (mappingsList, overrideSource = null) =>
    (mappingsList || []).map((m) => ({
      type: m.type,
      field_key: m.field_key,
      label: m.label || null,
      question_text: m.question_text || null,
      section: m.section || null,
      match_value: m.type === 'checkbox' ? m.match_value || 'Yes' : null,
      x_pct: Number(m.x_pct),
      y_pct: Number(m.y_pct),
      width_pct: m.width_pct != null ? Number(m.width_pct) : null,
      height_pct: m.height_pct != null ? Number(m.height_pct) : null,
      qx_pct: m.qx_pct ?? null,
      qy_pct: m.qy_pct ?? null,
      qw_pct: m.qw_pct ?? null,
      qh_pct: m.qh_pct ?? null,
      page_number: m.page_number || 1,
      font_size: m.font_size != null ? Number(m.font_size) : null,
      align: m.align || 'left',
      confidence: m.confidence ?? 1.0,
      detection_source: overrideSource || m.detection_source || 'manual',
      acroform_field_name: m.acroform_field_name || null,
    }));

  const handleChangeTextSizePreset = (nextPreset) => {
    if (!TEXT_SCALE_MAP[nextPreset]) return;
    setTextSizePreset(nextPreset);
    try {
      localStorage.setItem(TEXT_SCALE_STORAGE_KEY, nextPreset);
    } catch {
      // ignore storage errors
    }
    if (generatedPdfUrl && !adjustMode) {
      handleGeneratePdf(null, TEXT_SCALE_MAP[nextPreset]);
    }
  };

  const _saveMappingsWithFallback = async (templateObj, serializedPayload) => {
    const expQs = templateObj?.pdf_filename
      ? `?expected_pdf_filename=${encodeURIComponent(templateObj.pdf_filename)}`
      : '';
    if (!templateObj?.isLocalFallback && templateObj?.id > 0) {
      const res = await apiFetch(`/api/templates/${templateObj.id}/mappings${expQs}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(serializedPayload),
      });
      if (res.ok) {
        const savedList = await res.json();
        if (onUpdateTemplateMappingsLocally) {
          await onUpdateTemplateMappingsLocally(templateObj, savedList);
        }
        if (onTemplatesRefresh) {
          await onTemplatesRefresh(templateObj.id, templateObj.pdf_filename);
        }
        return savedList;
      }
      if (res.status !== 404) {
        throw new Error(await parseApiErrorMessage(res, 'Failed to save mappings'));
      }
    }
    if (onUpdateTemplateMappingsLocally) {
      await onUpdateTemplateMappingsLocally(templateObj, serializedPayload);
    }
    return serializedPayload;
  };

  const handleRemoveField = async (fieldKey, fieldLabel = null) => {
    if (!activeTemplate?.id || !fieldKey) return;
    const prevMappings = activeTemplate.mappings ? activeTemplate.mappings.map((m) => ({ ...m })) : [];
    const nextMappings = prevMappings.filter((m) => m.field_key !== fieldKey);
    if (nextMappings.length === prevMappings.length) return;
    try {
      await _saveMappingsWithFallback(activeTemplate, _serializeMappingsPayload(nextMappings));
      setRemovedUndo({
        templateId: activeTemplate.id,
        templateSnapshot: activeTemplate,
        mappings: prevMappings,
        label: fieldLabel || fieldKey,
      });
      setStatusMessage({
        type: 'info',
        text: `Removed "${fieldLabel || fieldKey}" from fields.`,
      });
    } catch (err) {
      setStatusMessage({ type: 'error', text: err.message });
    }
  };

  const handleUndoRemoveField = async () => {
    if (!removedUndo?.templateSnapshot || !removedUndo?.mappings) return;
    const { templateSnapshot, mappings } = removedUndo;
    try {
      await _saveMappingsWithFallback(templateSnapshot, _serializeMappingsPayload(mappings));
      setRemovedUndo(null);
      setStatusMessage({
        type: 'success',
        text: 'Restored removed field.',
      });
    } catch (err) {
      setStatusMessage({ type: 'error', text: err.message });
    }
  };

  const handleSavePositionsToTemplate = async () => {
    if (!activeTemplate?.id) return;
    setSavingPositions(true);
    setStatusMessage(null);
    setRemovedUndo(null);
    try {
      const payload = _serializeMappingsPayload(draftMappings, 'manual');
      const savedList = await _saveMappingsWithFallback(activeTemplate, payload);
      setHasPositionEdits(false);
      if (generatedPdfUrl || hasAnyValue) {
        await handleGeneratePdf(savedList);
      } else {
        setStatusMessage({
          type: 'success',
          text: 'Saved adjusted positions as the default layout for this PDF.',
        });
      }
    } catch (err) {
      setStatusMessage({ type: 'error', text: err.message });
    } finally {
      setSavingPositions(false);
    }
  };

  const getOutputFilename = () => {
    const personSlug = (
      formData.last_name ||
      formData.surname ||
      formData.first_name ||
      formData.full_name ||
      'Completed'
    )
      .trim()
      .replace(/\s+/g, '_');
    const docSlug = (activeTemplate?.name || 'Document')
      .trim()
      .replace(/[^a-zA-Z0-9]+/g, '_');
    return `PDFGuru_${docSlug}_${personSlug}.pdf`;
  };

  const handleDownloadPdf = () => {
    if (!generatedPdfUrl) return;
    const a = document.createElement('a');
    a.href = generatedPdfUrl;
    a.download = getOutputFilename();
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleSharePdf = async () => {
    if (!generatedPdfBlob) return;
    const filename = getOutputFilename();
    const pdfFileObj = new File([generatedPdfBlob], filename, { type: 'application/pdf' });
    const shareTitle = `${activeTemplate?.name || 'Completed'} PDF`;
    const shareText = `Completed PDF: ${activeTemplate?.name || 'Document'}.`;

    if (navigator.canShare && navigator.canShare({ files: [pdfFileObj] })) {
      try {
        await navigator.share({ title: shareTitle, text: shareText, files: [pdfFileObj] });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
    handleDownloadPdf();
    setStatusMessage({
      type: 'info',
      text: `Downloaded "${filename}" — attach it directly in your messaging or email app.`,
    });
  };

  // Live X / Y progress counter
  const { filledCount, totalCount, hasAnyValue } = useMemo(() => {
    const nonImg = docSpec.nonImageFields || [];
    const img = docSpec.imageFields || [];
    const filledText = nonImg.filter((f) => {
      const v = formData[f.field_key];
      return v !== null && v !== undefined && String(v).trim() !== '';
    }).length;
    const filledImg = img.filter((f) => Boolean(mediaSlots[f.field_key]?.file)).length;
    const anyExtra =
      Object.values(formData).some(
        (v) => v !== null && v !== undefined && String(v).trim() !== ''
      ) || Object.values(mediaSlots).some((s) => Boolean(s?.file));
    return {
      filledCount: filledText + filledImg,
      totalCount: nonImg.length + img.length,
      hasAnyValue: anyExtra,
    };
  }, [docSpec.nonImageFields, docSpec.imageFields, formData, mediaSlots]);

  return (
    <div className="space-y-4">
      <DocumentPickerCard
        activeTemplate={activeTemplate}
        docSpec={docSpec}
        reanalyzing={reanalyzing}
        onOpenProfiles={() => setProfilesOpen(true)}
        onLoadDemo={handleLoadDemo}
        onReanalyze={handleReanalyzeDocument}
        onViewScraped={() => setLeftTab('scraped')}
        onOpenMapper={onOpenMapper}
        onDeleteTemplate={onDeleteTemplate}
      />

      {statusMessage && (
        <div
          data-testid="status-banner"
          className={`rounded-xl px-4 py-2.5 text-xs font-medium flex items-center justify-between border ${
            statusMessage.type === 'error'
              ? 'bg-red-50 border-red-200 text-red-800 dark:bg-red-950/60 dark:border-red-900/70 dark:text-red-200'
              : statusMessage.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/60 dark:border-emerald-900/70 dark:text-emerald-200'
              : 'bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/50 dark:border-amber-800/70 dark:text-amber-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {statusMessage.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            )}
            <span>{statusMessage.text}</span>
          </div>
          <div className="flex items-center gap-2">
            {statusMessage.type === 'info' && removedUndo?.templateId === activeTemplate?.id && (
              <button
                type="button"
                onClick={handleUndoRemoveField}
                data-testid="undo-remove-field-btn"
                className="px-2 py-0.5 rounded-lg bg-amber-200/80 hover:bg-amber-300 text-amber-950 dark:bg-amber-500/25 dark:hover:bg-amber-500/35 dark:text-amber-200 font-bold text-[11px] cursor-pointer transition"
              >
                Undo
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setStatusMessage(null);
                setRemovedUndo(null);
              }}
              className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Calm 2-Column Workspace (6 + 6) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT: Tabbed Fill Card + Sticky Footer CTA */}
        <div className="lg:col-span-6 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm flex flex-col overflow-hidden">
          {/* Sub-Tab Header */}
          <div className="px-4 pt-3 pb-0 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 bg-slate-50/60 dark:bg-slate-950/70 overflow-x-auto">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setLeftTab('fill')}
                data-testid="tab-fill-form"
                className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-bold border-b-2 transition cursor-pointer whitespace-nowrap ${
                  leftTab === 'fill'
                    ? 'border-slate-900 text-slate-900 bg-white dark:border-amber-400 dark:text-slate-100 dark:bg-slate-900 rounded-t-xl'
                    : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                <span>Fill Fields</span>
                {totalCount > 0 && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    {filledCount} / {totalCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setLeftTab('scraped')}
                data-testid="tab-scraped-data"
                className={`px-3.5 py-2.5 text-xs font-bold border-b-2 transition cursor-pointer whitespace-nowrap ${
                  leftTab === 'scraped'
                    ? 'border-slate-900 text-slate-900 bg-white dark:border-amber-400 dark:text-slate-100 dark:bg-slate-900 rounded-t-xl'
                    : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                Scraped Data
              </button>

              <button
                type="button"
                onClick={() => setLeftTab('text')}
                data-testid="tab-paste-text"
                className={`px-3.5 py-2.5 text-xs font-bold border-b-2 transition cursor-pointer whitespace-nowrap ${
                  leftTab === 'text'
                    ? 'border-slate-900 text-slate-900 bg-white dark:border-amber-400 dark:text-slate-100 dark:bg-slate-900 rounded-t-xl'
                    : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                Paste / Share Text
              </button>
            </div>
          </div>

          {/* Scrollable Form / Scraped / Text Body */}
          <div className="p-5 space-y-5 lg:max-h-[calc(100vh-16rem)] lg:overflow-y-auto">
            {leftTab === 'fill' ? (
              <>
                <DynamicFormFields
                  docSpec={docSpec}
                  formData={formData}
                  onFieldChange={handleFieldChange}
                  onRemoveField={handleRemoveField}
                  onOpenMapper={onOpenMapper}
                />
                <MediaStudio
                  imageFields={docSpec.imageFields}
                  mediaSlots={mediaSlots}
                  pasteTarget={pasteTarget}
                  onSelectPasteTarget={setPasteTarget}
                  onFileChange={handleMediaFileChange}
                  onUpdateSlotState={handleUpdateSlotState}
                  onClearSlot={handleClearSlot}
                  onOpenMapper={onOpenMapper}
                />
              </>
            ) : leftTab === 'scraped' ? (
              <ScrapedDataView
                activeTemplate={activeTemplate}
                onOpenMapper={onOpenMapper}
              />
            ) : (
              <DictionaryWorkbench
                dictionaryText={dictionaryText}
                includeOptionHints={includeOptionHints}
                copiedBlank={copiedBlank}
                parsing={parsing}
                parserInfo={parserInfo}
                onDictionaryTextChange={setDictionaryText}
                onToggleOptionHints={handleToggleOptionHints}
                onResetBlank={() =>
                  setDictionaryText(
                    includeOptionHints
                      ? docSpec.guidedDictionaryText
                      : docSpec.blankDictionaryText
                  )
                }
                onCopyBlankFormat={handleCopyBlankFormat}
                onShareFormat={handleShareFormat}
                onParseDictionary={handleParseDictionary}
              />
            )}
          </div>

          {/* Sticky Bottom Action Footer */}
          <div className="px-5 py-3.5 border-t border-slate-100 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/80 flex items-center gap-3">
            <button
              type="button"
              onClick={() => handleGeneratePdf()}
              disabled={generatingPdf || !activeTemplate}
              data-testid="generate-pdf-btn"
              className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm py-3 px-5 shadow-sm transition cursor-pointer disabled:opacity-50"
            >
              <FileCheck2 className="w-4 h-4" />
              {generatingPdf ? 'Creating PDF...' : 'Create Filled PDF'}
            </button>

            {hasAnyValue && (
              <button
                type="button"
                onClick={handleClearForm}
                className="px-3.5 py-3 rounded-xl text-xs font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {/* RIGHT: Sticky Live PDF Preview */}
        <div className="lg:col-span-6 lg:sticky lg:top-18">
          <PdfPreviewPane
            activeTemplate={activeTemplate}
            draftMappings={draftMappings}
            formData={formData}
            mediaPreviews={fallbackImageUrls}
            generatedPdfUrl={generatedPdfUrl}
            previewPage={previewPage}
            totalTemplatePages={totalTemplatePages}
            mappedPages={mappedPages}
            adjustMode={adjustMode}
            hasPositionEdits={hasPositionEdits}
            generatingPdf={generatingPdf}
            savingPositions={savingPositions}
            textSizePreset={textSizePreset}
            fontScale={fontScale}
            onChangeTextSizePreset={handleChangeTextSizePreset}
            onPreviewPageChange={setPreviewPage}
            onToggleAdjustMode={() => {
              if (adjustMode) {
                if (hasPositionEdits && (generatedPdfUrl || hasAnyValue)) {
                  handleGeneratePdf(draftMappings);
                } else {
                  setAdjustMode(false);
                }
              } else {
                setAdjustMode(true);
              }
            }}
            onDraftMappingsChange={(next) => {
              setDraftMappings(next);
              setHasPositionEdits(true);
            }}
            onResetPositions={() => {
              setDraftMappings(
                activeTemplate?.mappings ? activeTemplate.mappings.map((m) => ({ ...m })) : []
              );
              setHasPositionEdits(false);
            }}
            onApplyAndRestamp={() => handleGeneratePdf(draftMappings)}
            onSavePositionsToTemplate={handleSavePositionsToTemplate}
            onResetPreview={() => {
              if (generatedPdfUrl) URL.revokeObjectURL(generatedPdfUrl);
              setGeneratedPdfUrl(null);
              setGeneratedPdfBlob(null);
            }}
            onDownloadPdf={handleDownloadPdf}
            onSharePdf={handleSharePdf}
            onOpenMapper={onOpenMapper}
          />
        </div>
      </div>

      <SavedProfilesDrawer
        isOpen={profilesOpen}
        onClose={() => setProfilesOpen(false)}
        currentFormData={formData}
        onApplyProfile={handleApplyProfile}
      />
    </div>
  );
}
