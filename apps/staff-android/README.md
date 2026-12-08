# PMS 员工 Android App

## 首次安装与使用

使用正式签名的 APK 安装。PMS「员工与权限」创建在职员工，设登录账号与密码、项目范围，再在角色矩阵的「安保巡检」勾选权限。地点巡检后台的查看与办理控制 Web 和管理 API。员工 App 登录控制 Android 登录。App 地点巡检的查看控制底部巡检入口，办理允许开始、采样、拍照与提交。登录 App 和执行任务分别校验授权；移出工作范围后不再能读写原范围任务。

打开 App 登录，在同一轮引导按系统提示开启精确位置和任务通知。「我的」可以检查权限、进入系统设置、允许本 App 安装更新。由系统相机完成拍摄，仅给相机本次照片的写入权。GPS 使用 WGS84，与 Web 影像投影一致。点击开始后以定位前台服务记录，通知栏可返回任务。本机 SQLite 保存待同步事件，结束操作停止定位，恢复网络后继续提交。系统可能延后任务通知，锁屏定位、省电模式和长时间断网需按值班机型验收。

## 应用内更新

固定清单为 [员工 App 更新源](https://prsznh.cn/downloads/pms-staff-android/latest.json)。启动和有网络的周期任务都会检查版本，「我的」和登录页也提供手动检查。新 APK 暂存于应用缓存，验证下载长度、SHA-256、包名、versionCode 和安装签名。巡检或记录待同步期间推迟安装。满足 Android 条件时请求免确认自更新，系统返回需要确认时展示系统安装页或通知。Android 8 及以上允许来自本应用的安装需要由设备用户在设置中开启，普通员工自用手机的系统授权可以随时撤销。新版本新增危险权限仍受系统运行时授权约束。[Android 安装会话说明](https://developer.android.com/reference/android/content/pm/PackageInstaller.SessionParams)

## 构建和发布

Android SDK 36、JDK 17 或兼容环境、Gradle 8.14.3。包名 cn.prsznh.pms.staff。调试包使用独立的 .debug 包名。

1. 在 build.gradle 同时递增 versionCode 和 versionName。在此 Windows 签名账号运行 build-release.ps1，生成并检查正式 APK。签名材料位于当前 Windows 用户的 LocalAppData/PMS/employee-app-signing，凭据使用该用户的 DPAPI 保护。保管人员应为长期签名身份安排离线受保护的恢复副本。其他构建环境从其凭据库注入 PMS_STAFF_KEYSTORE 和 PMS_STAFF_KEY_PASSWORD。
2. 在隔离手机验收现有版本「检查更新 → 直接更新」、权限保留、正在巡检时延后安装、升级后登录状态与队列回读。debug 包和正式包分开验证。
3. 当次授权发布员工 APK 后，从项目根执行 `python deploy/publish-staff-android.py <APK路径>`。只做本机构件检查时增加 `--check-only`。脚本先验证正式身份，再向固定生产主机上传，锁内校验版本递增、签名连续及摘要，先就位不可变 APK，再原子替换清单，并从公网读回校验。固定目录 /opt/pms-repair/downloads/pms-staff-android/ 独立于 Web 发布目录。
4. 需要暂停推广时恢复上一份已验证清单。已安装的手机需要用相同签名和更高 versionCode 发布修复版。应用包更新、PMS Web/API 发布、真机安装是三项独立操作。

## 服务端

Web 入口 /patrol，API 路由 /api/v1/patrol，Android 登录 /api/v1/auth/employee-app-login。按项目发布流程部署 Web/API，使用迁移的环境执行 1797600000000-Patrol；启用 TypeORM 同步的隔离库由实体建表。班次按北京时间逐日生成，服务端事务串行处理同一班次的结算。首次完成归属单个成员，其他成员的缺项及证据可回看。路线容差、最低覆盖率、点位停留和必拍在计划发布时确定。正式投用前现场标定楼间漂移与巡检路径，当前判定使用可追溯的步行轨迹与连续停留规则。
