import { Hono } from 'hono';
import { issueSignedToken, presignUrl } from '@vercel/blob';
import {
  handleUploadPresigned,
  type HandleUploadPresignedBody,
} from '@vercel/blob/client';

const ALLOWED_UPLOAD_EXTENSIONS = [
  '.pdf',
  '.docx',
  '.doc',
  '.odt',
  '.rtf',
  '.xlsx',
  '.xls',
  '.ods',
  '.csv',
  '.pptx',
  '.ppt',
  '.odp',
  '.html',
  '.htm',
  '.md',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
];

const ALLOWED_UPLOAD_CONTENT_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/vnd.oasis.opendocument.text',
  'application/rtf',
  'text/rtf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
  'text/csv',
  'application/csv',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.presentation',
  'text/html',
  'text/markdown',
  'text/plain',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/bmp',
  'image/tiff',
  'application/octet-stream',
];

function isAuthorized(request: Request): boolean {
  const expectedToken = (process.env.PDFGURU_ACCESS_TOKEN || '').trim();
  if (!expectedToken) return true;
  const authHeader = request.headers.get('authorization') || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const apiKey = (request.headers.get('x-api-key') || '').trim();
  return (apiKey || bearer) === expectedToken;
}

const app = new Hono();

app.post('/api/blob-upload', async (c) => {
  const request = c.req.raw;
  const maxPdfMb = Math.max(1, Number(process.env.MAX_PDF_MB || '25') || 25);

  try {
    const body = (await request.json()) as HandleUploadPresignedBody;
    if (body?.type !== 'blob.upload-completed' && !isAuthorized(request)) {
      return new Response(
        JSON.stringify({ error: 'Invalid or missing access token' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const jsonResponse = await handleUploadPresigned({
      body,
      request,
      getSignedToken: async (pathname) => {
        const lower = pathname.toLowerCase();
        if (!ALLOWED_UPLOAD_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
          throw new Error('Unsupported file extension for upload');
        }
        const maxBytes = maxPdfMb * 1024 * 1024;
        const validUntil = Date.now() + 10 * 60 * 1000;
        const token = await issueSignedToken({
          pathname,
          operations: ['put'],
          allowedContentTypes: ALLOWED_UPLOAD_CONTENT_TYPES,
          maximumSizeInBytes: maxBytes,
          validUntil,
        });
        return {
          token,
          urlOptions: {
            allowedContentTypes: ALLOWED_UPLOAD_CONTENT_TYPES,
            maximumSizeInBytes: maxBytes,
            addRandomSuffix: true,
            validUntil,
            tokenPayload: JSON.stringify({ maxPdfMb }),
          },
        };
      },
      onUploadCompleted: async ({ blob }) => {
        console.log('PDFGuru Blob upload completed:', blob.pathname);
      },
    });

    return new Response(JSON.stringify(jsonResponse), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Blob upload token error:', error);
    const message = error instanceof Error ? error.message : 'Blob upload failed';
    return new Response(JSON.stringify({ error: message }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
});

app.get('/api/blob-url', async (c) => {
  const request = c.req.raw;
  if (!isAuthorized(request)) {
    return new Response(
      JSON.stringify({ error: 'Invalid or missing access token' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const reqUrl = new URL(request.url);
  const pathname = (reqUrl.searchParams.get('pathname') || '').trim().replace(/^\/+/, '');
  if (!pathname || pathname.includes('..')) {
    return new Response(JSON.stringify({ error: 'Invalid blob pathname' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const token = await issueSignedToken({
      pathname,
      operations: ['get'],
      validUntil: Date.now() + 10 * 60 * 1000,
    });
    const { presignedUrl } = await presignUrl(token, {
      pathname,
      operation: 'get',
      access: 'private',
      validUntil: Date.now() + 5 * 60 * 1000,
    });

    return Response.redirect(presignedUrl, 302);
  } catch (error) {
    console.error('Blob presign error:', error);
    const message = error instanceof Error ? error.message : 'Failed to generate download URL';
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
});

export default app;
