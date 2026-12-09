import { BadRequestException, Body, Controller, Get, Param, ParseIntPipe, Post, Query, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { RequirePermission } from '../../common/require-permission.decorator';
import { ResolvedAccess } from '../access/access.service';
import { CurrentAccess } from '../access/current-access.decorator';
import { PermissionsGuard } from '../access/permissions.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ChangeIntakeKindInput, CreateIntakeInput, OfficeIntakeInput, ReviewIntakeInput, VehicleIntakeService } from './vehicle-intake.service';

const VIEW = ['business', 'family-cars'] as const;
/** 新办车牌待审的经理这一步：新 key 或拆分前的旧 key 任一命中 */
const MANAGER_REVIEW = ['app:approve-business-manager', 'app:approve-manager'] as const;

/** 新办车牌 / 亲情车扫码登记（办公室端） */
@Controller('vehicle-intakes')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class VehicleIntakeController {
  constructor(private readonly service: VehicleIntakeService) {}

  @Get()
  @RequirePermission([...VIEW, ...MANAGER_REVIEW], 'view')
  list(@Query() query: { status?: string; kind?: string; q?: string; houseId?: string; shopBuildingId?: string; open?: string }, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.list({ ...query, houseId: query.houseId ? Number(query.houseId) : undefined,
      shopBuildingId: query.shopBuildingId !== undefined ? Number(query.shopBuildingId) : undefined, open: query.open === '1' }, user, access);
  }

  @Get(':id')
  @RequirePermission([...VIEW, ...MANAGER_REVIEW], 'view')
  get(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.get(id, user, access);
  }

  @Post()
  @RequirePermission([...VIEW], 'edit')
  create(@Body() body: CreateIntakeInput, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.create(body, user, access);
  }

  @Get(':id/parking-spaces')
  @RequirePermission([...VIEW, ...MANAGER_REVIEW], 'view')
  parkingSpaces(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.parkingSpaces(id, user, access);
  }

  @Post(':id/office')
  @RequirePermission([...VIEW], 'edit')
  @UseInterceptors(FilesInterceptor('file', 10, { limits: { fileSize: 20 * 1024 * 1024 } }))
  saveOffice(@Param('id', ParseIntPipe) id: number, @Body() body: { data?: string }, @UploadedFiles() files: Express.Multer.File[], @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    let input: OfficeIntakeInput;
    try {
      const value: unknown = JSON.parse(body?.data ?? '');
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required');
      input = value as OfficeIntakeInput;
    } catch { throw new BadRequestException('办公室资料格式无效'); }
    return this.service.saveOffice(id, input, files, user, access);
  }

  @Post(':id/home-upload')
  @RequirePermission([...VIEW], 'edit')
  prepareHomeUpload(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.prepareHomeUpload(id, body, user, access);
  }

  @Post(':id/show-qr')
  @RequirePermission([...VIEW], 'view')
  showQr(@Param('id', ParseIntPipe) id: number, @Body() body: { formBase: string }, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.showQr(id, body?.formBase, user, access);
  }

  @Post(':id/qr')
  @RequirePermission([...VIEW], 'edit')
  regenerate(@Param('id', ParseIntPipe) id: number, @Body() body: { formBase: string; resume?: boolean }, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.regenerate(id, body?.formBase, user, access, body?.resume === true);
  }

  @Post(':id/staff-submit')
  @RequirePermission([...VIEW], 'edit')
  staffSubmit(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.staffSubmit(id, body, user, access);
  }

  @Post(':id/files')
  @RequirePermission([...VIEW], 'edit')
  @UseInterceptors(FilesInterceptor('file', 10, { limits: { fileSize: 20 * 1024 * 1024 } }))
  staffUpload(@Param('id', ParseIntPipe) id: number, @UploadedFiles() files: Express.Multer.File[], @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.staffUpload(id, files, user, access);
  }

  @Post(':id/kind')
  @RequirePermission('business', 'edit')
  setKind(@Param('id', ParseIntPipe) id: number, @Body() body: ChangeIntakeKindInput, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.setKind(id, body, user, access);
  }

  @Post(':id/class')
  @RequirePermission([...VIEW], 'edit')
  setClass(@Param('id', ParseIntPipe) id: number, @Body() body: { vehicleClass: string }, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.setClass(id, body?.vehicleClass ?? '', user, access);
  }

  @Post(':id/garages')
  @RequirePermission([...VIEW], 'edit')
  setGarages(@Param('id', ParseIntPipe) id: number, @Body() body: { garages?: string[]; garageNumbers?: Record<string, string> }, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.setGarages(id, body?.garages, body?.garageNumbers, user, access);
  }

  @Post(':id/void-duplicate')
  @RequirePermission([...VIEW, ...MANAGER_REVIEW], 'edit')
  voidDuplicate(@Param('id', ParseIntPipe) id: number, @Body('plate') plate: string, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.voidDuplicate(id, String(plate || ''), user, access);
  }

  @Post(':id/release-reversed')
  @RequirePermission('business', 'edit')
  releaseReversed(@Param('id', ParseIntPipe) id: number, @Body() body: { parkingChecked?: boolean }, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.releaseReversed(id, body?.parkingChecked === true, user, access);
  }

  @Post(':id/resume-original/:originalId')
  @RequirePermission([...VIEW], 'edit')
  resumeOriginal(@Param('id', ParseIntPipe) id: number, @Param('originalId', ParseIntPipe) originalId: number,
    @Body('plate') plate: string, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.resumeOriginal(id, originalId, plate, user, access);
  }

  @Post(':id/review')
  @RequirePermission([...VIEW, ...MANAGER_REVIEW], 'edit')
  review(@Param('id', ParseIntPipe) id: number, @Body() body: ReviewIntakeInput, @CurrentUser() user: AuthUser, @CurrentAccess() access: ResolvedAccess) {
    return this.service.review(id, body, user, access);
  }
}

/** 业主手机填写页：不登录，链接里的随机码是唯一凭据（1 小时有效） */
@Controller('vehicle-intake-form')
export class VehicleIntakeFormController {
  constructor(private readonly service: VehicleIntakeService) {}

  @Get(':token')
  session(@Param('token') token: string) {
    return this.service.publicSession(token);
  }

  @Post(':token')
  @UseInterceptors(FilesInterceptor('file', 10, { limits: { fileSize: 20 * 1024 * 1024 } }))
  submit(@Param('token') token: string, @UploadedFiles() files?: Express.Multer.File[], @Body() body?: Record<string, unknown>) {
    return this.service.publicSubmit(token, files, body);
  }
}
