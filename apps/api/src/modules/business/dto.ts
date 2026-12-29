import {
  IsArray,
  IsDateString,
  Matches,
  IsBoolean,
  ArrayMaxSize,
  ValidateNested,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  BusinessBillingUnit,
  BusinessServiceType,
} from '../../common/enums';

export class BusinessRuleQueryDto {
  @IsOptional()
  @IsString()
  serviceType?: BusinessServiceType;
}

export class UpsertBusinessRuleDto {
  @IsString()
  serviceType: BusinessServiceType;

  @IsString()
  @MaxLength(80)
  name: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number | null;

  @IsString()
  billingUnit: BusinessBillingUnit;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  unitPriceCents: number;

  @IsOptional()
  config?: Record<string, unknown>;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class BusinessSearchDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  q?: string;

  @IsOptional()
  @IsString()
  serviceType?: BusinessServiceType;
}

export class EstimateBusinessDto {
  @IsString()
  serviceType: BusinessServiceType;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  collectionDate?: string;

  /** 新办车牌：收银台扫码登记单；车牌可以还没填（先收款，挂「待业主资料」） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  intakeId?: number;

  @Type(() => Number)
  @IsInt()
  ruleId: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  houseId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  ownerId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  vehicleId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  plateNo?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  months?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  quantity?: number;

  @IsOptional()
  @IsString()
  startDate?: string;

  @IsOptional()
  @IsString()
  endDate?: string;

  /** 非标准续期（自定开始/结束日期）的实收金额（分）；填了就要物业经理审核后才执行 */
  @IsOptional()
  @Transform(({ value }) => typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN)
  @IsInt()
  @Min(0)
  manualAmountCents?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  customReason?: string;

  /** 续期：这辆车当前的到期日（多套系统取最晚的），未到期时接着它往后续 */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  currentEndDate?: string;
}

/** 收银时这辆车要一起续期的停车系统（旧库记录 / 德立云停车场） */
export class ParkingSystemRefDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  queryId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  targetKey?: string;

  @IsIn(['local', 'deliyun'])
  kind: 'local' | 'deliyun';

  @IsOptional()
  @IsIn(['parking1', 'parking2'])
  database?: 'parking1' | 'parking2';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  sourceRecordId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  previousEndDate?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  park?: string;

  @IsString()
  @MaxLength(40)
  label: string;
}

export class ReviewDecisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

export class HouseholdParkingQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  plates?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  houseId: number;
}

export class CompleteBusinessDto extends EstimateBusinessDto {
  @IsOptional() @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  hmpayId?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  duplicateCheckQueryId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  workstationId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  standardResourceId?: string;

  @IsOptional()
  @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  cardPaymentKey?: string;

  @IsOptional()
  @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  parkingPaymentKey?: string;

  @IsOptional()
  @IsBoolean()
  free?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  shopBuildingId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  mainSpaceNo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  civilSpaceNo?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  expectedAmountCents?: number;

  @IsOptional()
  @IsString()
  @IsIn(['cash', 'wechat', 'alipay', 'bank', 'other'])
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  remark?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @ValidateNested({ each: true })
  @Type(() => ParkingSystemRefDto)
  parkingSystems?: ParkingSystemRefDto[];

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  legacyStartDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  confirmedVehicleClass?: string;


}
