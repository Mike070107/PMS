// 旧版助手把验卡拒绝也上报为 retry。仅识别写入前明确终止的回执。
export const unregisteredAuthorized='疑似非法复制卡。已有大铁门权限，捷顺无登记，已停止发卡。';
export const rejectedBeforeWrite = [
  unregisteredAuthorized,
  '非本小区卡',
  '此卡已授权，请核对原发卡记录',
  '卡片已更换，请核对原卡',
  '非枫桦景苑卡或卡片损坏，已停止写入',
  '这是未加密空白卡，请先使用独立的“门禁卡加密初始化助手”批量初始化',
];

// 两种错误都发生在写操作后，不能当作未写入或再次领取。
export const uncertainCardWrites=['写卡后状态或 ICNO 回读不一致','大铁门授权回读校验失败'];
export const pausedCardWrites=[...rejectedBeforeWrite,...uncertainCardWrites];
export const checkingLegacyCard='正在查询捷顺系统是否已登记这张卡';
