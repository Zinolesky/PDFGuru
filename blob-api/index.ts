import { Hono } from 'hono';
import { issueSignedToken, presignUrl } from '@vercel/blob';
import {
  handleUploadPresigned,
  type HandleUploadPresignedBody,
} from '@vercel/blob/client';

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
        if (!pathname.toLowerCase().endsWith('.pdf')) {
          throw new Error('Uploaded file must be a PDF document');
        }
        const maxBytes = maxPdfMb * 1024 * 1024;
        const validUntil = Date.now() + 10 * 60 * 1000;
        const token = await issueSignedToken({
          pathname,
          operations: ['put'],
          allowedContentTypes: ['application/pdf'],
          maximumSizeInBytes: maxBytes,
          validUntil,
        });
        return {
          token,
          urlOptions: {
            allowedContentTypes: ['application/pdf'],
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
