import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import type { BookStackClient } from '../api/client';
import type { UploadLinksConfig } from '../config/manager';
import type { Logger } from './logger';

/**
 * Single-use upload URLs.
 *
 * Inline base64 makes the model type every byte of a file into a tool call, which breaks
 * down at a few dozen KB. Here the tool call only returns a signed URL; the client then
 * PUTs the raw bytes to it, so they never pass through the conversation.
 *
 * The route carries no bearer token on purpose: the URL is the credential. It is signed,
 * short-lived, usable once, and bound to one page, filename and kind.
 */
export const UPLOAD_ROUTE = '/.mcp-upload';

export type UploadKind = 'image' | 'attachment';

/** What one URL permits. Signed, not encrypted: the holder can read it. */
export interface UploadGrant {
  kind: UploadKind;
  page: number;
  filename: string;
  name: string;
  /** Expiry, epoch milliseconds. */
  exp: number;
  nonce: string;
}

function sign(payload: string, key: string): string {
  return createHmac('sha256', key).update(payload).digest('base64url');
}

export function createUploadToken(
  grant: Omit<UploadGrant, 'exp' | 'nonce'>,
  config: UploadLinksConfig,
  now = Date.now()
): { token: string; expiresAt: number } {
  const exp = now + config.ttlSeconds * 1000;
  const full: UploadGrant = { ...grant, exp, nonce: randomBytes(16).toString('base64url') };
  const payload = Buffer.from(JSON.stringify(full)).toString('base64url');
  return { token: `${payload}.${sign(payload, config.signingKey)}`, expiresAt: exp };
}

export function verifyUploadToken(
  token: string,
  key: string,
  now = Date.now()
): UploadGrant | 'invalid' | 'expired' {
  const [payload, signature, ...rest] = token.split('.');
  if (!payload || !signature || rest.length > 0) {
    return 'invalid';
  }
  const expected = Buffer.from(sign(payload, key));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return 'invalid';
  }
  // Only this server can have signed it, so the payload has the shape it was given above.
  const grant = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as UploadGrant;
  return grant.exp <= now ? 'expired' : grant;
}

/** The HTTP status BookStack answered with, if it answered at all. */
function upstreamStatus(error: unknown): number | undefined {
  const data = error instanceof McpError ? (error.data as { status?: unknown }) : undefined;
  return typeof data?.status === 'number' ? data.status : undefined;
}

/**
 * SHA-256 of the file as BookStack stored it, so a caller can compare it with the original
 * before deleting that. Read back rather than computed from the request body, which would
 * only prove the transfer. Null when it cannot be read back: the upload itself succeeded.
 */
async function storedSha256(
  client: BookStackClient,
  kind: UploadKind,
  id: number,
  logger: Logger
): Promise<string | null> {
  try {
    const bytes =
      kind === 'image'
        ? await client.downloadImageBytes(id)
        : await client.downloadAttachmentBytes(id);
    return createHash('sha256').update(bytes).digest('hex');
  } catch (error) {
    logger.warn('Could not read the upload back for its checksum', { type: kind, id, err: error });
    return null;
  }
}

/** Register `PUT /.mcp-upload/:token` on the app. */
export function registerUploadRoute(
  app: Express,
  config: UploadLinksConfig,
  client: BookStackClient,
  webUrl: string,
  logger: Logger
): void {
  // Used nonces, kept until their token expires. A restart forgets them, which re-opens
  // an unexpired URL for at most the TTL.
  const used = new Map<string, number>();

  const claim = (grant: UploadGrant): boolean => {
    const now = Date.now();
    for (const [nonce, exp] of used) {
      if (exp <= now) {
        used.delete(nonce);
      }
    }
    if (used.has(grant.nonce)) {
      return false;
    }
    used.set(grant.nonce, grant.exp);
    return true;
  };

  // Before the body parser, so a caller without a valid URL cannot make us buffer a file.
  const authorize: RequestHandler<{ token: string }> = (req, res, next) => {
    const grant = verifyUploadToken(req.params.token, config.signingKey);
    if (grant === 'invalid') {
      res.status(403).json({ error: 'Invalid upload URL' });
      return;
    }
    if (grant === 'expired' || used.has(grant.nonce)) {
      const reason = grant === 'expired' ? 'expired' : 'already used';
      res.status(403).json({ error: `Upload URL ${reason}; request a new one` });
      return;
    }
    res.locals.grant = grant;
    next();
  };

  const store: RequestHandler<{ token: string }> = async (req, res) => {
    const grant = res.locals.grant as UploadGrant;
    const bytes: unknown = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      res.status(400).json({ error: 'Empty upload body' });
      return;
    }
    if (!claim(grant)) {
      res.status(403).json({ error: 'Upload URL already used; request a new one' });
      return;
    }

    const target = { uploaded_to: grant.page, name: grant.name };
    try {
      let stored: { id: number; url: string; markdown: string };
      const label = grant.name.replace(/([\\[\]])/g, '\\$1');
      if (grant.kind === 'image') {
        const image = await client.uploadImageBytes(target, grant.filename, bytes);
        stored = { id: image.id, url: image.url, markdown: `![${label}](${image.url})` };
      } else {
        const attachment = await client.uploadAttachmentBytes(target, grant.filename, bytes);
        const url = `${webUrl}/attachments/${attachment.id}`;
        stored = { id: attachment.id, url, markdown: `[${label}](${url})` };
      }
      logger.info('Upload stored', { type: grant.kind, bytes: bytes.length });
      res.status(201).json({
        kind: grant.kind,
        ...stored,
        name: grant.name,
        uploaded_to: grant.page,
        size: bytes.length,
        sha256: await storedSha256(client, grant.kind, stored.id, logger),
      });
    } catch (error) {
      logger.error('Upload failed', { type: grant.kind, bytes: bytes.length, err: error });
      const status = upstreamStatus(error);
      if (status !== undefined && status < 500) {
        // BookStack refused it, so nothing was stored and the URL stays usable.
        used.delete(grant.nonce);
        res.status(status === 422 || status === 413 ? status : 502).json({
          error: `BookStack rejected the upload (HTTP ${status})`,
          details: (error as McpError & { data?: { details?: unknown } }).data?.details,
        });
        return;
      }
      // No clear answer: the file may have been stored, so do not invite a blind retry.
      res.status(502).json({
        error:
          'BookStack did not confirm the upload. Check whether the file is on the page before requesting a new URL.',
      });
    }
  };

  const bodyError: ErrorRequestHandler = (error, _req, res, next) => {
    if (error?.type === 'entity.too.large' && !res.headersSent) {
      res.status(413).json({ error: `File exceeds the limit of ${config.maxBytes} bytes` });
      return;
    }
    next(error);
  };

  app.put(
    `${UPLOAD_ROUTE}/:token`,
    authorize,
    express.raw({ type: () => true, limit: config.maxBytes }),
    bodyError,
    store
  );
}
