export { OpBuilder, diffDirectory, diffFields, diffItem, type OpContext } from './builder.js';
export { stableEquals } from './equal.js';
export { invert, invertBody } from './invert.js';
export { LOCKED_FIELDS, isProvided, lockViolation } from './lock.js';
export { applyFieldPatch, reduce, reduceAll, type OpError } from './reduce.js';
export {
  PATCHABLE_DIRECTORY_FIELDS,
  PATCHABLE_ITEM_FIELDS,
  emptyState,
  exceptionKey,
  overlayKey,
  extDataKey,
  splitExtDataKey,
  trackerLinkKey,
  type CascadePayload,
  type DirectoryField,
  type DirectoryFields,
  type EntityRef,
  type EntityType,
  type FieldPatch,
  type ItemField,
  type ItemFields,
  type OpMeta,
  type Operation,
  type OperationBody,
  type OperationKind,
  type OpsState,
  type Removal,
  type Upsert,
} from './types.js';
export {
  planUndo,
  planUninstall,
  type UndoConflict,
  type UndoPlan,
  type UninstallChoice,
} from './undo.js';
