/**
 * Public API of the `fanfic` context. Fics shared as AO3 links: link parsing, FanFicFare download, failure policy and the request/retry pipeline.
 * Code outside `src/fanfic/` imports only from here.
 */
export { DownloadLaunchError, downloadEpub, FANFICFARE_BIN } from "./downloader.js";
export {
  type Ao3FailureKind,
  ao3FailureOf,
  classifyAo3Failure,
  isStoryGone,
} from "./failure.js";
export { fetchFicMeta, type MetaCheckOptions, type MetaResult } from "./meta-check.js";
export { type FicMeta, type FicStatus, parseFicMeta } from "./fic-meta.js";
export { messages } from "./messages.js";
export {
  createPipeline,
  type DeliveryAction,
  type FicRef,
  type MetaCheck,
  type Pipeline,
  type PipelineDeps,
  type Send,
  type UpdateDelivery,
  type UpdateRequest,
} from "./pipeline.js";
