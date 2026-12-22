// 旧版助手把验卡拒绝也上报为 retry。仅识别写入前明确终止的两种回执。
export const rejectedBeforeWrite = [
  '非枫桦景苑卡或卡片损坏，已停止写入',
  '这是未加密空白卡，请先使用独立的“门禁卡加密初始化助手”批量初始化',
];

export const uncertainCardWrite='写卡后状态或 ICNO 回读不一致';
export const pausedCardWrites=[...rejectedBeforeWrite,uncertainCardWrite];
