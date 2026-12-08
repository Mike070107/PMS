import { MisCollectionPromise, MisCollectionHold, MisCollectionEvent, MisCollectionPrint } from './mis-collection-followup.entity';
import { Tenant } from './tenant.entity';
import { Community } from './community.entity';
import { Building } from './building.entity';
import { Unit } from './unit.entity';
import { CommunitySpot } from './community-spot.entity';
import { House } from './house.entity';
import { QrCode } from './qr-code.entity';
import { User } from './user.entity';
import { OwnerPropertyLink, OwnerPhoneActivity, OwnerPhoneEvent } from './owner-property.entity';
import { StaffProfile } from './staff-profile.entity';
import { StaffAssignment } from './staff-assignment.entity';
import { UserAudit } from './user-audit.entity';
import { UserReportCommunity } from './user-report-community.entity';
import { RepairRequest } from './repair-request.entity';
import { WorkOrder } from './work-order.entity';
import { WorkOrderLog } from './work-order-log.entity';
import { WorkOrderMaterial } from './work-order-material.entity';
import { WorkOrderMaterialDraft, StockReservation } from './work-order-material-draft.entity';
import { Review } from './review.entity';
import { Material } from './material.entity';
import { Warehouse } from './warehouse.entity';
import { WarehouseLocation } from './warehouse-location.entity';
import { Stock } from './stock.entity';
import { StockLot } from './stock-lot.entity';
import { StockMovement } from './stock-movement.entity';
import { TransferOrder } from './transfer-order.entity';
import { Supplier } from './supplier.entity';
import { SupplierMaterial } from './supplier-material.entity';
import { PurchaseRequest } from './purchase-request.entity';
import { PurchaseOrder } from './purchase-order.entity';
import { GoodsReceipt } from './goods-receipt.entity';
import { WorkOrderMaterialAllocation } from './work-order-material-allocation.entity';
import { WorkOrderCompletionBatch } from './work-order-completion-batch.entity';
import { DictItem } from './dict-item.entity';
import { TenantConfig } from './tenant-config.entity';
import { Notification } from './notification.entity';
import { SubscriptionGrant } from './subscription-grant.entity';
import { BusinessRule } from './business-rule.entity';
import { ParkingVehicle } from './parking-vehicle.entity';
import { ParkingSpace } from './parking-space.entity';
import { ParkingQuery } from './parking-query.entity';
import { ParkingOwnerUpdate } from './parking-owner-update.entity';
import { ParkingProofUpload } from './parking-proof-upload.entity';
import { FamilyCar } from './family-car.entity';
import { ParkingHistory } from './parking-history.entity';
import { ParkingRecordSnapshot } from './parking-record-snapshot.entity';
import { ParkingOperation } from './parking-operation.entity';
import { AccessCard } from './access-card.entity';
import { AccessCardAgent } from './access-card-agent.entity';
import { LocalIntegration, LocalIntegrationTask } from './local-integration.entity';
import { AccessCardIssueBatch } from './access-card-issue-batch.entity';
import { AccessCardIssueEvent } from './access-card-issue-event.entity';
import { AccessCardIssueItem } from './access-card-issue-item.entity';
import { AccessCardLegacySnapshot } from './access-card-legacy-snapshot.entity';
import { AccessCardLegacyCardCheck } from './access-card-legacy-card-check.entity';
import { AccessCardAuthorization } from './access-card-authorization.entity';
import { BusinessTransaction } from './business-transaction.entity';
import { VehicleIntake } from './vehicle-intake.entity';
import { ParkingPlateTag } from './parking-plate-tag.entity';
import { BusinessLog } from './business-log.entity';
import { RepairTypeRule } from './repair-type-rule.entity';
import { RepairTypeCorrection } from './repair-type-correction.entity';
import { AiExtractSample } from './ai-extract-sample.entity';
import { AiAssistFeedback } from './ai-assist-feedback.entity';
import { AiUsageLog } from './ai-usage-log.entity';
import { AiResultCache } from './ai-result-cache.entity';
import { RepairFeeRule } from './repair-fee-rule.entity';
import { WebLoginTicket } from './web-login-ticket.entity';
import { OidcAuthorizationCode } from './oidc-authorization-code.entity';
import { ExternalAccessApp } from './external-access-app.entity';
import { LanGatewayAgent } from './lan-gateway-agent.entity';
import { FeeStandard } from './fee-standard.entity';
import { FeeBill } from './fee-bill.entity';
import { MisCollectionBatch } from './mis-collection-batch.entity';
import { MisCollectionSms } from './mis-collection-sms.entity';
import { MaintenanceOrder } from './maintenance-order.entity';
import { MaintenanceSignSession } from './maintenance-sign-session.entity';
import { QuotaItem } from './quota-item.entity';
import { ManagementOffice } from './management-office.entity';
import { Role } from './role.entity';
import { RoleTemplate } from './role-template.entity';
import { RoleTemplatePermission } from './role-template-permission.entity';
import { RolePermission } from './role-permission.entity';
import { RoleScope } from './role-scope.entity';
import { RoleWarehouse } from './role-warehouse.entity';
import { UserRoleAssignment } from './user-role.entity';
import { PlatformLog } from './platform-log.entity';
import { PatrolGroup, PatrolPlan, PatrolTask, PatrolRun } from './patrol.entity';
import { StocktakeTask } from './stocktake-task.entity';
import { StocktakeItem } from './stocktake-item.entity';
import { SystemLog } from './system-log.entity';
import { PageView } from './page-view.entity';
import { LoginAttempt } from './login-attempt.entity';
import { RequestMetric } from './request-metric.entity';
import { UserFeedback } from './user-feedback.entity';
import { RepairExperienceNote } from './repair-experience-note.entity';
import { RepairExperienceFavorite } from './repair-experience-favorite.entity';
import { Meter } from './meter.entity';
import { MeterReading } from './meter-reading.entity';
import { MeterCharge } from './meter-charge.entity';
import { MeterOcrSample } from './meter-ocr-sample.entity';

