/**
 * @synqroy/ai: provider interface and normalised types. Adapters live in the backend.
 */

/** Package identifier, used by smoke tests and diagnostics. */
export const PACKAGE_NAME = '@synqroy/ai';

export {
  ChatMessageSchema,
  ProviderError,
  ToolCallSchema,
  ToolDefSchema,
  type AiProvider,
  type ChatEvent,
  type ChatMessage,
  type ChatRequest,
  type ProviderErrorKind,
  type ToolCall,
  type ToolDef,
} from './types.js';
export {
  TOOL_DEFS,
  WRITE_TOOLS,
  parseToolCall,
  parseWrite,
  type ReadTool,
  type ToolName,
  type ToolRequest,
  type WriteRequest,
  type WriteTool,
} from './tools.js';
export { CAPTURE_PROMPT, CAPTURE_PROMPT_VERSION, MAIL_PROMPT, captureMessage } from './capture.js';
export { bulkWarning, needsConfirmation, type Strictness } from './policy.js';
export { ASSISTANT_PROMPT, ASSISTANT_PROMPT_VERSION } from './prompt.js';
export {
  TURN_LIMITS,
  runTurn,
  trimHistory,
  type TurnDeps,
  type TurnLimits,
  type TurnResult,
} from './loop.js';
