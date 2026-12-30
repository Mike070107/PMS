import { Module } from '@nestjs/common';
import { ObjectStorageService } from './object-storage.service';
import { UploadController } from './upload.controller';

import { DriveController } from './drive.controller';

@Module({
  controllers: [UploadController, DriveController],
  providers: [ObjectStorageService],
  exports: [ObjectStorageService],
})
export class UploadModule {}
