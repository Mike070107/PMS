import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsIn,
  IsOptional,
  IsObject,
  IsNumberString,
  IsString,
  ValidateNested,
  Max,
  MaxLength,
  Matches,
  Min,
  MinLength,
} from 'class-validator';
import type { AccessCardAgentKind } from '../../entities/access-card-agent.entity';

export class CreateAccessCardIssueDto {
  @Type(() => Number)
  @IsInt()
  houseId: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(6)
  quantity = 1;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  extraBuildingIds?: number[];

  @IsOptional()
  @IsString()
  @MaxLength(80)
  workstationId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  standardResourceId?: string;

  @IsString()
  @MaxLength(80)
  idempotencyKey: string;
}

export class EnrollAccessCardAgentDto {
  @IsOptional()
  @IsBoolean()
  oneTimePairing?: boolean;

  @IsIn(['issuer', 'access_gateway', 'legacy_sync', 'parking_gateway'])
  @IsString()
  @MaxLength(30)
  kind: AccessCardAgentKind;

  @IsString()
  @MaxLength(100)
  name: string;
}

export class AgentHeartbeatDto {
  @IsString()
  @MaxLength(30)
  version: string;

  @IsObject()
  capabilities: Record<string, boolean>;
}

export class AgentReportDto {
  // 计时只用于展示。缺失或异常时仍接收业务回执，白名单过滤在服务层完成。
  @IsOptional()
  cardTimingMs?: unknown;

  @IsOptional() @IsInt() @Min(1)
  reviewAttempt?:number;

  @IsOptional() @IsInt() @Min(1)
  reviewedIcNo?:number;

  @Type(() => Number)
  @IsInt()
  itemId: number;

  @IsIn(['success', 'access_db_written', 'retry', 'failed'])
  @IsString()
  @MaxLength(30)
  result: 'success' | 'access_db_written' | 'retry' | 'failed';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  icCardNo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  legacyPersonNo?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  legacyHouseSequence?: number;

  @IsOptional()
  @IsArray()
  controllerResults?: Array<Record<string, unknown>>;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  errorRef?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  errorMessage?: string;
}

export class CardPreflightDto {
  @Type(() => Number)
  @IsInt()
  itemId: number;

  @IsString()
  @MaxLength(40)
  icCardNo: string;
}

export class LegacyCardMatchDto {
  @Type(() => Number)
  @IsInt()
  personId: number;

  @IsString()
  @MaxLength(40)
  personNo: string;

  @IsString()
  @MaxLength(120)
  personName: string;

  @IsString()
  @MaxLength(40)
  icCardNo: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  issuedAt?: string;
}

export class LegacyCardCheckReportDto {
  @Type(() => Number)
  @IsInt()
  checkId: number;

  @IsIn(['success', 'retry', 'failed'])
  result: 'success' | 'retry' | 'failed';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => LegacyCardMatchDto)
  matches?: LegacyCardMatchDto[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  allocatedIcNo?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  errorMessage?: string;
}

export class LegacyHistoryEntryDto {
  @Type(() => Number)
  @IsInt()
  personId: number;

  @IsString()
  @MaxLength(40)
  personNo: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  sequence: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  icCardNo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  issuedAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  personName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cardInfoId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  personCreatedAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  lastSwipeAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  lastDevice?: string;
}

export class LegacyHistoryReportDto {
  @Type(() => Number)
  @IsInt()
  snapshotId: number;

  @IsIn(['success', 'retry', 'failed'])
  result: 'success' | 'retry' | 'failed';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => LegacyHistoryEntryDto)
  history?: LegacyHistoryEntryDto[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  issuedCount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  // C# 旧版失败报告会序列化未赋值的 int 为 0，此时没有可更新的序号。
  @Transform(({value,obj}) => value === 0 && ['retry','failed'].includes(obj.result) ? undefined : value)
  nextSequence?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  errorMessage?: string;
}

export class AccessPermissionEntryDto {
  @IsString()
  @MaxLength(20)
  wgCardNo: string;

  @IsIn(['mjsystem', 'iccard'])
  accessSystem: 'mjsystem' | 'iccard';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  buildingNo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  controller?: string;

  @IsString()
  @MaxLength(120)
  door: string;

  @IsIn(['MJ_MacPower', 't_d_Privilege'])
  sourceTable: 'MJ_MacPower' | 't_d_Privilege';
}

