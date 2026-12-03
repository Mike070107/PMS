export * from './request';
export * from './envelope';
export * as auth from './endpoints/auth';
export * as ai from './endpoints/ai';
export * as repairs from './endpoints/repairs';
export * as purchases from './endpoints/purchases';
export * as approvals from './endpoints/approvals';
export * as qr from './endpoints/qr';
export * as upload from './endpoints/upload';
export * as address from './endpoints/address';
export * as inventory from './endpoints/inventory';
/** 材料入库的语音填表（只填表不落库）。和 endpoints/ai.ts 分开：那是工单权限，这是库存权限 */
export * as materialAi from './endpoints/material-ai';
export type { MaterialProfileDraft, ReceiptMaterialSuggestion } from './endpoints/material-ai';
export * as stocktakes from './endpoints/stocktakes';
export * as maintenance from './endpoints/maintenance';
export type { MaintenanceSignLink, MaintenanceSignSession } from './endpoints/maintenance';
export * as notifications from './endpoints/notifications';
export * as observability from './endpoints/observability';
export type { FeedbackType, FeedbackStatus, UserFeedbackReq } from './endpoints/observability';
export * as feedback from './endpoints/feedback';
export * as repairExperiences from './endpoints/repair-experiences';
export * as accessCardIssuance from './endpoints/access-card-issuance';
export * as localIntegrations from './endpoints/local-integrations';
export * as apartmentCashier from './endpoints/apartment-cashier';
export * as familyCars from './endpoints/family-cars';
export { meters, METER_READING_STATUS_LABELS } from './endpoints/meters';
export type {
  MeterRow,
  MeterReadingRow,
  MeterChargeRow,
  MeterDetailResp,
  MeterOcrResp,
  MeterSummaryResp,
  MeterInput,
  ReadingInput,
  ReadingResult,
  ReadingListResp,
  ChargeListResp,
  MeterType,
  MeterStatus,
  ReadingStatus,
  ChargeStatus,
  OcrSampleRow,
  OcrSampleListResp,
  OcrSampleStatus,
} from './endpoints/meters';
export type {
  AccessCardHistoryRow,
  AccessCardRecentRecord,
  LegacyRecentCardQuery,
  AccessCardHouseContext,
  AccessCardIssueBatch,
  AccessCardIssueItem,
  AccessCardIssueEvent,
  AccessCardPendingIssue,
  AccessCardAuthorization,
  AccessCardPermissionResult,
  AccessCardReadiness,
  ParkingQueryRow,
  ParkingHistoryEntry,
  ParkingHistoryResponse,
} from './endpoints/access-card-issuance';
