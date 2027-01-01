import { extname } from 'node:path';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { BookStackClient } from '../api/client';
import type { UploadLinksConfig } from '../config/manager';
import { type MCPTool, withClosedSchemas } from '../types';
import type { Logger } from '../utils/logger';
import { createUploadToken, UPLOAD_ROUTE, type UploadKind } from '../utils/upload-links';
import type { ValidationHandler } from '../validation/validator';

interface CreateUploadUrlParams {
  uploaded_to: number;
  filename: string;
  name?: string;
  kind?: UploadKind;
}

/** The formats BookStack's image gallery accepts; everything else is an attachment. */
const GALLERY_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif'];

/**
 * Upload URL tool. Registered only when the HTTP transport has upload links configured,
 * because the URL it returns is served by that transport.
 */
export class UploadTools {
  constructor(
    private client: BookStackClient,
    private validator: ValidationHandler,
    private logger: Logger,
    private config: UploadLinksConfig
  ) {}

  getTools(): MCPTool[] {
    return withClosedSchemas([this.createUploadUrlTool()]);
  }

  private createUploadUrlTool(): MCPTool {
    const { maxBytes, publicUrl, ttlSeconds } = this.config;
    return {
      name: 'bookstack_uploads_create_url',
      description: `Create a single-use URL for uploading a file (up to ${maxBytes} bytes, valid ${ttlSeconds} seconds) to a page with an HTTP PUT, e.g. with curl from a code execution sandbox. Images (JPEG, PNG, GIF, WebP, AVIF) go to the image gallery, everything else, such as a PDF, becomes a page attachment. Prefer this over bookstack_images_create and bookstack_attachments_create for anything but tiny files: the bytes go straight to the server instead of through the conversation as base64.`,
      category: 'attachments',
      inputSchema: {
        type: 'object',
        required: ['uploaded_to', 'filename'],
        properties: {
          uploaded_to: {
            type: 'integer',
            minimum: 1,
            description: 'ID of the page the file belongs to. Must be an existing page.',
          },
          filename: {
            type: 'string',
            minLength: 1,
            maxLength: 180,
            description:
              'Filename including its extension, without folders, e.g. "diagram.png" or "manual.pdf". The extension must match the content.',
          },
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 180,
            description: 'Title shown in BookStack. Defaults to the filename.',
          },
          kind: {
            type: 'string',
            enum: ['image', 'attachment'],
            description:
              'Where to store the file. Derived from the extension when omitted; use "attachment" to attach an image as a downloadable file.',
          },
        },
      },
      examples: [
        {
          description: 'Upload a photo to embed in page 5',
          input: { uploaded_to: 5, filename: 'photo.jpg' },
          expected_output: 'Upload URL and a ready curl command',
          use_case: 'Adding a picture from the conversation to a page',
        },
        {
          description: 'Attach a PDF to page 12',
          input: { uploaded_to: 12, filename: 'manual.pdf', name: 'Manual' },
          expected_output: 'Upload URL and a ready curl command',
          use_case: 'Attaching a document without base64',
        },
      ],
      usage_patterns: [
        'Run the returned curl command with the local file; its JSON response carries `markdown`',
        'Its `sha256` is the checksum of the file as stored in BookStack; compare it with the local file before deleting the original. Null means it could not be read back, not that the upload failed.',
        'Insert that `markdown` with bookstack_pages_edit or bookstack_pages_append to show an image or link a file in the text. Attachments are also listed on the page without it.',
      ],
      related_tools: [
        'bookstack_images_create',
        'bookstack_attachments_create',
        'bookstack_pages_edit',
        'bookstack_pages_append',
      ],
      error_codes: [
        {
          code: 'NOT_FOUND',
          description: 'uploaded_to names a page that does not exist or is not visible',
          recovery_suggestion: 'Find the page ID with bookstack_search',
        },
        {
          code: 'VALIDATION_ERROR',
          description: 'filename has no extension or contains a folder',
          recovery_suggestion: 'Pass a plain filename such as "manual.pdf"',
        },
      ],
      handler: async (params: unknown) => {
        const { uploaded_to, filename, name, kind } =
          this.validator.validateParams<CreateUploadUrlParams>(params, 'uploadUrlCreate');
        const isGalleryImage = GALLERY_EXTENSIONS.includes(extname(filename).toLowerCase());
        if (kind === 'image' && !isGalleryImage) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `The image gallery only accepts ${GALLERY_EXTENSIONS.join(', ')}. Use kind "attachment" for this file.`
          );
        }
        const resolvedKind: UploadKind = kind ?? (isGalleryImage ? 'image' : 'attachment');

        // Fail here rather than after the client has sent the whole file.
        await this.client.getPage(uploaded_to);

        const { token, expiresAt } = createUploadToken(
          { kind: resolvedKind, page: uploaded_to, filename, name: name ?? filename },
          this.config
        );
        const uploadUrl = `${publicUrl}${UPLOAD_ROUTE}/${token}`;
        this.logger.debug('Upload URL created', { type: resolvedKind, page_id: uploaded_to });
        return {
          upload_url: uploadUrl,
          method: 'PUT',
          kind: resolvedKind,
          expires_at: new Date(expiresAt).toISOString(),
          max_bytes: maxBytes,
          curl: `curl -sS --fail-with-body -T <local-file> '${uploadUrl}'`,
          note: `Single use. If the network blocks the request, the user has to allow ${new URL(publicUrl).host} for network access in their client.`,
        };
      },
    };
  }
}
