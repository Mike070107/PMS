import { BadRequestException, Controller, Delete, ForbiddenException, Get, NotFoundException,
  Param, Post, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { ADMIN_PAGE_KEYS } from '../../common/pages';
import { AccessService } from '../access/access.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ObjectStorageService } from './object-storage.service';

export const DRIVE_LIMIT = 1024 ** 3;
const idPattern = /^[a-f0-9-]{36}_[A-Za-z0-9_-]{1,340}$/;
const filename = (id: string) => Buffer.from(id.slice(37), 'base64url').toString();

@Controller('drive')
@UseGuards(JwtAuthGuard)
export class DriveController {
  constructor(private storage: ObjectStorageService, private db: DataSource, private access: AccessService) {}

  private async prefix(user: AuthUser) {
    if (user.role !== 'staff' && user.role !== 'superadmin') throw new ForbiddenException('需要后台账号');
    const rights = await this.access.getAccess(user);
    if (!rights.isPlatformAdmin && !rights.isTenantAdmin && !ADMIN_PAGE_KEYS.some(k => rights.pages[k]?.view)) {
      throw new ForbiddenException('需要后台页面权限');
    }
    return 'protected/drive/' + (user.tenantId ?? 'platform') + '/' + user.id + '/';
  }

  private async inventory(prefix: string) {
    const files = await this.storage.listDriveFiles(prefix);
    const used = files.reduce((sum, f) => sum + f.size, 0);
    return { used, limit: DRIVE_LIMIT, files: files.filter(f => idPattern.test(f.id))
      .map(f => ({ ...f, name: filename(f.id) })).sort((a,b) => b.time - a.time) };
  }

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    return this.inventory(await this.prefix(user));
  }

  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 50 * 1024 ** 2, files: 1 } }))
  async upload(@CurrentUser() user: AuthUser, @UploadedFile() file?: Express.Multer.File) {
    const prefix = await this.prefix(user);
    if (!file?.size) throw new BadRequestException('请选择非空文件');
    // Multipart filenames arrive as Latin-1 in Multer. Keep the original bytes in the key.
    const bytes = Buffer.from(file.originalname, 'latin1');
    const name = bytes.toString('utf8');
    if (bytes.length > 255 || !name.trim() || /[\\/\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') {
      throw new BadRequestException('请缩短文件名或移除特殊字符');
    }
    const id = randomUUID() + '_' + bytes.toString('base64url');
    // Serialize quota checks across API workers. No metadata table to drift from storage.
    return this.db.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [prefix]);
      const { used } = await this.inventory(prefix);
      if (used + file.size > DRIVE_LIMIT) throw new BadRequestException('网盘空间不足，请先删除不需要的文件');
      await this.storage.putBufferAtKey(prefix + id, file.buffer, 'application/octet-stream');
      return { id, name };
    });
  }

  private async key(user: AuthUser, id: string) {
    if (!idPattern.test(id)) throw new NotFoundException('文件不存在');
    return await this.prefix(user) + id;
  }

  @Get(':id')
  async download(@CurrentUser() user: AuthUser, @Param('id') id: string, @Res() res: Response) {
    const object = await this.storage.getObject(await this.key(user, id)).catch(error => {
      if (['NoSuchKey', 'NotFound'].includes(error.code)) throw new NotFoundException('文件不存在');
      throw error;
    });
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(filename(id)),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (object.contentLength) res.setHeader('Content-Length', object.contentLength);
    object.stream.on('error', () => res.destroy());
    res.once('close', () => object.stream.destroy());
    object.stream.pipe(res);
  }

  @Delete(':id')
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.storage.removeDriveFile(await this.key(user, id));
    return { id };
  }
}
