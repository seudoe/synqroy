/** What the capture windows may say to the main process. Anything else is ignored. */
import { z } from 'zod';

const fraction = z.number().min(0).max(1);
const Box = z.object({ x: fraction, y: fraction, width: fraction, height: fraction });
const instruction = z.string().max(500).optional();

export const OverlayResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cancel') }),
  z.object({
    kind: z.literal('send'),
    area: Box,
    redactions: z.array(Box).max(50),
    instruction,
    audio: z.string().min(1).max(3_000_000).optional(),
    spoken: z.string().max(2000).optional(),
  }),
]);

const id = z.string().max(100);
const section = id;
const row = id;

export const CardCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['add', 'skip', 'undo']), section, row }),
  z.object({ kind: z.enum(['addAll', 'skipAll', 'dismiss']), section }),
  z.object({ kind: z.literal('title'), section, row, value: z.string().max(500) }),
  z.object({
    kind: z.literal('priority'),
    section,
    row,
    value: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  }),
  z.object({ kind: z.literal('folder'), section, row, value: id.nullable() }),
  z.object({
    kind: z.literal('action'),
    section,
    action: z.enum(['retry', 'signIn', 'keep', 'recapture', 'instruct']),
    instruction,
  }),
  z.object({ kind: z.literal('close'), confirmed: z.boolean().optional() }),
]);
