import { z } from 'zod/v4';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';

/**
 * Labels and documents as files. Shipmondo answers them as base64 inside JSON; this server gives each as an MCP
 * embedded resource (a file the client can save, print or attach), and the answer's data only names the files. The
 * base64 is never put in the text, where it would only cost the AI's context.
 */

/** An MCP embedded resource: one file. */
export interface FileBlock {
  type: 'resource';
  resource: { uri: string; mimeType: string; blob: string };
}

/** What a file tool's handler returns: the files, kept apart from the data until the result is built. */
export interface FileAnswer {
  files: Array<{ uri: string; name: string; mimeType: string; blob: string }>;
}

export const fileOutputShape = {
  files: z
    .array(
      z.strictObject({
        name: z.string(),
        mimeType: z.string(),
        sizeBytes: z.number().describe('Size of the file in bytes.'),
        uri: z.string().describe('The file, attached to this answer as a resource with this address.'),
      }),
    )
    .describe('The files, attached to this answer; save, print or send them on from there.'),
};

const MIME: Readonly<Record<string, { mimeType: string; extension: string }>> = {
  pdf: { mimeType: 'application/pdf', extension: 'pdf' },
  png: { mimeType: 'image/png', extension: 'png' },
  zpl: { mimeType: 'application/zpl', extension: 'zpl' },
};

/** Base64 as Shipmondo sends it, without whitespace; null when it is not base64. */
function base64(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, '');
  return clean.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(clean) ? clean : null;
}

const sizeOf = (blob: string) => Math.floor((blob.length * 3) / 4) - (blob.endsWith('==') ? 2 : blob.endsWith('=') ? 1 : 0);

/** Split a file answer into the data (the files named) and the resource blocks; null for any other answer. */
export function splitFiles(data: unknown): { data: { files: Array<{ name: string; mimeType: string; sizeBytes: number; uri: string }> }; blocks: FileBlock[] } | null {
  const files = (data as Partial<FileAnswer> | null)?.files;
  if (!Array.isArray(files)) return null;
  return {
    data: { files: files.map(f => ({ name: f.name, mimeType: f.mimeType, sizeBytes: sizeOf(f.blob), uri: f.uri })) },
    blocks: files.map(f => ({ type: 'resource', resource: { uri: f.uri, mimeType: f.mimeType, blob: f.blob } })),
  };
}

/** The labels of one shipment, one file each. */
export async function shipmentLabels(client: UpstreamClient, input: { shipmentId: string; labelFormat?: string }): Promise<FileAnswer> {
  const id = encodePathParam(input.shipmentId, 'shipmentId');
  const answer = await client.get<unknown>(`/shipments/${id}/labels`, { label_format: input.labelFormat });
  const rows = Array.isArray(answer) ? answer : [answer];
  const files: FileAnswer['files'] = [];
  rows.forEach((row, index) => {
    const r = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>;
    const blob = base64(r.base64);
    const kind = MIME[typeof r.file_format === 'string' ? r.file_format : 'pdf'] ?? MIME.pdf!;
    if (!blob) return;
    const name = `label-${id}-${index + 1}.${kind.extension}`;
    files.push({ uri: `shipmondo://shipments/${id}/labels/${name}`, name, mimeType: kind.mimeType, blob });
  });
  return { files };
}

/** A carrier's end of day list as one PDF. */
export async function endOfDayList(client: UpstreamClient, input: { carrierCode: string; from: string; to: string }): Promise<FileAnswer> {
  const answer = (await client.get<unknown>('/documents/end_of_day', { carrier_code: input.carrierCode, from_time: input.from, to_time: input.to })) as Record<
    string,
    unknown
  > | null;
  const blob = base64(answer?.base64);
  if (!blob) return { files: [] };
  const day = input.from.slice(0, 10);
  const name = `end-of-day-${input.carrierCode}-${day}.pdf`;
  return { files: [{ uri: `shipmondo://documents/end_of_day/${name}`, name, mimeType: 'application/pdf', blob }] };
}
