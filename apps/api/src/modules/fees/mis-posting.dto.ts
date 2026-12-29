import {IsOptional,ArrayMaxSize,ArrayMinSize,ArrayUnique,Equals,IsArray,IsIn,IsInt,IsUUID,Matches,Max,Min} from 'class-validator';
/** Deliberately no tenant, MIS owner, collector or external method id in the browser contract. */
export class CheckMisPostingDto{
 @IsInt() @Min(1) @Max(2147483647) houseId:number;
 @IsArray() @ArrayMinSize(1) @ArrayMaxSize(120) @ArrayUnique() @Matches(/^[1-9]\d{0,17}$/,{each:true}) billIds:string[];
 @IsInt() @Min(0) @Max(2147483647) amountCents:number;
 @IsIn(['cash','wechat','alipay','bank','card','other']) paymentMethod:string;
}
export class CreateMisPostingDto extends CheckMisPostingDto{
 @IsOptional() @IsUUID() hmpayId?:string;
 @IsOptional() @Matches(/^[a-f0-9]{64}$/) renewalKey?:string;
 @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) renewalEndDate?:string;
 @Equals(true) confirmed:boolean;
 @IsUUID() idempotencyKey:string;
}

export class SettleParkingDto {
 @IsInt() @Min(1) @Max(2147483647) houseId:number;
 @IsArray() @ArrayMinSize(1) @ArrayMaxSize(60) @ArrayUnique() @Matches(/^[1-9]\d{0,17}$/,{each:true}) billIds:string[];
 @IsInt() @Min(1) @Max(2147483647) amountCents:number;
 @IsInt() @Min(1) @Max(2147483647) original:number;
 @Matches(/^[1-9]\d{0,17}$/) requestId:string;
 @Equals(true) confirmed:boolean;
}
