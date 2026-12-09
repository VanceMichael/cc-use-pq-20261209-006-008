/**
 * 目录复核的统一门面：既导出二进制目录格式/定点读取器，也导出会话核验与
 * CLI 同源的高层加载函数，便于工具与测试以 `desk/catalog.js` 单一入口使用。
 */
export * from '../bundle/catalog.js';
export {
  CatalogReviewSession,
  inspectPacketBytes,
  verificationFromReport,
  codeToFailure,
  type Inspection,
  type VerifyCode,
  type VerifyStatus,
  type FixtureVerification,
  type GroupVerification,
  type DailyVerification,
  type FixtureReview,
  type BindingDiagnostic,
} from './catalog-review.js';
export { fetchSingleMatch, fetchReportSource, fetchVerification, sourceKind } from './source.js';
export { catalogManifest } from './provenance.js';