export class AccessPermissionReportDto {
  @Type(() => Number)
  @IsInt()
  snapshotId: number;

  @IsIn(['success', 'retry', 'failed'])
  result: 'success' | 'retry' | 'failed';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => AccessPermissionEntryDto)
  permissions?: AccessPermissionEntryDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  errorMessage?: string;
}

export class CreateAccessCardAuthorizationDto {
  @IsArray()
  @ArrayMaxSize(12)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  targetBuildingIds: number[];

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey: string;
}

export class CreateAccessCardControllerUploadDto {
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey: string;
}

export class CreateAccessDoorOperationDto {
  @Type(() => Number)
  @IsInt()
  buildingId: number;

  @IsIn(['controller_detect', 'remote_open', 'temporary_open'])
  operation: 'controller_detect' | 'remote_open' | 'temporary_open';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  durationSeconds?: number;

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey: string;
}

export class AccessCardAuthorizationReportDto {
  @Type(() => Number)
  @IsInt()
  taskId: number;

  @IsIn(['success', 'retry', 'failed'])
  result: 'success' | 'retry' | 'failed';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  controllerResults?: Array<Record<string, unknown>>;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  errorMessage?: string;
}

export class OpenAccessDoorDto {
  @Type(() => Number)
  @IsInt()
  communityId: number;

  /** 当前门禁路由下每栋楼只对应一个实体门/控制器，controllerId 即 PMS 楼栋 ID。 */
  @Type(() => Number)
  @IsInt()
  controllerId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(255)
  doorNo?: number;

  @IsIn(['remote_open', 'temporary_open'])
  operation: 'remote_open' | 'temporary_open';

  /** temporary_open 必填：1–60 分钟。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  minutes?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey: string;
}

export class CheckDoorOnlineDto {
  @Type(() => Number)
  @IsInt()
  communityId: number;

  /** 不传则检查该小区全部可探测控制器；当前 controllerId 即 PMS 楼栋 ID。 */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  controllerIds?: number[];
}

export class ApplyLegacyCardMdbDto {
  /** 可选；不传时按这张卡所属楼栋的门禁系统写入（iccard/mjsystem）。 */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2)
  @ArrayUnique()
  @IsIn(['iccard', 'mjsystem'], { each: true })
  systems?: Array<'iccard' | 'mjsystem'>;
}

export class GrantLegacyCardBoardsDto {
  /** 预留主板键；当前门禁路由以 buildingNos 为准，传了也只做校验。 */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsString({ each: true })
  boardKeys?: string[];

  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsString({ each: true })
  buildingNos: string[];

  @IsIn(['add', 'remove'])
  mode: 'add' | 'remove';
}

export class CreateAccessCardLifecycleDto {
  @IsIn(['extend', 'lost', 'unlost', 'cancel', 'replace', 'reissue'])
  operation: 'extend' | 'lost' | 'unlost' | 'cancel' | 'replace' | 'reissue';

  @IsString()
  @Matches(/^\d{8}$/)
  wgCardNo: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  endDate?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(24)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  targetBuildingIds?: number[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey: string;
}

export class CreateParkingQueryDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  term: string;
  @IsOptional()
  @IsIn(['parking1', 'parking2'])
  database?: 'parking1' | 'parking2';
}

export class CreateParkingMovementQueryDto {
  @IsString()
  @MaxLength(20)
  plate: string;

  @IsString()
  @MaxLength(10)
  startDate: string;

  @IsString()
  @MaxLength(10)
  endDate: string;
}

export class RenewDeliyunVehicleDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  vehicleId: string;

  @IsString()
  @MinLength(7)
  @MaxLength(20)
  plate: string;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  previousEndDate: string;

  @IsOptional()
  @IsBoolean()
  customEndDate?: boolean;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  endDate: string;

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey: string;
}

export class ChangeDeliyunPlateDto {
  @IsString() @MinLength(1) @MaxLength(100)
  vehicleId: string;
  @IsString() @MinLength(7) @MaxLength(20)
  plate: string;
  @IsString() @MinLength(7) @MaxLength(20)
  newPlate: string;
  @IsString() @MinLength(8) @MaxLength(100)
  idempotencyKey: string;
}

