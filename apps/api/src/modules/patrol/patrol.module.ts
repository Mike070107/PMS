import { Module } from '@nestjs/common';
import { PatrolController } from './patrol.controller';
import { PatrolService } from './patrol.service';
import { PatrolMapConfigController, PatrolMapProxyController, PatrolMapSettings } from './patrol-map-settings';
@Module({ controllers: [PatrolController, PatrolMapConfigController, PatrolMapProxyController], providers: [PatrolService, PatrolMapSettings] })
export class PatrolModule {}
