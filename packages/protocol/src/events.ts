/** Host → extension events (prompt 05 §6.4). */
import { z } from 'zod';

export const EVENTS = {
  'items.changed': z
    .object({ cursor: z.number(), items: z.array(z.unknown()), removed: z.array(z.string()) })
    .strict(),
  'permissions.changed': z
    .object({ capabilities: z.array(z.string()), aclVersion: z.number() })
    .strict(),
  'settings.changed': z.object({ key: z.string(), value: z.unknown() }).strict(),
  /** What the extension saved with `storage.synced` changed on another device, or came with a sign-in. */
  'storage.changed': z.object({ scope: z.literal('synced') }).strict(),
  activate: z
    .object({
      reason: z.string(),
      extension: z
        .object({
          id: z.string(),
          version: z.string(),
          mode: z.enum(['production', 'development']),
          apiVersion: z.string(),
        })
        .strict()
        .optional(),
      mount: z.object({ directoryId: z.string() }).strict().nullable().optional(),
      previousVersion: z.string().optional(),
      command: z.string().optional(),
      jobId: z.string().optional(),
    })
    .strict(),
  deactivate: z.object({ reason: z.string() }).strict(),
  'command.run': z.object({ id: z.string(), args: z.array(z.unknown()) }).strict(),
  'job.run': z.object({ id: z.string() }).strict(),
  'lifecycle.suspend': z.object({}).strict(),
  'lifecycle.resume': z.object({}).strict(),
  'view.message': z.object({ viewId: z.string(), message: z.unknown() }).strict(),
  'theme.changed': z.object({ tokens: z.record(z.string(), z.string()) }).strict(),
} as const;
export type EventName = keyof typeof EVENTS;
export function isEventName(name: string): name is EventName {
  return Object.hasOwn(EVENTS, name);
}
