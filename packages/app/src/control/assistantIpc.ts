import type { ErrorCode } from '@synqroy/core';
import type { AssistantSettings } from '../ipc/assistant.js';
import type { IpcResult } from '../ipc/define.js';
import type { SpeechLink } from '../ipc/speech.js';
import type { AssistantController } from './assistant.js';

interface Params {
  readonly id: string;
  readonly audio: string;
  readonly mime: string;
  readonly live?: boolean;
  readonly prepare?: boolean;
  readonly pcm?: string;
  readonly keep?: boolean;
  readonly threadId: string | null;
  readonly text: string;
  readonly context?: { itemId: string; label: string };
  readonly proposalId: string;
  readonly action: 'apply' | 'discard' | 'undo' | 'delete' | 'rename' | 'pin' | 'unpin' | 'clear';
  readonly confirmed?: boolean;
  readonly title?: string;
  readonly patch: Partial<AssistantSettings> & { acceptNotice?: boolean };
}

export async function handleAssistantIpc(
  assistant: AssistantController,
  data: (op: string, args: Record<string, unknown>) => Promise<IpcResult<unknown>>,
  zone: () => string,
  channel: string,
  raw: unknown,
  speech?: SpeechLink,
): Promise<IpcResult<unknown>> {
  const p = raw as Params & Record<string, unknown>;
  const value = (v: unknown): IpcResult<unknown> => ({ ok: true, value: v ?? {} });
  try {
    switch (channel) {
      case 'assistant.state':
        return value(await assistant.state());
      case 'assistant.thread':
        return value(await assistant.thread(p.id));
      case 'assistant.send': {
        const { threadId } = await assistant.send(p);
        return value({ threadId });
      }
      case 'assistant.stop':
        assistant.stop();
        return value({});
      case 'assistant.decide':
        await assistant.decide(
          p.threadId ?? '',
          p.proposalId,
          p.action as 'apply' | 'discard' | 'undo',
          p.confirmed,
        );
        return value({});
      case 'assistant.transcribe':
        return value(await assistant.transcribe(p.audio, p.mime, p.live));
      case 'assistant.speechStatus':
        return value(await (speech?.status(p.prepare === true) ?? { state: 'unsupported' }));
      case 'assistant.speechOpen':
        return value({ id: (await speech?.open()) ?? null });
      case 'assistant.speechFeed':
        return value({ text: (await speech?.feed(p.id, p.pcm ?? '')) ?? '' });
      case 'assistant.speechClose':
        return value({ text: (await speech?.close(p.id, p.keep === true)) ?? '' });
      case 'assistant.manage':
        if ((p.action as string) === 'sync') {
          await assistant.refresh();
          return value({});
        }
        await assistant.manage(
          p.action as 'delete' | 'rename' | 'pin' | 'unpin' | 'clear',
          p.id,
          p.title,
        );
        return value({});
      case 'assistant.settings':
        await assistant.settings(p.patch);
        return value({});
      case 'assistant.access': {
        if (typeof p.directoryId === 'string') {
          await data('setAccess', { directoryId: p.directoryId, level: p.level });
        }
        if (p.capabilities !== undefined) {
          await data('setCapabilities', { capabilities: p.capabilities });
        }
        return await data('access', {});
      }
      case 'assistant.insights': {
        if (p.dismiss !== undefined) {
          await data('dismiss', p.dismiss as Record<string, unknown>);
        }
        const { settings } = await assistant.state();
        return await data('insights', { zone: zone(), disabled: settings.insightsOff });
      }
      default:
        return { ok: false, error: { code: 'IPC_FORBIDDEN', message: 'Unknown request.' } };
    }
  } catch (e) {
    return {
      ok: false,
      error: {
        // The assistant adds codes of its own (BUSY, NOTICE, OFFLINE); the renderer shows the text.
        code: ((e as { code?: string }).code ?? 'INTERNAL') as ErrorCode,
        message: e instanceof Error ? e.message : 'Something went wrong.',
      },
    };
  }
}