export const entities = [
  PatrolGroup, PatrolPlan, PatrolTask, PatrolRun,
  OwnerPropertyLink, OwnerPhoneActivity, OwnerPhoneEvent,
  Tenant,
  ManagementOffice,
  Role,
  RoleTemplate,
  RoleTemplatePermission,
  RolePermission,
  RoleScope,
  RoleWarehouse,
  UserRoleAssignment,
  PlatformLog,
  StocktakeTask,
  StocktakeItem,
  SystemLog,
  PageView,
  LoginAttempt,
  RequestMetric,
  UserFeedback,
  RepairExperienceNote,
  RepairExperienceFavorite,
  Meter,
  MeterReading,
  MeterCharge,
  MeterOcrSample,
  Community,
  Building,
  Unit,
  CommunitySpot,
  House,
  QrCode,
  User,
  StaffProfile,
  StaffAssignment,
  UserAudit,
  UserReportCommunity,
  RepairRequest,
  WorkOrder,
  WorkOrderLog,
  WorkOrderMaterial,
  WorkOrderMaterialDraft,
  StockReservation,
  Review,
  Material,
  Warehouse,
  WarehouseLocation,
  Stock,
  StockLot,
  StockMovement,
  TransferOrder,
  Supplier,
  SupplierMaterial,
  PurchaseRequest,
  PurchaseOrder,
  GoodsReceipt,
  WorkOrderMaterialAllocation,
  WorkOrderCompletionBatch,
  DictItem,
  TenantConfig,
  Notification,
  SubscriptionGrant,
  BusinessRule,
  ParkingVehicle,
  ParkingSpace,
  ParkingQuery,
  ParkingOwnerUpdate,
  ParkingProofUpload,
  FamilyCar,
  ParkingHistory,
  ParkingRecordSnapshot,
  ParkingOperation,
  AccessCard,
  AccessCardAgent,
  LocalIntegration,
  LocalIntegrationTask,
  AccessCardIssueBatch,
  AccessCardIssueEvent,
  AccessCardIssueItem,
  AccessCardLegacySnapshot,
  AccessCardLegacyCardCheck,
  AccessCardAuthorization,
  BusinessTransaction,
  VehicleIntake,
  ParkingPlateTag,
  BusinessLog,
  RepairTypeRule,
  RepairTypeCorrection,
  AiExtractSample,
  AiAssistFeedback,
  AiUsageLog,
  AiResultCache,
  RepairFeeRule,
  WebLoginTicket,
  OidcAuthorizationCode,
  ExternalAccessApp,
  LanGatewayAgent,
  FeeStandard,
  FeeBill,
  MisCollectionBatch, MisCollectionPromise, MisCollectionHold, MisCollectionEvent, MisCollectionPrint,
  MisCollectionSms,
  MaintenanceOrder,
  MaintenanceSignSession,
  QuotaItem,
];

