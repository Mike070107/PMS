import { Body, Controller, Get, Header, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthUser, CurrentUser } from '../../common/current-user.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { UpdateUiPreferencesDto } from './ui-preferences.dto';
import { AuthService } from './auth.service';
import { QrLoginService } from './qr-login.service';
import { WebLoginTicketPurpose } from '../../entities/web-login-ticket.entity';
import {
  clearQrBrowserCookie,
  readQrBrowserSecret,
  setQrBrowserCookie,
} from './qr-login-security';
import {
  AdminLoginDto,
  BootstrapAdminDto,
  OwnerMatchPhoneDto,
  OwnerOnboardDto,
  QrLoginTicketDto,
  RefreshTokenDto,
  StaffLoginDto,
  WxLoginDto,
  UpdateSelfProfileDto,
} from './dto';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly qrLoginService: QrLoginService,
  ) {}

  @Get('ui-preferences')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  getUiPreferences(@CurrentUser() user: AuthUser) {
    return this.authService.getUiPreferences(user.id);
  }

  @Patch('ui-preferences')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  saveUiPreferences(@CurrentUser() user: AuthUser, @Body() dto: UpdateUiPreferencesDto) {
    return this.authService.saveUiPreferences(user.id, dto);
  }

  @Get('self-profile')
  @UseGuards(JwtAuthGuard)
  selfProfile(@CurrentUser() user: AuthUser) { return this.authService.selfProfile(user.id); }

  @Post('self-profile')
  @UseGuards(JwtAuthGuard)
  updateSelfProfile(@Body() dto: UpdateSelfProfileDto, @CurrentUser() user: AuthUser) {
    return this.authService.updateSelfProfile(user.id, dto);
  }

  @Post('self-profile/verification')
  @UseGuards(JwtAuthGuard)
  async selfProfileVerification(@CurrentUser() user: AuthUser, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const ticket = await this.qrLoginService.createTicket(req.ip, req.headers['user-agent'], { purpose: WebLoginTicketPurpose.SELF_PROFILE, profileUserId: user.id });
    setQrBrowserCookie(req, res, ticket.ticket, ticket.browserSecret, ticket.expiresIn);
    const { browserSecret: _secret, ...publicTicket } = ticket;
    return publicTicket;
  }

  // ---------------- 微信扫码登录后台 ----------------

  /**
   * 出一张小程序码。匿名接口：还没登录的人才需要它。
   * 客户端 IP / UA 原样带给手机确认页展示，是本人判断该不该确认的依据。
   */
  @Post('qr-login/ticket')
  @Header('Cache-Control', 'no-store')
  async createQrTicket(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const ticket = await this.qrLoginService.createTicket(req.ip, req.headers['user-agent']);
    setQrBrowserCookie(req, res, ticket.ticket, ticket.browserSecret, ticket.expiresIn);
    const { browserSecret: _secret, ...publicTicket } = ticket;
    return publicTicket;
  }

  /** 网页轮询。确认过就连 token 一起返回，票据随即作废 */
  @Get('qr-login/status')
  @Header('Cache-Control', 'no-store')
  async qrLoginStatus(
    @Query('ticket') ticket: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.qrLoginService.pollStatus(
      ticket,
      readQrBrowserSecret(req, ticket),
      req.ip,
    );
    if (['confirmed', 'cancelled', 'expired'].includes(result.status)) {
      clearQrBrowserCookie(req, res, ticket);
    }
    return result;
  }

  /** 小程序扫开后调：告诉本人「谁在哪台机器上要登录」，不发令牌 */
  @Post('qr-login/scan')
  @UseGuards(JwtAuthGuard)
  qrLoginScan(@Body() dto: QrLoginTicketDto, @CurrentUser() user: AuthUser) {
    return this.qrLoginService.markScanned(dto.ticket, user);
  }

  @Post('qr-login/confirm')
  @UseGuards(JwtAuthGuard)
  qrLoginConfirm(@Body() dto: QrLoginTicketDto, @CurrentUser() user: AuthUser) {
    return this.qrLoginService.confirm(dto.ticket, user, dto.phoneCode);
  }

  @Post('qr-login/cancel')
  @UseGuards(JwtAuthGuard)
  qrLoginCancel(@Body() dto: QrLoginTicketDto, @CurrentUser() user: AuthUser) {
    return this.qrLoginService.cancel(dto.ticket, user);
  }

  @Post('admin-login')
  adminLogin(@Body() dto: AdminLoginDto, @Req() req: Request) {
    return this.authService.adminLogin(dto, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
      source: 'admin-web',
    });
  }

  @Post('wx-login')
  wxLogin(@Body() dto: WxLoginDto) {
    return this.authService.wxLogin(dto);
  }

  @Post('employee-app-login')
  employeeAppLogin(@Body() dto: AdminLoginDto, @Req() req: Request) {
    return this.authService.employeeAppLogin(dto, {ipAddress:req.ip, userAgent:req.headers['user-agent'],source:'staff-android'});
  }

  @Post('employee-app-wechat/ticket')
  @Header('Cache-Control', 'no-store')
  async androidWechatTicket(@Req() req: Request) {
    const { ticket, browserSecret, launchScheme, expiresIn } = await this.qrLoginService.createTicket(
      req.ip, req.headers['user-agent'], { purpose: WebLoginTicketPurpose.STAFF_ANDROID });
    return { ticket, binding: browserSecret, launchScheme, expiresIn };
  }

  @Post('employee-app-wechat/status')
  @Header('Cache-Control', 'no-store')
  androidWechatStatus(@Body() dto: QrLoginTicketDto, @Req() req: Request) {
    return this.qrLoginService.pollStatus(dto.ticket, req.get('X-PMS-Ticket-Binding'), req.ip, true);
  }

  @Post('staff-login')
  staffLogin(@Body() dto: StaffLoginDto, @Req() req: Request) {
    return this.authService.staffLogin(dto, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
      source: 'miniapp-staff',
    });
  }

  @Post('refresh')
  refresh(@Body() dto: RefreshTokenDto) {
    return this.authService.refresh(dto);
  }

  @Post('owner-onboard')
  @UseGuards(JwtAuthGuard)
  ownerOnboard(@Body() dto: OwnerOnboardDto, @CurrentUser() user: AuthUser) {
    return this.authService.ownerOnboard(dto, user);
  }

  /** 微信手机号匹配名下房产：只读，不建立绑定 */
  @Post('owner-match-phone')
  @UseGuards(JwtAuthGuard)
  ownerMatchPhone(
    @Body() dto: OwnerMatchPhoneDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.authService.ownerMatchPhone(dto, user);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@CurrentUser() user: AuthUser) {
    return this.authService.me(user);
  }

  @Post('bootstrap-admin')
  bootstrapAdmin(@Body() dto: BootstrapAdminDto) {
    return this.authService.bootstrapAdmin(dto);
  }
}
