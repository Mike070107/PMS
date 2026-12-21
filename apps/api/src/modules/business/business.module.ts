import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  AccessCard,
  BusinessLog,
  BusinessRule,
  BusinessTransaction,
  Building,
  Community,
  House,
  ParkingOperation,
  ParkingVehicle,
  User,
  VehicleIntake,
  ParkingPlateTag,
  ParkingSpace,
} from '../../entities';
import { FeesModule } from '../fees/fees.module';
import { UploadModule } from '../upload/upload.module';
import { VehicleIntakeController, VehicleIntakeFormController } from './vehicle-intake.controller';
import { VehicleIntakeService } from './vehicle-intake.service';
import { AccessCardIssuanceModule } from '../access-card-issuance/access-card-issuance.module';
import { BusinessExecutionService } from './business-execution.service';
import { BusinessController } from './business.controller';
import { BusinessService } from './business.service';
import { BusinessLedgerController } from './business-ledger.controller';
import { BusinessLedgerService } from './business-ledger.service';

@Module({
  imports: [
    AccessCardIssuanceModule,
    FeesModule,
    UploadModule,
    TypeOrmModule.forFeature([
      ParkingSpace,
      AccessCard,
      BusinessLog,
      BusinessRule,
      BusinessTransaction,
      Building,
      Community,
      House,
      ParkingOperation,
      ParkingVehicle,
      User,
      VehicleIntake,
      ParkingPlateTag,
    ]),
  ],
  controllers: [BusinessLedgerController, BusinessController, VehicleIntakeController, VehicleIntakeFormController],
  providers: [BusinessLedgerService, BusinessService, BusinessExecutionService, VehicleIntakeService],
  exports: [BusinessService, VehicleIntakeService],
})
export class BusinessModule {}