export {
  OwnerPropertyLink, OwnerPhoneActivity, OwnerPhoneEvent,
  Tenant,
  ManagementOffice,
  Role,
  RoleTemplate,
  RoleTemplatePermission,
  RolePermission,
  RoleScope,
  RoleWarehouse,
  UserRoleAssignment,
  PlatformLog,
  StocktakeTask,
  StocktakeItem,
  SystemLog,
  PageView,
  LoginAttempt,
  RequestMetric,
  UserFeedback,
  RepairExperienceNote,
  RepairExperienceFavorite,
  Meter,
  MeterReading,
  MeterCharge,
  MeterOcrSample,
  Community,
  Building,
  Unit,
  CommunitySpot,
  House,
  QrCode,
  User,
  StaffProfile,
  StaffAssignment,
  UserAudit,
  UserReportCommunity,
  RepairRequest,
  WorkOrder,
  WorkOrderLog,
  WorkOrderMaterial,
  Review,
  Material,
  Warehouse,
  WarehouseLocation,
  Stock,
  StockLot,
  StockMovement,
  TransferOrder,
  Supplier,
  SupplierMaterial,
  PurchaseRequest,
  PurchaseOrder,
  GoodsReceipt,
  WorkOrderMaterialAllocation,
  WorkOrderCompletionBatch,
  DictItem,
  TenantConfig,
  Notification,
  SubscriptionGrant,
  BusinessRule,
  ParkingVehicle,
  ParkingSpace,
  ParkingQuery,
  ParkingOwnerUpdate,
  ParkingProofUpload,
  FamilyCar,
  ParkingHistory,
  ParkingRecordSnapshot,
  ParkingOperation,
  AccessCard,
  AccessCardAgent,
  LocalIntegration,
  LocalIntegrationTask,
  AccessCardIssueBatch,
  AccessCardIssueEvent,
  AccessCardIssueItem,
  AccessCardLegacySnapshot,
  AccessCardLegacyCardCheck,
  AccessCardAuthorization,
  BusinessTransaction,
  VehicleIntake,
  ParkingPlateTag,
  BusinessLog,
  RepairTypeRule,
  RepairTypeCorrection,
  AiExtractSample,
  AiAssistFeedback,
  AiUsageLog,
  AiResultCache,
  RepairFeeRule,
  WebLoginTicket,
  OidcAuthorizationCode,
  ExternalAccessApp,
  LanGatewayAgent,
  FeeStandard,
  FeeBill,
  MisCollectionBatch, MisCollectionPromise, MisCollectionHold, MisCollectionEvent, MisCollectionPrint,
  MisCollectionSms,
  MaintenanceOrder,
  MaintenanceSignSession,
  QuotaItem,
};

export type { WorkOrderSnapshot } from './work-order-log.entity';
export type { VehicleIntakeFile, VehicleIntakeKind, VehicleIntakeLog, VehicleIntakeStatus } from './vehicle-intake.entity';
export type { CompletionBatchStatus } from './work-order-completion-batch.entity';
export type {
  WorkOrderMaterialStatus,
  WorkOrderMaterialSource,
} from './work-order-material.entity';
export type { SuggestionScope } from './management-office.entity';
export type { StocktakeStatus } from './stocktake-task.entity';
export type { FamilyCarStatus, FamilyCarMode, FamilyCarFile, FamilyCarLogEntry } from './family-car.entity';
export type { MeterType, MeterStatus } from './meter.entity';
export type {
  MeterReadingSource,
  MeterReadingStatus,
  MeterOcrStatus,
  MeterReadingAnomaly,
  MeterOcrResult,
} from './meter-reading.entity';
export type { MeterChargeStatus } from './meter-charge.entity';
export type { MeterOcrSampleStatus } from './meter-ocr-sample.entity';