export class SetDeliyunCivilDefenseAuthorizationDto {
  @IsOptional()
  @IsString()
  @MaxLength(32)
  ownerPhone?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d+\/\d+\/\d+$/)
  ownerRoom?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  parkingSpace?: string | null;

  @IsString()
  @MinLength(7)
  @MaxLength(20)
  plate: string;

  @IsBoolean()
  authorized: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  vehicleId?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  beginDate?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  endDate?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  remark?: string | null;

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey: string;
}

export class CreateParkingFeeReportDto {
  @IsString()
  @MaxLength(10)
  startDate: string;

  @IsString()
  @MaxLength(10)
  endDate: string;
}

export class CreateParkingFeeDetailDto extends CreateParkingFeeReportDto {
  @IsOptional()
  @IsIn(['parking1', 'parking2'])
  database?: 'parking1' | 'parking2';

  @IsIn(['renewal', 'temporary', 'exit_due'])
  category: 'renewal' | 'temporary' | 'exit_due';

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page: number;
}

export class ParkingOwnerValuesDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  room?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  note?: string | null;
}

export class ParkingOwnerFieldHintsDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  phone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  room?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  note?: string | null;
}

export class CreateParkingOwnerUpdateDto {
  @IsIn(['parking1', 'parking2'])
  database: 'parking1' | 'parking2';

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  externalOwnerId: string;

  @IsString()
  @MinLength(1, { message: '住户资料更新必须携带当前车辆的车牌，请刷新页面后重试' })
  @MaxLength(100)
  plate: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  pmsUserId?: number | null;

  @IsString()
  @MinLength(8)
  @MaxLength(80)
  idempotencyKey: string;

  @ValidateNested()
  @Type(() => ParkingOwnerValuesDto)
  expected: ParkingOwnerValuesDto;

  @ValidateNested()
  @Type(() => ParkingOwnerValuesDto)
  values: ParkingOwnerValuesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ParkingOwnerFieldHintsDto)
  fieldHints?: ParkingOwnerFieldHintsDto;
}

export class ParkingOwnerUpdateReportDto {
  @Type(() => Number)
  @IsInt()
  taskId: number;

  @IsIn(['success', 'retry', 'failed'])
  result: 'success' | 'retry' | 'failed';

  @IsOptional()
  @ValidateNested()
  @Type(() => ParkingOwnerValuesDto)
  values?: ParkingOwnerValuesDto;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  errorMessage?: string;
}

export class CreateParkingOperationDto {
  @IsIn(['parking1', 'parking2'])
  database: 'parking1' | 'parking2';

  @IsIn(['add_vehicle', 'renew_vehicle', 'change_plate', 'rebind_owner', 'update_garages', 'update_vehicle_type', 'download_vehicle', 'sync_vehicle_info', 'delete_vehicle'])
  kind: 'add_vehicle' | 'renew_vehicle' | 'change_plate' | 'rebind_owner' | 'update_garages' | 'update_vehicle_type' | 'download_vehicle' | 'sync_vehicle_info' | 'delete_vehicle';

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sourceRecordId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  pmsUserId?: number | null;

  @IsObject()
  payload: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  expected?: Record<string, unknown>;
}

export class ParkingOperationReportDto {
  @Type(() => Number)
  @IsInt()
  taskId: number;

  @IsIn(['success', 'retry', 'failed'])
  result: 'success' | 'retry' | 'failed';

  @IsOptional()
  @IsObject()
  values?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  errorMessage?: string;
}

export class CreateParkingProofUploadDto {
  @IsString()
  @MinLength(5)
  @MaxLength(20)
  plate: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  ownerId?: string;
}

export class ReviewParkingProofDto {
  @IsIn(['approved', 'rejected'])
  decision: 'approved' | 'rejected';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class ParkingRatesDto {
  @IsObject()
  rates: Record<string, Record<string, number>>;
}

export class ParkingQueryRowDto {
  @IsString()
  @MaxLength(80)
  database: string;

  @IsObject()
  fields: Record<string, string | number | boolean | null>;
}

export class ParkingQueryReportDto {
  @Type(() => Number)
  @IsInt()
  queryId: number;

  @IsIn(['success', 'retry', 'failed'])
  result: 'success' | 'retry' | 'failed';

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3000)
  @ValidateNested({ each: true })
  @Type(() => ParkingQueryRowDto)
  rows?: ParkingQueryRowDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  errorMessage?: string;
}

export class ParkingHistoryQueryDto {
  @IsOptional()
  @IsNumberString()
  pmsUserId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  database?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  externalOwnerId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sourceRecordId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  plate?: string;
}
