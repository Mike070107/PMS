import { AccessCardIssuanceModule } from '../access-card-issuance/access-card-issuance.module';
import { AccessModule } from '../access/access.module';
import { ParkingRequestService } from './mis-parking-request.service';
import { PropertyGenerationController } from './mis-property.controller';
import { ParkingRequestController } from './mis-parking-request.controller';
import { HmpaySessionStore } from './hmpay-session.store';
import { HmpayPortal } from './hmpay-portal';
import { HmpayAccountController } from './hmpay-account.controller';
import { HmpayController } from './hmpay.controller';
import { ReceiptPrintersController, ReceiptPrintAgentController } from './receipt-printers.controller';
import { MisCollectionPromise, MisCollectionHold, MisCollectionEvent, MisCollectionPrint } from '../../entities/mis-collection-followup.entity';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Building, Community, FeeBill, FeeStandard, House, TenantConfig, User } from '../../entities';
import { FeesController } from './fees.controller';
import { FeesService } from './fees.service';
import { InvoicePickupController } from './invoice-pickup.controller';
import { BaiwangInvoiceController } from './baiwang-invoice.controller';
import { BaiwangInvoiceService } from './baiwang-invoice.service';
import { BaiwangAccountController } from './baiwang-account.controller';
import { BaiwangAccounts } from './baiwang-accounts';
import { BaiwangSessionStore } from './baiwang-session.store';
import { BaiwangClient } from './baiwang-client';
import { MisMirrorService } from './mis-mirror.service';
import { FeeTemplatesService } from './fee-templates.service';
import { FeeTemplatesController } from './fee-templates.controller';
import { MisFeesService } from './mis-fees.service';
import { MisCollectionSmsService } from './mis-collection-sms.service';
import { CollectionTargetsService } from './collection-targets.service';
import { ScreenSettingsService } from './screen-settings.service';
import { ScreenSettingsController } from './screen-settings.controller';
import { SettingsModule } from '../settings/settings.module';
import { MisPostingService } from './mis-posting.service';
import { MisPostingConnector } from './mis-posting.connector';
import { MisPostingController } from './mis-posting.controller';
import { BusinessTransaction } from '../../entities/business-transaction.entity';
import { MisCollectionBatch } from '../../entities/mis-collection-batch.entity';

@Module({
  imports: [AccessCardIssuanceModule, AccessModule, SettingsModule,
    TypeOrmModule.forFeature([MisCollectionPromise, MisCollectionHold, MisCollectionEvent, MisCollectionPrint, BusinessTransaction, MisCollectionBatch, FeeBill, FeeStandard, House, Building, Community, User, TenantConfig]),
  ],
  controllers: [HmpayAccountController, PropertyGenerationController, HmpayController, InvoicePickupController, BaiwangAccountController, BaiwangInvoiceController, ParkingRequestController, ReceiptPrintersController, ReceiptPrintAgentController, ScreenSettingsController, FeesController, FeeTemplatesController, MisPostingController],
  providers: [HmpayPortal, HmpaySessionStore, BaiwangSessionStore, BaiwangAccounts, BaiwangInvoiceService, BaiwangClient, ParkingRequestService, FeesService, FeeTemplatesService, MisFeesService, MisCollectionSmsService, MisPostingService, MisPostingConnector, MisMirrorService, CollectionTargetsService, ScreenSettingsService, { provide: 'MIS_POSTING_CONNECTOR', useExisting: MisPostingConnector }],
  exports: [ParkingRequestService, MisMirrorService, BaiwangInvoiceService],
})
export class FeesModule {}
